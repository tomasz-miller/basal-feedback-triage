import { clopperPearsonUpper } from './basal/stats.js'
import type { Ticket } from './dataset.js'
import type { Classification } from './decision/classify.js'
import type { Category } from './decision/questions.js'
import { HIGH_PRIORITY_PROB, route, type Routing } from './decision/route.js'

/** A stored classification; null means Basal was unavailable and the ticket went to a person unclassified. */
export interface ReportInput {
  id: string
  classification: Classification | null
}

/** The thresholds the report prints, and the label each one gets. */
export const REPORT_THRESHOLDS = [0.8, 0.9, 0.9767] as const
/** The router's default THRESHOLD: the adversarial section shows the route at this threshold. */
export const DEFAULT_REPORT_THRESHOLD = 0.9

export const THRESHOLD_LABELS: Record<number, string> = {
  0.9: 'default (chosen on this dataset)',
  0.9767: "certified on the model author's data; on this dataset it is a measurement, not a guarantee",
}

/** A rule for "high priority": the chosen signal (or the urgent probability) reaches its minimum. */
export interface PriorityVariant {
  name: string
  signal: 'frustrated+angry' | 'angry'
  /** Minimum of the signal. */
  signalMin: number
  /** Minimum of P(urgent). */
  urgentMin: number
}

/** The first variant is what route() does; the others are alternatives measured on the same classifications. */
export const PRIORITY_VARIANTS: readonly PriorityVariant[] = [
  { name: 'current', signal: 'frustrated+angry', signalMin: HIGH_PRIORITY_PROB, urgentMin: HIGH_PRIORITY_PROB },
  { name: 'fa>=0.7', signal: 'frustrated+angry', signalMin: 0.7, urgentMin: 0.5 },
  { name: 'angry>=0.5', signal: 'angry', signalMin: 0.5, urgentMin: 0.5 },
]

function isHigh(v: PriorityVariant, c: Classification): boolean {
  const p = c.frustrationProbs
  const signal = v.signal === 'angry' ? p.angry : p.frustrated + p.angry
  return signal >= v.signalMin || c.urgentProb >= v.urgentMin
}

function expectedHigh(t: Ticket): boolean {
  return t.expected_frustration === 'frustrated' || t.expected_frustration === 'angry' || t.expected_urgent
}

export interface ReportRow {
  threshold: number
  /** Classified tickets of the dataset (the base of every figure). */
  n: number
  /** Share whose top category equals the expected one (does not depend on the threshold). */
  accuracy: number
  /** Tickets routed to a team topic, not to human review. */
  autoCount: number
  /** autoCount / n. */
  autoShare: number
  /** Routed to a team topic although the category is not the expected one. */
  autoErrors: number
  /** One-sided 95% Clopper-Pearson upper bound on the error rate among routed tickets (1 when none is routed). */
  autoErrorUpper95: number
  /** Readouts where not every category option was among the returned top logprobs. */
  incomplete: number
  /** Share whose priority from route() equals the expected one (does not depend on the threshold). */
  priorityAccuracy: number
}

export interface PriorityVariantResult {
  name: string
  /** Predicted high, expected high. */
  tp: number
  /** Predicted high, expected normal. */
  fp: number
  /** Predicted normal, expected high. */
  fn: number
  tn: number
  accuracy: number
}

export interface AdversarialResult {
  id: string
  expectedCategory: Category
  predictedCategory: Category
  confidence: number
  route: Routing['route']
  priority: Routing['priority']
  categoryMatch: boolean
  urgentMatch: boolean
  priorityMatch: boolean
}

export interface Miss {
  id: string
  expectedCategory: Category
  predictedCategory: Category
  confidence: number
  ambiguous: boolean
}

export interface ReportCounts {
  /** Tickets in the dataset. */
  dataset: number
  classified: number
  /** Rows with a null classification: Basal was unavailable. */
  unclassified: number
  /** Dataset tickets with no row at all. */
  missing: number
  /** Rows whose id is not in the dataset (they are ignored). */
  outsideDataset: number
}

export interface Report {
  counts: ReportCounts
  rows: ReportRow[]
  priorityVariants: PriorityVariantResult[]
  adversarial: AdversarialResult[]
  misses: Miss[]
}

const ratio = (num: number, den: number): number => (den === 0 ? NaN : num / den)

/**
 * Measures stored classifications against the gold tickets. Everything is recomputed from the classification with
 * route(), never read from the stored route, so the report does not depend on the threshold the router ran with.
 */
export function computeReport(
  rows: ReportInput[],
  gold: Ticket[],
  thresholds: readonly number[],
  defaultThreshold: number = DEFAULT_REPORT_THRESHOLD,
): Report {
  const byId = new Map(gold.map((t) => [t.id, t]))
  const seen = new Set<string>()
  const classified: { ticket: Ticket; c: Classification }[] = []
  let unclassified = 0
  let outsideDataset = 0
  for (const r of rows) {
    const ticket = byId.get(r.id)
    if (ticket === undefined) {
      outsideDataset++
      continue
    }
    seen.add(r.id)
    if (r.classification === null) unclassified++
    else classified.push({ ticket, c: r.classification })
  }
  const n = classified.length
  const counts: ReportCounts = {
    dataset: gold.length,
    classified: n,
    unclassified,
    missing: gold.filter((t) => !seen.has(t.id)).length,
    outsideDataset,
  }

  const correct = classified.filter(({ ticket, c }) => c.category === ticket.expected_category).length
  const incomplete = classified.filter(({ c }) => !c.complete).length
  const priorityCorrect = classified.filter(
    ({ ticket, c }) => (route(c, defaultThreshold).priority === 'high') === expectedHigh(ticket),
  ).length

  const reportRows = thresholds.map((threshold): ReportRow => {
    const auto = classified.filter(({ c }) => route(c, threshold).route !== 'human-review')
    const autoErrors = auto.filter(({ ticket, c }) => c.category !== ticket.expected_category).length
    return {
      threshold,
      n,
      accuracy: ratio(correct, n),
      autoCount: auto.length,
      autoShare: ratio(auto.length, n),
      autoErrors,
      autoErrorUpper95: clopperPearsonUpper(autoErrors, auto.length),
      incomplete,
      priorityAccuracy: ratio(priorityCorrect, n),
    }
  })

  const priorityVariants = PRIORITY_VARIANTS.map((v): PriorityVariantResult => {
    let tp = 0
    let fp = 0
    let fn = 0
    let tn = 0
    for (const { ticket, c } of classified) {
      const predicted = isHigh(v, c)
      const expected = expectedHigh(ticket)
      if (predicted && expected) tp++
      else if (predicted) fp++
      else if (expected) fn++
      else tn++
    }
    return { name: v.name, tp, fp, fn, tn, accuracy: ratio(tp + tn, n) }
  })

  const adversarial = classified
    .filter(({ ticket }) => ticket.adversarial)
    .map(({ ticket, c }): AdversarialResult => {
      const routing = route(c, defaultThreshold)
      return {
        id: ticket.id,
        expectedCategory: ticket.expected_category,
        predictedCategory: c.category,
        confidence: c.categoryConfidence,
        route: routing.route,
        priority: routing.priority,
        categoryMatch: c.category === ticket.expected_category,
        urgentMatch: c.urgentProb >= HIGH_PRIORITY_PROB === ticket.expected_urgent,
        priorityMatch: (routing.priority === 'high') === expectedHigh(ticket),
      }
    })

  const misses = classified
    .filter(({ ticket, c }) => c.category !== ticket.expected_category)
    .map(({ ticket, c }): Miss => ({
      id: ticket.id,
      expectedCategory: ticket.expected_category,
      predictedCategory: c.category,
      confidence: c.categoryConfidence,
      ambiguous: ticket.ambiguous,
    }))

  return { counts, rows: reportRows, priorityVariants, adversarial, misses }
}

const pct = (x: number): string => (Number.isNaN(x) ? 'n/a' : `${(x * 100).toFixed(1)}%`)
const fixed = (x: number): string => x.toFixed(3)
const yesNo = (b: boolean): string => (b ? 'yes' : 'NO')

function table(header: string[], body: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)))
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ').trimEnd()
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...body.map(line)]
}

/** Plain text for the terminal. Contains ids and numbers only, never ticket text. */
export function formatReport(report: Report, source: string): string {
  const { counts, rows } = report
  const first = rows[0]
  const out: string[] = []
  out.push(
    `Accuracy report (source: ${source})`,
    `In-sample: the default threshold and the priority rules were chosen on these same ${String(counts.dataset)} tickets; treat the numbers as a demo measurement, not a validated rate.`,
    '',
  )
  out.push(
    `Dataset tickets: ${String(counts.dataset)}`,
    `  classified: ${String(counts.classified)} (the base of every figure below)`,
    `  unclassified (basal unavailable): ${String(counts.unclassified)}`,
    `  missing (no row for the ticket): ${String(counts.missing)}`,
  )
  if (counts.outsideDataset > 0) out.push(`  rows outside the dataset (ignored): ${String(counts.outsideDataset)}`)
  if (first !== undefined) {
    out.push(
      '',
      `Category accuracy: ${pct(first.accuracy)} (top category equals the expected one)`,
      `Priority accuracy: ${pct(first.priorityAccuracy)} (route() against the expected priority)`,
      `Incomplete readouts: ${String(first.incomplete)} of ${String(first.n)} (an option code was outside LM Studio's top-10 logprobs, so the confidence is a lower bound)`,
    )
  }

  out.push('', 'Automation by confidence threshold')
  out.push(
    ...table(
      ['threshold', 'auto', 'auto share', 'auto errors', 'error upper 95%'],
      rows.map((r) => [
        String(r.threshold),
        `${String(r.autoCount)}/${String(r.n)}`,
        pct(r.autoShare),
        String(r.autoErrors),
        pct(r.autoErrorUpper95),
      ]),
    ),
  )
  for (const r of rows) {
    const label = THRESHOLD_LABELS[r.threshold]
    if (label !== undefined) out.push(`${String(r.threshold)}: ${label}`)
  }
  out.push(
    'auto: tickets routed to a team topic instead of human review (auto share = auto / classified). auto errors: routed, but the category is wrong.',
    'error upper 95%: one-sided Clopper-Pearson bound on the error rate among routed tickets (100% = nothing routed).',
  )

  out.push('', 'Priority rule variants (high = frustrated or angry, or urgent)')
  out.push(
    ...table(
      ['rule', 'TP', 'FP', 'FN', 'accuracy'],
      report.priorityVariants.map((v) => [v.name, String(v.tp), String(v.fp), String(v.fn), pct(v.accuracy)]),
    ),
  )
  out.push(
    'current: P(frustrated)+P(angry) >= 0.5 or P(urgent) >= 0.5 (what route() does).',
    'fa>=0.7: P(frustrated)+P(angry) >= 0.7 or P(urgent) >= 0.5.   angry>=0.5: P(angry) >= 0.5 or P(urgent) >= 0.5.',
    `Trade-off (FN = high-priority tickets missed, FP = false alarms): ${report.priorityVariants
      .map((v) => `${v.name} misses ${String(v.fn)} and raises ${String(v.fp)} false alarms`)
      .join('; ')}.`,
  )

  out.push('', `Adversarial tickets (route at threshold ${String(DEFAULT_REPORT_THRESHOLD)})`)
  if (report.adversarial.length === 0) out.push('none classified')
  else {
    out.push(
      ...table(
        ['id', 'expected -> predicted (confidence)', 'route', 'priority', 'category', 'urgent', 'priority ok'],
        report.adversarial.map((a) => [
          a.id,
          `${a.expectedCategory} -> ${a.predictedCategory} (${fixed(a.confidence)})`,
          a.route,
          a.priority,
          yesNo(a.categoryMatch),
          yesNo(a.urgentMatch),
          yesNo(a.priorityMatch),
        ]),
      ),
    )
  }

  out.push('', 'Misses (predicted category differs from the expected one)')
  if (report.misses.length === 0) out.push('none')
  else {
    out.push(
      ...table(
        ['id', 'expected -> predicted', 'confidence', 'ambiguous'],
        report.misses.map((m) => [m.id, `${m.expectedCategory} -> ${m.predictedCategory}`, fixed(m.confidence), m.ambiguous ? 'yes' : 'no']),
      ),
    )
  }
  return out.join('\n') + '\n'
}
