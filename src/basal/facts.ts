// copied from basal-demo@b3c7a26 src/basal/facts.ts
// facts: "auto" — helper facts computed from a Polish state and appended to it, so the model reads the arithmetic
// instead of doing it. Ported from rkinas/basal@v2.0.0 basal/facts.py, calendar and VAT part only:
//   - every date in the text: weekday, and whether it is a statutory day off (with the holiday name);
//   - day gaps between consecutive dates;
//   - "today minus N days" for "N dni temu" when the text states today's date;
//   - date + duration for the durations the text mentions (calendar arithmetic only);
//   - net/gross amounts for the VAT rates mentioned (23%, 8%, 5%), for the first amounts in zł.
// Not ported: the money arithmetic of facts.py (_money: euro × rate, budget remainders, quantity × price, tiered prices,
// comparisons). With such amounts in the state, basal-serve appends more lines than this port.

const MONTHS = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia']
const WEEKDAYS = ['poniedziałek', 'wtorek', 'środa', 'czwartek', 'piątek', 'sobota', 'niedziela']
export const HEADER = 'Fakty pomocnicze (wyliczone automatycznie, bez oceny prawnej):'
const MAX_DATES = 6
const MAX_DURATIONS = 3
const MAX_AMOUNTS = 3

// Python's \b and \w are Unicode-aware; JavaScript's are ASCII-only even with the u flag, so the word boundaries
// next to Polish letters are written as look-arounds.
const W = String.raw`[\p{L}\p{N}_]`
const B0 = String.raw`(?<!${W})` // \b before a word character
const B1 = String.raw`(?!${W})` // \b after a word character
const rx = (s: string) => new RegExp(s, 'gud') // d: group offsets, like Python's m.start(n)

const DATE_TXT = rx(String.raw`${B0}(\d{1,2}) (${MONTHS.join('|')}) (\d{4})(?: r\.)?`)
const DATE_NUM = rx(String.raw`${B0}(\d{1,2})\.(\d{1,2})\.(\d{4})${B1}`)
const DATE_ISO = rx(String.raw`${B0}(\d{4})-(\d{2})-(\d{2})${B1}`)
const DURATION = rx(String.raw`${B0}(\d{1,3}) (dni|dnia|dzień|tygodni|tygodnie|tydzień|miesięcy|miesiące|miesiąc|lat|lata|rok)${B1}`)
const DUR_WORD = rx(String.raw`${B0}(tydzień|tygodnia|miesiąc|miesiąca|rok|roku)${B1}`)
const AGO = rx(String.raw`${B0}(\d{1,3}) (dni|dzień) temu${B1}`)
const TODAY = rx(String.raw`${B0}(?:[Dd]ziś|[Dd]zisiaj)(?: jest| mamy|:)? `)
const AMOUNT = rx(String.raw`(?<![\d,])${B0}(\d{1,3}(?:[ ]\d{3})+(?:,\d{2})?|\d+(?:,\d{2})?) zł${B1}`)
const VAT = rx(String.raw`(?<![\d,.])${B0}(23|8|5) ?%`)
const VAT_CTX = new RegExp(String.raw`${B0}VAT${B1}|${B0}podat${W}* od towarów`, 'u')
const BOUND = rx(String.raw`[.;!?](?=\s+[A-ZĄĆĘŁŃÓŚŹŻ„"(])|\n`)
const RATE = String.raw`(\d{1,2},\d{2,4})[ \u00a0]?(?:zł|PLN)${B1}`
const EURO = String.raw`(?:euro${B1}|EUR${B1}|€)`
const EURO_AMT = String.raw`(?<![\d,])${B0}(\d{1,3}(?:[ \u00a0]\d{3})*(?:,\d{1,2})?)[ \u00a0]?${EURO}`
const RATE_ANY = rx(String.raw`(?<![\d,])${B0}${RATE}`)
const RATE_PER = rx(String.raw`(?<![\d,])${B0}${RATE}[ \u00a0]?(?:za|/)[ \u00a0]?(?:1[ \u00a0])?${EURO}`)
const RATE_EQ = rx(String.raw`${B0}1[ \u00a0]?${EURO}[ \u00a0]?=[ \u00a0]?${RATE}`)
const EURO_X_RATE = rx(String.raw`${EURO_AMT}[ \u00a0]?[×*][ \u00a0]?${RATE}`)
const KURS = rx(String.raw`${B0}[Kk]urs${W}*`)

// ---- calendar (UTC dates, no time zone involved) ----

type Day = { y: number; m: number; d: number }
/** Date.UTC maps years 0-99 to 1900-1999; setUTCFullYear does not. */
const utc = (y: number, m0: number, d: number) => new Date(0).setUTCFullYear(y, m0, d)
const ms = (x: Day) => utc(x.y, x.m - 1, x.d)
const fromMs = (t: number): Day => {
  const d = new Date(t)
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }
}
const key = (x: Day) => `${x.y}-${x.m}-${x.d}`
const DAY = 86_400_000

function mkDate(y: number, m: number, d: number): Day | null {
  if (y < 1 || m < 1 || m > 12 || d < 1) return null
  const t = fromMs(utc(y, m - 1, d))
  return t.m === m && t.d === d ? { y, m, d } : null
}
const plusDays = (x: Day, n: number) => fromMs(ms(x) + n * DAY)
/** Monday = 0, like Python's date.weekday(). */
const weekday = (x: Day) => (new Date(ms(x)).getUTCDay() + 6) % 7
const daysBetween = (a: Day, b: Day) => Math.round((ms(b) - ms(a)) / DAY)
const fmt = (x: Day) => `${x.d} ${MONTHS[x.m - 1]} ${x.y} r.`

function addMonths(x: Day, k: number): Day {
  const t = x.y * 12 + x.m - 1 + k
  const y = Math.floor(t / 12)
  const m = (t % 12) + 1
  const last = fromMs(utc(y, m, 1) - DAY).d
  return { y, m, d: Math.min(x.d, last) }
}

function easter(y: number): Day {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100
  const d = Math.floor(b / 4), e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4), k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  return { y, m: Math.floor((h + l - 7 * m + 114) / 31), d: ((h + l - 7 * m + 114) % 31) + 1 }
}

/** Statutory days off in Poland (ustawa z 18 stycznia 1951 r.; 24 December from 2025). */
export function holidays(y: number): Map<string, string> {
  const e = easter(y)
  const h = new Map<string, string>([
    [key({ y, m: 1, d: 1 }), 'Nowy Rok'],
    [key({ y, m: 1, d: 6 }), 'Trzech Króli'],
    [key(e), 'Wielkanoc'],
    [key(plusDays(e, 1)), 'Poniedziałek Wielkanocny'],
    [key({ y, m: 5, d: 1 }), 'Święto Pracy'],
    [key({ y, m: 5, d: 3 }), 'Święto Konstytucji 3 Maja'],
    [key(plusDays(e, 49)), 'Zielone Świątki'],
    [key(plusDays(e, 60)), 'Boże Ciało'],
    [key({ y, m: 8, d: 15 }), 'Wniebowzięcie NMP'],
    [key({ y, m: 11, d: 1 }), 'Wszystkich Świętych'],
    [key({ y, m: 11, d: 11 }), 'Święto Niepodległości'],
    [key({ y, m: 12, d: 25 }), 'Boże Narodzenie'],
    [key({ y, m: 12, d: 26 }), 'drugi dzień Bożego Narodzenia'],
  ])
  if (y >= 2025) h.set(key({ y, m: 12, d: 24 }), 'Wigilia Bożego Narodzenia')
  return h
}

/** Dates in order of first appearance, deduplicated. */
function dates(text: string): Day[] {
  const found: { pos: number; day: Day }[] = []
  const add = (pos: number, day: Day | null) => day && found.push({ pos, day })
  for (const m of text.matchAll(DATE_TXT)) add(m.index, mkDate(+m[3]!, MONTHS.indexOf(m[2]!) + 1, +m[1]!))
  for (const m of text.matchAll(DATE_NUM)) add(m.index, mkDate(+m[3]!, +m[2]!, +m[1]!))
  for (const m of text.matchAll(DATE_ISO)) add(m.index, mkDate(+m[1]!, +m[2]!, +m[3]!))
  found.sort((a, b) => a.pos - b.pos || ms(a.day) - ms(b.day))
  const out: Day[] = []
  for (const { day } of found) if (!out.some((x) => key(x) === key(day))) out.push(day)
  return out
}

type Unit = 'd' | 'w' | 'm' | 'y'

function durations(text: string): [number, Unit][] {
  const out: [number, Unit][] = []
  const has = (n: number, u: Unit) => out.some(([a, b]) => a === n && b === u)
  for (const m of text.matchAll(DURATION)) {
    const n = +m[1]!
    const u = m[2]!
    const unit: Unit = u.startsWith('d') ? 'd' : u.startsWith('ty') ? 'w' : u.startsWith('mie') ? 'm' : 'y'
    const end = m.index + m[0].length
    if (!has(n, unit) && !window(text, end, 5).startsWith(' temu')) out.push([n, unit])
  }
  for (const m of text.matchAll(DUR_WORD)) {
    const unit = ({ ty: 'w', mi: 'm', ro: 'y' } as const)[m[1]!.slice(0, 2) as 'ty' | 'mi' | 'ro']
    if (!has(1, unit)) out.push([1, unit])
  }
  return out.slice(0, MAX_DURATIONS)
}

function plus(x: Day, n: number, unit: Unit): Day {
  if (unit === 'd') return plusDays(x, n)
  if (unit === 'w') return plusDays(x, 7 * n)
  if (unit === 'm') return addMonths(x, n)
  return mkDate(x.y + n, x.m, x.d) ?? { y: x.y + n, m: x.m, d: 28 }
}

const UNIT_PL: Record<Unit, [string, string]> = { d: ['dzień', 'dni'], w: ['tydzień', 'tygodnie'], m: ['miesiąc', 'miesiące'], y: ['rok', 'lata'] }

/**
 * n characters of text from UTF-16 offset a, counted in code points like Python's str slicing (an emoji is one
 * character there, two here). The result is a prefix of text.slice(a), so offsets into it stay valid.
 */
function window(text: string, a: number, n: number): string {
  let end = a
  for (let i = 0; i < n && end < text.length; i++) end += text.codePointAt(end)! > 0xffff ? 2 : 1
  return text.slice(a, end)
}

// ---- money (exact, in grosze, rounding half up like Decimal.quantize(ROUND_HALF_UP)) ----

/** "1 234,5" -> value × 10^scale as a BigInt fraction. */
function parseDec(raw: string): { n: bigint; d: bigint } {
  const s = raw.replace(/[ \u00a0]/g, '').replace(',', '.')
  const [i, f = ''] = s.split('.')
  return { n: BigInt(i! + f), d: 10n ** BigInt(f.length) }
}

/** Round n/d (n, d > 0) half up to an integer. */
const roundHalfUp = (n: bigint, d: bigint) => (2n * n + d) / (2n * d)

function plAmount(grosze: bigint): string {
  const zl = grosze / 100n
  const gr = (grosze % 100n).toString().padStart(2, '0')
  return `${zl.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${gr} zł`
}

/** Window of n characters from a, up to the end of the sentence. */
function cut(text: string, a: number, n: number) {
  const w = window(text, a, n)
  const b = new RegExp(BOUND.source, 'u').exec(w)
  return b ? w.slice(0, b.index) : w
}

/** Positions of the exchange rates the text states (1 < rate < 10): such an amount gets no VAT line. */
function ratePositions(text: string): Set<number> {
  const rates: [number, string][] = []
  // the d flag fills `indices`; the TS lib in use does not type it
  const start = (m: RegExpMatchArray, g: number) => (m as RegExpMatchArray & { indices: [number, number][] }).indices[g]![0]
  for (const m of text.matchAll(KURS)) {
    const end = m.index + m[0].length
    for (const r of cut(text, end, 160).matchAll(RATE_ANY)) rates.push([end + start(r, 1), r[1]!])
  }
  for (const re of [RATE_PER, RATE_EQ]) for (const m of text.matchAll(re)) rates.push([start(m, 1), m[1]!])
  for (const m of text.matchAll(EURO_X_RATE)) rates.push([start(m, 2), m[2]!])
  const value = (r: string) => Number(r.replace(',', '.'))
  return new Set(rates.filter(([, r]) => 1 < value(r) && value(r) < 10).map(([p]) => p))
}

/** VAT rates a text states (23, 8, 5) with "VAT" or "podatek od towarów" in the same sentence. */
function vatRates(text: string): Set<number> {
  const bounds = [...text.matchAll(BOUND)].map((m) => m.index)
  const out = new Set<number>()
  for (const m of text.matchAll(VAT)) {
    let i = 0
    while (i < bounds.length && bounds[i]! < m.index) i++
    const from = i ? bounds[i - 1]! + 1 : 0
    const to = i < bounds.length ? bounds[i]! : text.length
    if (VAT_CTX.test(text.slice(from, to))) out.add(+m[1]!)
  }
  return out
}

/** The helper facts for a state, as a list of lines (empty if nothing to compute). */
export function facts(text: string): string[] {
  const lines: string[] = []
  const ds = dates(text).slice(0, MAX_DATES)
  for (const d of ds) {
    let tag = WEEKDAYS[weekday(d)]!
    const h = holidays(d.y).get(key(d))
    if (h) tag += `; dzień ustawowo wolny od pracy (${h})`
    lines.push(`${fmt(d)} to ${tag}`)
  }
  for (let i = 0; i + 1 < ds.length; i++) {
    const n = daysBetween(ds[i]!, ds[i + 1]!)
    lines.push(`Od ${fmt(ds[i]!)} do ${fmt(ds[i + 1]!)}: ${Math.abs(n)} dni (${n >= 0 ? 'później' : 'wcześniej'})`)
  }
  const t = new RegExp(TODAY.source, 'u').exec(text)
  if (t) {
    const end = t.index + t[0].length
    const today = dates(window(text, end, 40))
    if (today.length)
      for (const g of text.matchAll(AGO)) {
        const n = +g[1]!
        lines.push(`${n} dni przed ${fmt(today[0]!)} to ${fmt(plusDays(today[0]!, -n))}`)
      }
  }
  const durs = durations(text)
  for (const d of ds.slice(0, 3))
    for (const [n, unit] of durs) {
      const [one, many] = UNIT_PL[unit]
      const r = plus(d, n, unit)
      lines.push(`${fmt(d)} + ${n} ${n === 1 ? one : many} (kalendarzowo) = ${fmt(r)} (${WEEKDAYS[weekday(r)]})`)
    }
  const rates = [...vatRates(text)].sort((a, b) => b - a)
  const rateAt = ratePositions(text)
  const amounts = [...text.matchAll(AMOUNT)].filter((m) => !rateAt.has(m.index)).slice(0, MAX_AMOUNTS)
  for (const m of amounts) {
    const x = parseDec(m[1]!)
    const grosze = roundHalfUp(x.n * 100n, x.d)
    for (const r of rates) {
      const k = 100n + BigInt(r) // (1 + r/100) × 100
      const kk = `1,${String(r).padStart(2, '0')}`
      const gross = roundHalfUp(x.n * k, x.d) // x × k in grosze
      const net = roundHalfUp(x.n * 10_000n, x.d * k) // x ÷ k in grosze
      lines.push(`${plAmount(grosze)} × ${kk} = ${plAmount(gross)}; ${plAmount(grosze)} ÷ ${kk} = ${plAmount(net)}`)
    }
  }
  return lines
}

/** State with the helper facts appended (unchanged if there is nothing to compute). */
export function inject(state: string): string {
  const ls = facts(state)
  return ls.length ? `${state}\n\n${HEADER}\n${ls.map((x) => `- ${x}`).join('\n')}` : state
}
