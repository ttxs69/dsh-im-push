import { dateKey, inQuiet, parseQuietHours } from './quiet.ts'
import type { Decision, PushConfig, PushState, TurnOutcome } from './types.ts'

export const QUIET_TOKEN = '.'

export interface GateInput {
  config: PushConfig
  state: PushState
  now: number
  outcome: TurnOutcome
  hasChat: boolean
  bound: boolean
  /** The caller already charged this turn and it hit the cap: the content is paid for, let it through. */
  paid?: boolean
}

/** "No text", "." and whitespace-only are the one silence token. */
export function isSilent(text: string): boolean {
  const t = text.trim()
  return t === '' || t === QUIET_TOKEN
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
  if (inQuiet(now, range, config.timeZone)) return { kind: 'hold', reason: 'quiet' }
  const last = state.day.lastConfirmedAt
  if (last !== undefined && now - last < config.cooldownMinutes * 60_000) return { kind: 'hold', reason: 'cooldown' }
  if (state.day.recent.some((r) => r.text === outcome.text)) return { kind: 'skip', reason: 'duplicate' }
  if (state.day.count >= config.dailyLimit) return { kind: 'skip', reason: 'daily-limit' }
  if (!input.bound) return { kind: 'skip', reason: 'unbound' }
  if (!input.hasChat) return { kind: 'skip', reason: 'no-chat' }
  const t = truncate(outcome.text, config.maxChars)
  return { kind: 'send', text: t.text, op: opId(outcome), truncated: t.truncated }
}

/**
 * Whether a held digest may go out now: outside quiet hours, past cooldown, circuit closed, cap left.
 * Token budget does not apply: the content was already paid for, dropping it would waste it.
 */
export function canRelease(state: PushState, config: PushConfig, now: number): boolean {
  if (state.held.length === 0) return false
  if (state.circuitOpenAt !== undefined) return false
  if (inQuiet(now, parseQuietHours(config.quietHours), config.timeZone)) return false
  const last = state.day.lastConfirmedAt
  if (last !== undefined && now - last < config.cooldownMinutes * 60_000) return false
  return state.day.count < config.dailyLimit
}

/** Merge held items into one text. Latest last. */
export function digestText(held: readonly { text: string; ts: number }[], maxChars: number): string {
  const sorted = [...held].sort((a, b) => a.ts - b.ts)
  const head = `期间积累 ${sorted.length} 条：\n\n`
  let body = sorted.map((h, i) => `${i + 1}. ${h.text.trim()}`).join('\n\n')
  if (head.length + body.length > maxChars) {
    body = body.slice(0, Math.max(0, maxChars - head.length - 40)) + '…（截断）'
  }
  return head + body
}

export function digestOp(state: PushState, now: number, tz: string): string {
  return `push:digest:${dateKey(now, tz)}:${state.day.count}:${state.held.map((h) => h.ts).join(',')}`
}
