import { createHash } from 'node:crypto'
import { RECENT_MAX } from './state.ts'
import type { EventRecord, PushState, SendResultLike, Sender } from './types.ts'

export const bodyHash = (text: string): string => createHash('sha256').update(text).digest('hex')

export type Emit = (rec: EventRecord) => void

const hay = (r: SendResultLike) => `${(r as any).error ?? ''} ${(r as any).report ?? ''}`

/** Host sentences meaning "this user does not accept active messages from this bot". Codes are not in ImSendResult. */
export const REFUSED = /does not allow active messages|rejected messages from this bot|ACTIVE_MESSAGE_REFUSED|no friend relationship with the user/
/** Host sentences meaning "too long". */
export const TOO_LONG = /exceeds the platform length limit/
/** Host sentences meaning a quota: worth one late retry, never the circuit. */
export const RATE_LIMIT = /quota exceeded|frequency limit exceeded|quota or frequency limit|rate limiting this bot/

export interface DeliverDeps {
  send: Sender
  state: PushState
  now: () => number
  emit: Emit
  /** Resolves after ms, or immediately when the caller disposes. */
  sleep: (ms: number) => Promise<void>
  /** True once the plugin instance was disposed; a disposed instance must not send or write. */
  disposed: () => boolean
  /** Gate for the 60s retry: daily limit and circuit still apply to it. */
  canRetry?: () => boolean
  session?: string
  turn?: number
  /** Follow job number the send is about, for the log. */
  job?: number
  /** The answer to an owner command: it spends none of the day's push quota (no count, no cooldown anchor). */
  command?: boolean
  /** The owner just wrote and this is the reply (the end text of the turn their message opened, the read-back of a new job): it spends none of the day's push quota either. The cooldown is still anchored by it. */
  requested?: boolean
  onCircuitOpen?: (at: number) => void
}

/** Redact ids from host error text before it reaches the log: long digit runs and long tokens. */
export function redact(text: string): string {
  return text.replace(/[0-9A-Fa-f]{24,}/g, '<id>').replace(/\d{8,}/g, '<n>').replace(/\s+/g, ' ').trim()
}

export function errorTag(result: SendResultLike | undefined, thrown: unknown): string {
  if (thrown !== undefined) {
    const code = (thrown as any)?.code
    return `reject:${typeof code === 'string' ? redact(code) : 'error'}`
  }
  // Host error sentences may echo ids or the message body; the log gets the classification only.
  if (result?.status === 'confirmed') return 'confirmed'
  const r: SendResultLike = result ?? { status: 'failed' }
  if (isRefused(r)) return 'failed:refused'
  if (isTooLong(r)) return 'failed:too-long'
  if (RATE_LIMIT.test(hay(result ?? { status: 'failed' }))) return 'failed:rate-limit'
  return `failed:${result?.status ?? 'unknown'}`
}

export const isRefused = (r: SendResultLike) => REFUSED.test(hay(r))
export const isTooLong = (r: SendResultLike) => TOO_LONG.test(hay(r))

/**
 * One send attempt chain, resolved only when the chain is over (including the 60s retry).
 * - confirmed: record, cooldown anchor, dedupe list.
 * - failed by refusal: count the streak; two in a row opens the circuit.
 * - dropped by host: recorded, never retried.
 * - failed otherwise, or too long: one retry after 60s (too long: half the text), then give up.
 * - uncertain or partial: recorded, never retried (partial already reached the chat).
 * - thrown: recorded as reject:<code>; conflict is an error.
 */
/** Resolves true when the chat got the text (confirmed or partial); false otherwise, so the caller can keep what it handed over. */
export async function deliver(deps: DeliverDeps, op: string, text: string): Promise<boolean> {
  let reached = false
  const { state, emit } = deps
  const base = { session: deps.session, turn: deps.turn, job: deps.job }
  const record = (id: string, outcome: string, level: EventRecord['level'] = 'info') =>
    emit({ ...base, ts: deps.now(), event: 'result', op: id, outcome, level })

  const attempt = async (id: string, body: string, retry: boolean): Promise<void> => {
    if (deps.disposed()) {
      record(id, 'aborted:disposed', 'warn')
      return
    }
    // Only an unsolicited push spends the daily limit; what the owner asked for does not.
    if (!deps.command && !deps.requested) state.day.count += 1
    emit({ ...base, ts: deps.now(), event: 'send', op: id, chars: body.length })
    let result: SendResultLike | undefined
    try {
      result = await deps.send(id, body)
    } catch (e) {
      const tag = errorTag(undefined, e)
      record(id, tag, tag === 'reject:conflict' ? 'error' : 'warn')
      return
    }
    if (deps.disposed()) {
      record(id, `ignored:disposed:${result.status}`, 'warn')
      return
    }
    if (result.status === 'confirmed') {
      reached = true
      if (!deps.command) state.day.lastConfirmedAt = deps.now()
      state.day.refusedStreak = 0
      state.day.recent.push({ hash: bodyHash(body), ts: deps.now() })
      if (state.day.recent.length > RECENT_MAX) state.day.recent.splice(0, state.day.recent.length - RECENT_MAX)
      record(id, 'confirmed')
      return
    }
    if (result.status === 'uncertain' || result.status === 'partial') {
      reached = result.status === 'partial'
      record(id, result.status, 'warn')
      return
    }
    if (result.dropped) {
      record(id, 'dropped', 'warn')
      return
    }
    if (isRefused(result)) {
      state.day.refusedStreak += 1
      if (state.day.refusedStreak >= 2 && state.circuitOpenAt === undefined) {
        state.circuitOpenAt = deps.now()
        emit({ ...base, ts: deps.now(), event: 'circuit', outcome: 'open', level: 'warn' })
        deps.onCircuitOpen?.(state.circuitOpenAt)
      }
      record(id, 'failed:refused', 'warn')
      return
    }
    if (!retry) {
      const half = isTooLong(result)
      const nextBody = half ? body.slice(0, Math.max(1, Math.floor(body.length / 2))) : body
      const why = half ? 'too-long' : RATE_LIMIT.test(hay(result)) ? 'rate-limit' : 'failed'
      if (deps.canRetry?.() === false) {
        record(id, `no-retry:${why}:gated`, 'warn')
        return
      }
      emit({ ...base, ts: deps.now(), event: 'retry', op: id, reason: why, level: 'warn' })
      await deps.sleep(60_000)
      if (deps.disposed()) {
        record(`${id}:r1`, 'aborted:disposed', 'warn')
        return
      }
      await attempt(`${id}:r1`, nextBody, true)
      return
    }
    record(id, errorTag(result, undefined), 'warn')
  }

  await attempt(op, text, false)
  return reached
}
