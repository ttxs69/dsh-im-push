import type { TurnOutcome } from './types.ts'

export interface TrackedTurn {
  turn: number
  lastText: string
  inputTokens: number
  scheduleId?: string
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

/** schedule-reminder user messages carry the task id in their text. */
export function scheduleIdOf(text: string): string | undefined {
  const m = /schedule_id_json: "(schedule-[0-9a-f-]+)"/.exec(text)
  return m?.[1]
}

/**
 * Accumulates one managed session's events and yields a TurnOutcome on every turn end.
 * A non-completed turn yields completed=false with empty text so the caller still charges its tokens.
 */
export class TurnTracker {
  private readonly turns = new Map<string, TrackedTurn>()
  private readonly preset: string

  constructor(preset: string) {
    this.preset = preset
  }

  manages(session: SessionLike | undefined): boolean {
    const h = session?.header
    return !!h && h.agentPreset === this.preset && h.origin === undefined
  }

  forget(sessionId: string): void {
    this.turns.delete(sessionId)
  }

  observe(session: SessionLike, event: EventLike): TurnOutcome | undefined {
    if (!this.manages(session)) return undefined
    const d = event.data ?? {}
    if (event.type === 'turn/start') {
      this.turns.set(session.id, { turn: d.turn, lastText: '', inputTokens: 0 })
      return undefined
    }
    const t = this.turns.get(session.id)
    if (!t) return undefined
    if (event.type === 'user/message') {
      if (d?.source?.kind === 'schedule') t.scheduleId = scheduleIdOf(textOf(d?.content))
      return undefined
    }
    if (event.type === 'assistant/message') {
      if (d.interrupted === true) return undefined
      const text = textOf(d?.message?.content)
      if (text.trim() !== '') t.lastText = text
      t.inputTokens += Number(d?.usage?.inputTokens ?? 0)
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
        inputTokens: t.inputTokens,
        scheduleId: t.scheduleId,
        endedAt: Date.now(),
      }
    }
    return undefined
  }
}
