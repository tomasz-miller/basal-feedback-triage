// copied from basal-demo@b3c7a26 src/basal/questions.ts
// Question types -> readout items, and typed answers from calibrated probabilities.
// Ported from rkinas/basal@v2.0.0 basal/server.py (to_items, named_options, act_spec, act_answer, multi_answer) and
// basal/sets.py (select, validate; the "threshold" objective only).
import { certifiedThreshold, type Calibration, type Prim } from './calibration.js'
import { langOf, MAX_OPTIONS, textOf } from './prompt.js'
import type {
  ActAnswer,
  Answer,
  Criteria,
  JsonValue,
  Lang,
  MultiAnswer,
  OptionKeys,
  Question,
  QuestionType,
} from './types.js'

export interface Branch {
  question: string
  options: string[]
}

export interface ActSpec {
  costs: Record<string, Record<string, number>>
  defer: string | null
  maxError: number | null
}

export interface MultiSpec {
  objective: 'threshold' | 'exact' | 'iou' | 'f1'
  threshold: number
  min?: number
  max?: number
  labels: string[]
  exclusive: string[]
  fallback: string | null
  fallbackThreshold: number | null
}

export interface Item {
  name: string
  type: QuestionType
  /** Question type whose temperature and certificate apply (act -> its base, multi -> noul). */
  prim: Prim
  keys: string[]
  options: string[]
  lang: Lang
  branches: Branch[]
  optionKeys: OptionKeys
  multi?: MultiSpec
  act?: ActSpec
  /** A type the engine does not know: answered as choice, without temperature or certificate. */
  uncalibrated?: boolean
}

export interface ItemOptions {
  /** The request's "lang": prompt language for every question instead of the detected one. */
  lang?: Lang
}

/** Python truthiness, for the engine's `x or default`: null, '', 0, false, [] and {} are false. */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0
  if (v && typeof v === 'object') return Object.keys(v).length > 0
  return Boolean(v)
}

type Entries = [string, JsonValue][]
const INT_KEY = /^(0|[1-9]\d*)$/

/**
 * Criteria as ordered (key, description) pairs. Python dicts keep the request's key order; a JavaScript object puts
 * integer-like keys ("3", "10") first in ascending order, so their request order is lost and the options would be
 * coded differently than basal-serve codes them. Such keys are refused; a list keeps its order.
 */
function toEntries(name: string, crit: Criteria | undefined): Entries {
  if (!truthy(crit)) return []
  if (Array.isArray(crit)) return [...new Set(crit)].map((k) => [k, null])
  const entries = Object.entries(crit!)
  if (entries.length > 1 && entries.some(([k]) => INT_KEY.test(k)))
    throw new Error(`question '${name}': criteria keys that look like integers lose their order in JavaScript — use a list, or keys such as "p3"`)
  return entries
}

/** {key: description} -> option texts shown to the model ("key: description" unless option_keys is "hide"). */
export function namedOptions(crit: Record<string, JsonValue> | Entries, optionKeys: OptionKeys = 'show') {
  if (optionKeys !== 'show' && optionKeys !== 'hide') throw new Error(`option_keys must be "show" or "hide", got '${String(optionKeys)}'`)
  const entries = Array.isArray(crit) ? crit : Object.entries(crit)
  const texts = entries.map(([k, v]) => (v == null ? k : textOf(v)))
  const dup = new Set(texts.filter((t, i) => texts.indexOf(t) !== i))
  const shown = entries.map(([k, v], i) => {
    const t = texts[i]!
    return v == null || (optionKeys === 'hide' && !dup.has(t)) ? t : `${k}: ${t}`
  })
  return { keys: entries.map(([k]) => k), options: shown }
}

const MULTI_Q: Record<Lang, (q: string, label: string) => string> = {
  pl: (q, label) => `${q}\nCzy dotyczy: „${label}”?`,
  en: (q, label) => `${q}\nDoes this apply: "${label}"?`,
}

export function yesNo(lang: Lang, crit?: Record<string, JsonValue>) {
  const t = crit?.true
  const f = crit?.false
  return {
    keys: ['true', 'false'],
    options: [textOf(truthy(t) ? t : lang === 'pl' ? 'Tak' : 'Yes'), textOf(truthy(f) ? f : lang === 'pl' ? 'Nie' : 'No')],
  }
}

/** Cost matrix C[action][outcome] from the full form or the short form {wrong: W, defer: D}. */
export function actSpec(name: string, q: Question, outcomes: string[]): ActSpec {
  const costs = q.costs as Record<string, unknown> | undefined
  if (!costs || typeof costs !== 'object' || !Object.keys(costs).length) throw new Error(`question '${name}': act needs costs`)
  const maxError = q.max_error ?? null
  const short = Object.keys(costs).every((k) => k === 'wrong' || k === 'defer') && typeof costs.wrong !== 'object'
  if (short) {
    // Python's float() refuses a missing or non-numeric value; Number() would give NaN costs and a silent wrong action
    const num = (k: 'wrong' | 'defer') => {
      const v = costs[k]
      const x = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN
      if (!Number.isFinite(x)) throw new Error(`question '${name}': costs.${k} must be a number`)
      return x
    }
    const w = num('wrong')
    const C: Record<string, Record<string, number>> = {}
    for (const a of outcomes) C[a] = Object.fromEntries(outcomes.map((z) => [z, z === a ? 0 : w]))
    if ('defer' in costs) {
      const d = num('defer')
      C.defer = Object.fromEntries(outcomes.map((z) => [z, d]))
    }
    return { costs: C, defer: 'defer' in costs ? 'defer' : null, maxError }
  }
  const C = costs as Record<string, Record<string, number>>
  for (const [a, row] of Object.entries(C)) {
    const keys = row && typeof row === 'object' ? Object.keys(row) : []
    if (keys.length !== outcomes.length || outcomes.some((z) => typeof row[z] !== 'number'))
      throw new Error(`question '${name}': costs['${a}'] must give a cost for every outcome [${outcomes.join(', ')}]`)
  }
  const defer = q.defer_action ?? (['defer', 'human'].find((a) => a in C) || null)
  return { costs: C, defer, maxError }
}

const OBJECTIVES = ['threshold', 'exact', 'iou', 'f1'] as const

/** Request checks of a multi question (sets.py validate). Answers are served for the threshold objective only. */
function multiSpec(name: string, q: Question, keys: string[], labels: string[]): MultiSpec {
  const objective = q.objective ?? 'threshold'
  if (!OBJECTIVES.includes(objective)) throw new Error(`question '${name}': objective must be one of ${OBJECTIVES.join(', ')}, got '${objective}'`)
  if (objective !== 'threshold') {
    if (q.threshold != null) throw new Error(`question '${name}': threshold applies only to objective "threshold"`)
    for (const [k, v] of [['min', q.min], ['max', q.max]] as const)
      if (v != null && (!Number.isInteger(v) || v < 0)) throw new Error(`question '${name}': ${k} must be a non-negative integer, got ${v}`)
    if (q.min != null && q.min > keys.length) throw new Error(`question '${name}': min ${q.min} is more than the ${keys.length} labels`)
    if (q.min != null && q.max != null && q.min > q.max) throw new Error(`question '${name}': min ${q.min} > max ${q.max}`)
  }
  const exclusive = q.exclusive ?? []
  if (!Array.isArray(exclusive) || exclusive.some((e) => typeof e !== 'string'))
    throw new Error(`question '${name}': exclusive must be a list of label keys`)
  const bad = exclusive.filter((e) => !keys.includes(e))
  if (bad.length) throw new Error(`question '${name}': exclusive labels [${bad.join(', ')}] are not among the criteria`)
  const fallback = q.fallback ?? null
  if (fallback != null && !keys.includes(fallback)) throw new Error(`question '${name}': fallback '${fallback}' is not among the criteria`)
  const ft = q.fallback_threshold ?? null
  if (ft != null) {
    if (fallback == null) throw new Error(`question '${name}': fallback_threshold needs a fallback label`)
    if (typeof ft !== 'number' || ft < 0 || ft > 1) throw new Error(`question '${name}': fallback_threshold must be a number in 0..1`)
  }
  return { objective, threshold: q.threshold ?? 0.5, min: q.min, max: q.max, labels, exclusive, fallback, fallbackThreshold: ft }
}

export function toItems(state: JsonValue, questions: Record<string, Question>, opts: ItemOptions = {}): Item[] {
  const stateText = textOf(state)
  if (opts.lang != null && opts.lang !== 'pl' && opts.lang !== 'en') throw new Error('lang must be "pl" or "en"')
  return Object.entries(questions).map(([name, q]) => {
    const type = q.type ?? 'choice'
    const instr = textOf(q.instructions)
    const lang = opts.lang ?? langOf(stateText + instr)
    const optionKeys = q.option_keys ?? 'show'

    if (type === 'multi') {
      const crit = toEntries(name, q.criteria)
      const keys = crit.map(([k]) => k)
      if (!keys.length) throw new Error(`question '${name}': multi needs criteria`)
      const labels = crit.map(([k, v]) => (v == null ? k : textOf(v)))
      const yn = yesNo(lang).options
      return {
        name, type, prim: 'noul', keys, options: yn, lang, optionKeys,
        branches: labels.map((label) => ({ question: MULTI_Q[lang](instr, label), options: yn })),
        multi: multiSpec(name, q, keys, labels),
      }
    }

    let keys: string[]
    let options: string[]
    let prim: Prim = type === 'act' ? 'choice' : type
    let act: ActSpec | undefined
    let uncalibrated = false
    if (type === 'act') {
      const crit = truthy(q.criteria) ? q.criteria! : {}
      const ck = Array.isArray(crit) ? null : Object.keys(crit)
      if ((ck && ck.every((k) => k === 'true' || k === 'false')) || q.base === 'noul') {
        ;({ keys, options } = yesNo(lang, Array.isArray(crit) ? undefined : crit))
        prim = 'noul'
      } else {
        ;({ keys, options } = namedOptions(toEntries(name, crit), optionKeys))
        prim = q.base ?? 'choice'
      }
      act = actSpec(name, q, keys)
    } else if (type === 'noul') {
      ;({ keys, options } = yesNo(lang, Array.isArray(q.criteria) ? undefined : q.criteria))
    } else if (type === 'score') {
      const crit = truthy(q.criteria) ? q.criteria! : truthy(q.levels) ? q.levels! : []
      if (Array.isArray(crit)) {
        keys = crit.map((_, i) => String(i))
        options = crit.map((v) => textOf(v))
      } else {
        ;({ keys, options } = namedOptions(toEntries(name, crit), optionKeys))
      }
    } else {
      // choice, and any type the server does not know (FORMAT2.md 6.1); basal-serve has no temperature for an
      // unknown type, so it is read with T = 1
      ;({ keys, options } = namedOptions(toEntries(name, q.criteria), optionKeys))
      uncalibrated = type !== 'choice'
      prim = 'choice'
    }
    if (options.length < 2 || options.length > MAX_OPTIONS)
      throw new Error(`question '${name}': ${options.length} options (supported: 2..${MAX_OPTIONS})`)
    return { name, type, prim, keys, options, lang, optionKeys, branches: [{ question: instr, options }], act, uncalibrated }
  })
}

/** Most probable key; ties go to the first in the request's order. */
const argmax = (probs: Record<string, number>) =>
  Object.entries(probs).reduce((a, b) => (b[1] > a[1] ? b : a))[0]

/** sets.py select() with objective "threshold". */
export function multiAnswer(item: Item, pYes: number[]): MultiAnswer {
  const m = item.multi!
  const probs = Object.fromEntries(item.keys.map((k, i) => [k, pYes[i]!]))
  const excl = [...new Set([...m.exclusive, ...(m.fallback != null ? [m.fallback] : [])])]
  const alone = excl.filter((e) => e !== m.fallback)
  const order = item.keys.filter((k) => !excl.includes(k)).sort((a, b) => probs[b]! - probs[a]!)
  const oneOk = (m.min ?? 0) <= 1 && (m.max == null || m.max >= 1)
  let chosen: 'labels' | 'exclusive' | 'fallback' = 'labels'
  let sel = order.filter((k) => probs[k]! >= m.threshold)
  if (m.max != null) sel = sel.slice(0, m.max)
  if (m.min != null && sel.length < m.min) sel = order.slice(0, m.min)
  const cand = alone.filter((e) => probs[e]! >= m.threshold)
  if (cand.length && oneOk) {
    const e = cand.reduce((a, b) => (probs[b]! > probs[a]! ? b : a))
    if (!sel.length || probs[e]! > Math.max(...sel.map((k) => probs[k]!))) {
      sel = [e]
      chosen = 'exclusive'
    }
  }
  if (m.fallback != null && !sel.length && oneOk && probs[m.fallback]! >= (m.fallbackThreshold ?? m.threshold)) {
    sel = [m.fallback]
    chosen = 'fallback'
  }
  let conf = 1
  for (const [k, v] of Object.entries(probs)) conf *= sel.includes(k) ? v : 1 - v
  const ans: MultiAnswer = { type: 'multi', selected: sel, probabilities: probs, threshold: m.threshold, set_confidence: conf }
  if (excl.length) {
    ans.constraints_applied = { exclusive: alone, fallback: m.fallback, chosen: sel.length ? chosen : 'empty' }
    if (m.fallback != null) {
      ans.constraints_applied.fallback_threshold = m.fallbackThreshold ?? m.threshold
      ans.constraints_applied.fallback_threshold_source = m.fallbackThreshold != null ? 'request' : 'default'
    }
  }
  return ans
}

export const NO_CERTIFICATE = 'no certified threshold for this type at this max_error'

/** Minimum expected cost action; with max_error, automatic actions below the type's certified threshold defer. */
export function actAnswer(item: Item, probs: Record<string, number>, conf: number, cal: Calibration, orders: 1 | 2): ActAnswer {
  const spec = item.act!
  const exp: Record<string, number> = {}
  for (const [a, row] of Object.entries(spec.costs))
    exp[a] = Object.entries(row).reduce((s, [z, c]) => s + probs[z]! * c, 0)
  // the action uses the exact costs; the response rounds them to 6 places, like basal-serve
  const shown = Object.fromEntries(Object.entries(exp).map(([a, v]) => [a, Math.round(v * 1e6) / 1e6]))
  const action = argmax(Object.fromEntries(Object.entries(exp).map(([a, v]) => [a, -v])))
  const ans: ActAnswer = {
    type: 'act',
    action,
    expected_costs: shown,
    answer: argmax(probs),
    probabilities: probs,
    confidence: conf,
    calibration: 'unvalidated',
  }
  if (spec.maxError != null) {
    const thr = certifiedThreshold(cal, item.prim, spec.maxError, orders)
    if (thr == null) ans.max_error = NO_CERTIFICATE
    if ((thr == null || conf < thr) && action !== spec.defer) {
      if (!spec.defer) throw new Error('max_error needs a defer action ("defer"/"human" or defer_action)')
      ans.action = spec.defer
      ans.refused = action
    }
    ans.deferred = ans.action === spec.defer
  }
  const temps = Boolean(cal.temperature_per_prim || cal.temperature_per_bucket)
  ans.calibration = temps && (item.prim === 'noul' || item.optionKeys === 'hide') ? 'validated' : 'unvalidated'
  return ans
}

/** Typed answer for a non-multi item from its calibrated probabilities (canonical option order). */
export function answerFor(item: Item, p: number[], cal: Calibration, orders: 1 | 2): Answer {
  const probs = Object.fromEntries(item.keys.map((k, i) => [k, p[i]!]))
  const conf = Math.max(...p)
  switch (item.type) {
    case 'act':
      return actAnswer(item, probs, conf, cal, orders)
    case 'noul':
      return { type: 'noul', noul: probs.true!, probabilities: probs, confidence: conf }
    case 'score':
      return {
        type: 'score',
        score: p.reduce((s, v, i) => s + i * v, 0),
        legend: Object.fromEntries(item.keys.map((k, i) => [k, item.options[i]!])),
        probabilities: probs,
        confidence: conf,
      }
    default:
      return { type: 'choice', choice: argmax(probs), probabilities: probs, confidence: conf }
  }
}
