import type { TurnOutcome } from './types.ts'

export interface TrackedTurn {
  turn: number
  lastText: string
  /** step -> largest uncached input seen for that step (attempt and message events both report it). */
  steps: Map<number, number>
}

export interface SessionLike {
  id: string
  header?: { agentPreset?: string; origin?: string }
}

export interface EventLike {
  type: string
  seq?: number
  data?: any
}

export function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((c: any) => c?.type === 'text')
    .map((c: any) => String(c?.text ?? ''))
    .join('')
}

/** Host caliber: the last stream chunk that carries a usage block (dsh-token-meter turn-usage.ts:77-79). */
export function streamUsage(stream: unknown): any {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i--) {
    const u = (stream[i] as any)?.usage
    if (u && typeof u.inputTokens === 'number') return u
  }
  return undefined
}

function charge(t: TrackedTurn, step: number | undefined, usage: any): void {
  const n = Number(usage?.inputTokens)
  if (!Number.isFinite(n)) return
  // Events without a step (hand-built or older hosts) share one bucket: never double-counted, at worst under-counted.
  const key = Number(step ?? 0)
  t.steps.set(key, Math.max(t.steps.get(key) ?? 0, n))
}

/**
 * Accumulates one managed session's events and yields a TurnOutcome on every turn end.
 * A non-completed turn yields completed=false with empty text so the caller still charges its tokens.
 */
export class TurnTracker {
  private readonly turns = new Map<string, TrackedTurn>()
  private readonly preset: string
  private readonly isFollow: (sessionId: string) => boolean

  constructor(preset: string, isFollow: (sessionId: string) => boolean = () => false) {
    this.preset = preset
    this.isFollow = isFollow
  }

  manages(session: SessionLike | undefined): boolean {
    const h = session?.header
    return (!!h && h.agentPreset === this.preset && h.origin === undefined) || this.isFollow(session?.id ?? '')
  }

  isTracked(sessionId: string): boolean {
    return this.turns.has(sessionId)
  }

  /** Input tokens charged so far in the session's running turn: the largest value seen per step, summed. */
  inputSoFar(sessionId: string): number {
    let sum = 0
    for (const n of this.turns.get(sessionId)?.steps.values() ?? []) sum += n
    return sum
  }

  forget(sessionId: string): void {
    this.turns.delete(sessionId)
  }

  observe(session: SessionLike, event: EventLike): TurnOutcome | undefined {
    if (!this.manages(session)) return undefined
    const d = event.data ?? {}
    if (event.type === 'turn/start') {
      this.turns.set(session.id, { turn: d.turn, lastText: '', steps: new Map() })
      return undefined
    }
    const t = this.turns.get(session.id)
    if (!t) return undefined
    if (event.type === 'assistant/attempt') {
      charge(t, d.step, streamUsage(d.stream))
      return undefined
    }
    if (event.type === 'assistant/message') {
      if (d.interrupted === true) return undefined
      const text = textOf(d?.message?.content)
      if (text.trim() !== '') t.lastText = text
      charge(t, d.step, d?.usage)
      return undefined
    }
    if (event.type === 'turn/end') {
      this.turns.delete(session.id)
      const completed = d?.reason?.kind === 'completed'
      return {
        sessionId: session.id,
        turn: t.turn,
        completed,
        text: completed ? t.lastText : '',
        inputTokens: [...t.steps.values()].reduce((a, b) => a + b, 0),
      }
    }
    return undefined
  }
}
