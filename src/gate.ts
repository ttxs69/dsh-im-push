import { bodyHash } from './deliver.ts'
import { dateKey, inQuiet, nextLocalMidnight, nextQuietEnd, parseQuietHours } from './quiet.ts'
import type { Decision, PushConfig, PushState, TurnOutcome } from './types.ts'

export const QUIET_TOKEN = '.'
/** "Nothing to tell": the ASCII or the full-width stop, which is what a Chinese prompt actually gets back. */
export const isQuietText = (t: string): boolean => t === '' || t === QUIET_TOKEN || t === '。'

export interface GateInput {
  config: PushConfig
  state: PushState
  now: number
  outcome: TurnOutcome
  hasChat: boolean
  bound: boolean
  /** The caller already charged this turn and it hit the cap: the content is paid for, let it through. */
  paid?: boolean
  /** The owner just wrote and this is the reply (a turn's text, a command answer, the read-back of a new job): the cooldown,
   *  quiet hours and the daily limit (all meant for unsolicited pushes) neither hold nor drop it. The circuit still does.
   *  Not for a follow job's hit: the owner did not just write, so it keeps the quiet-hours hold and the daily limit. */
  requested?: boolean
  /** A notice the plugin owes the owner without being asked (the day's budget ran out with jobs still active; a job's checks keep
   *  failing): the cooldown does not hold it; quiet hours and the daily limit still do, since the owner did not just write. */
  cooldownFree?: boolean
  /** The answer to an owner command: the same text twice in a minute is two answers, not a duplicate push. */
  command?: boolean
}

/** "No text", "." and whitespace-only are the one silence token. */
export function isSilent(text: string): boolean {
  const t = text.trim()
  return isQuietText(t)
}

export function truncate(text: string, maxChars: number): { text: string; truncated: number } {
  if (text.length <= maxChars) return { text, truncated: 0 }
  const cut = maxChars - 20
  return { text: `${text.slice(0, cut)}…（截断 ${text.length - cut} 字）`, truncated: text.length - cut }
}

export function opId(outcome: TurnOutcome): string {
  return `push:${outcome.sessionId}:${outcome.turn}`
}

export function overBudget(state: PushState, config: PushConfig): boolean {
  return state.day.inputTokens >= config.dailyInputTokens || state.day.turns >= config.maxTurnsPerDay
}

/**
 * Code-level gate. Order is priority. Every branch is a decision the caller logs.
 * The quiet-hours and cooldown branches hold instead of dropping.
 */
export function decide(input: GateInput): Decision {
  const { config, state, now, outcome } = input
  if (!config.enabled) return { kind: 'skip', reason: 'disabled' }
  if (isSilent(outcome.text)) return { kind: 'skip', reason: 'quiet' }
  if (!input.paid && overBudget(state, config)) return { kind: 'skip', reason: 'budget' }
  const range = parseQuietHours(config.quietHours)
  if (state.circuitOpenAt !== undefined) return { kind: 'hold', reason: 'circuit' }
  if (!input.requested && inQuiet(now, range, config.timeZone)) return { kind: 'hold', reason: 'quiet' }
  const last = state.day.lastConfirmedAt
  if (!input.requested && !input.cooldownFree && last !== undefined && now - last < config.cooldownMinutes * 60_000) return { kind: 'hold', reason: 'cooldown' }
  // Duplicate means the same body confirmed within the last 60 minutes, not any time today.
  if (!input.command && state.day.recent.some((r) => now - r.ts < DUPLICATE_WINDOW_MS && r.hash === bodyHash(outcome.text))) return { kind: 'skip', reason: 'duplicate' }
  if (!input.requested && state.day.count >= config.dailyLimit) return { kind: 'skip', reason: 'daily-limit' }
  if (!input.bound) return { kind: 'skip', reason: 'unbound' }
  if (!input.hasChat) return { kind: 'skip', reason: 'no-chat' }
  const t = truncate(outcome.text, config.maxChars)
  return { kind: 'send', text: t.text, op: opId(outcome), truncated: t.truncated, requested: input.requested === true }
}

/**
 * Whether a held digest may go out now: outside quiet hours, past cooldown, circuit closed, cap left.
 * Token budget does not apply: the content was already paid for, dropping it would waste it.
 */
/** Same body confirmed inside this window is not sent again. */
export const DUPLICATE_WINDOW_MS = 60 * 60_000

export function canRelease(state: PushState, config: PushConfig, now: number): boolean {
  if (state.held.length === 0) return false
  if (state.circuitOpenAt !== undefined) return false
  if (inQuiet(now, parseQuietHours(config.quietHours), config.timeZone)) return false
  const last = state.day.lastConfirmedAt
  if (last !== undefined && now - last < config.cooldownMinutes * 60_000) return false
  return state.day.count < config.dailyLimit
}

/** When a held digest may next go out: the earliest of quiet end, cooldown end and local midnight (budget reset). Infinity when nothing can release it. */
export function nextReleaseAt(state: PushState, config: PushConfig, now: number): number {
  const range = parseQuietHours(config.quietHours)
  const quietEnd = nextQuietEnd(now, range, config.timeZone)
  if (quietEnd !== undefined) return quietEnd
  if (state.circuitOpenAt !== undefined) return Number.POSITIVE_INFINITY
  const last = state.day.lastConfirmedAt
  const cooldownEnd = last !== undefined && now - last < config.cooldownMinutes * 60_000 ? last + config.cooldownMinutes * 60_000 : undefined
  if (state.day.count >= config.dailyLimit) return nextLocalMidnight(now, config.timeZone)
  return cooldownEnd ?? Number.POSITIVE_INFINITY
}

/**
 * Merge held items into one text, latest last, inside maxChars.
 * Every item gets an equal share; an item longer than its share is cut with its own marker. Items that do not fit at all are counted.
 */
export function digestText(held: readonly { text: string; ts: number }[], maxChars: number): string {
  const sorted = [...held].sort((a, b) => a.ts - b.ts)
  const head = `期间积累 ${sorted.length} 条：\n\n`
  const sep = '\n\n'
  const room = Math.max(0, maxChars - head.length)
  // Newest items first: when space is short, the latest information survives.
  const newest = [...sorted].reverse()
  const kept: string[] = []
  let used = 0
  let left = newest.length
  for (const h of newest) {
    const share = Math.floor((room - used) / left) - sep.length - 6
    if (share < 40) break
    const t = truncate(h.text.trim(), share)
    kept.unshift(`${h.text.trim().length > share ? '…' : ''}${t.text}`)
    used += t.text.length + sep.length + 6
    left--
  }
  const missing = sorted.length - kept.length
  const body = kept.map((t, i) => `${i + 1}. ${t}`).join(sep)
  const tail = missing > 0 ? `${sep}（另有 ${missing} 条放不下，未显示）` : ''
  return head + body + tail
}

export function digestOp(state: PushState, now: number, tz: string): string {
  return `push:digest:${dateKey(now, tz)}:${state.day.count}:${state.held.map((h) => h.ts).join(',')}`
}
