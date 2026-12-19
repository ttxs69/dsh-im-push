export interface QuietRange {
  /** Minutes since local midnight, 0..1439. */
  startMin: number
  endMin: number
}

/** "22:00-08:00". Returns undefined when unset or empty. Throws on a malformed value. */
export function parseQuietHours(spec: string | undefined): QuietRange | undefined {
  if (spec === undefined || spec.trim() === '') return undefined
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(spec.trim())
  if (!m) throw new Error(`im-push: quietHours must look like "22:00-08:00", got "${spec}"`)
  const s = Number(m[1]) * 60 + Number(m[2])
  const e = Number(m[3]) * 60 + Number(m[4])
  if (s > 1439 || e > 1439 || s === e) throw new Error(`im-push: quietHours "${spec}" is empty or out of range`)
  return { startMin: s, endMin: e }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    fmtCache.set(tz, f)
  }
  return f
}

function parts(ms: number, tz: string): { date: string; min: number } {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) }
}

/** Calendar date of `ms` in `tz`, YYYY-MM-DD. */
export function dateKey(ms: number, tz: string): string {
  return parts(ms, tz).date
}

export function minuteOfDay(ms: number, tz: string): number {
  return parts(ms, tz).min
}

export function inQuiet(ms: number, range: QuietRange | undefined, tz: string): boolean {
  if (!range) return false
  const m = minuteOfDay(ms, tz)
  if (range.startMin < range.endMin) return m >= range.startMin && m < range.endMin
  return m >= range.startMin || m < range.endMin
}

/** Start of the next local minute after `ms` at which inQuiet flips to false; undefined without quiet hours. */
export function nextQuietEnd(ms: number, range: QuietRange | undefined, tz: string): number | undefined {
  if (!range) return undefined
  if (!inQuiet(ms, range, tz)) return undefined
  // Walk forward in minute steps from the next minute; quiet ranges are at most 24h, so this is bounded.
  const next = Math.floor(ms / 60_000) * 60_000 + 60_000
  let t = next
  for (let i = 0; i < 24 * 60 + 1; i++) {
    if (!inQuiet(t, range, tz)) return t
    t += 60_000
  }
  return next
}

/** Local midnight after `ms` in `tz`, as epoch ms. */
export function nextLocalMidnight(ms: number, tz: string): number {
  const next = Math.floor(ms / 60_000) * 60_000 + 60_000
  let t = next
  while (dateKey(t, tz) === dateKey(ms, tz)) t += 60_000
  return t
}
