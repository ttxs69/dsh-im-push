import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveConfig, type RawConfig } from './config.ts'
import { deliver, type Emit } from './deliver.ts'
import { canRelease, decide, digestOp, digestText, isSilent, overBudget } from './gate.ts'
import { HELD_MAX, loadState, rollover, saveState, StateFileError } from './state.ts'
import { TurnTracker } from './turn.ts'
import type { EventRecord, PushState, TurnOutcome } from './types.ts'

export const name = 'im-push'
export const inject = ['im']

export interface ContextLike {
  im?: {
    send(chat: string, content: unknown, options?: { operationId?: string }): Promise<any>
    chat(key: string): unknown
  }
  get(name: string): any
  on(event: string, handler: (...args: any[]) => void): () => void
  effect(body: () => () => void): unknown
  config: RawConfig
}

export const chatKey = (bot: string, ownerOpenId: string): string => `${bot}|user:${ownerOpenId}`

/** DSH_HOME of the running host; isolated hosts (DSH_HOME=/tmp/x) get their own state and log. */
export function dshHome(env: Record<string, string | undefined> = process.env): string {
  return env.DSH_HOME ?? join(homedir(), '.dsh')
}

export const logFile = (env?: Record<string, string | undefined>) => join(dshHome(env), 'logs', 'im-push.jsonl')
export const stateFile = (env?: Record<string, string | undefined>) => join(dshHome(env), 'im-push', 'state.json')

/** Sessions whose schedule should be paused when the budget is gone or the circuit opened. */
function targetsPreset(task: any, preset: string): boolean {
  const t = task?.target
  return !!t && t.kind === 'new' && t.create?.agentPreset === preset
}

/** The host calls this with the plugin's scope. All registration goes through ctx.effect. */
export function apply(ctx: ContextLike, raw: RawConfig): void {
  const config = resolveConfig(raw)
  if (!config.enabled) return
  const statePath = stateFile()
  const logPath = logFile()
  mkdirSync(dirname(logPath), { recursive: true })
  const emit: Emit = (rec: EventRecord) => {
    try {
      appendFileSync(logPath, JSON.stringify(rec) + '\n')
    } catch {
      /* logging must never break delivery */
    }
  }
  const now = () => Date.now()
  let state: PushState
  try {
    state = loadState(statePath)
  } catch (e) {
    // Counters are unknown: refuse to push rather than guess a fresh budget.
    emit({ ts: now(), event: 'error', reason: String((e as Error)?.message ?? e), level: 'error' })
    return
  }
  let disposed = false
  const sleepers = new Set<() => void>()
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        sleepers.delete(wake)
        resolve()
      }, ms)
      sleepers.add(wake)
    })
  const save = () => {
    if (disposed) return
    try {
      saveState(statePath, state)
    } catch (e) {
      emit({ ts: now(), event: 'error', reason: `save: ${String((e as Error)?.message ?? e)}`, level: 'error' })
    }
  }
  const tracker = new TurnTracker(config.preset)
  const key = chatKey(config.bot, config.ownerOpenId)

  const sender = (op: string, text: string) => ctx.im!.send(key, text, { operationId: op })
  const send = (op: string, text: string, session?: string, turn?: number): Promise<void> =>
    deliver({
      send: sender,
      state,
      now,
      emit,
      sleep,
      disposed: () => disposed,
      session,
      turn,
      onCircuitOpen: () => pauseAll('circuit'),
    }, op, text).then(save)

  const releaseHeld = (): void => {
    if (!canRelease(state, config, now())) return
    const held = state.held.splice(0, state.held.length)
    void send(digestOp(state, now(), config.timeZone), digestText(held, config.maxChars))
  }

  /** Pause every active schedule that feeds this preset. edit() resolves with a code on miss; log it honestly. */
  const pauseAll = (why: string, onlyId?: string): void => {
    const schedule = ctx.get('schedule')
    if (!schedule?.edit || !schedule?.list) {
      emit({ ts: now(), event: 'pause', reason: 'no-schedule-service', level: 'error' })
      return
    }
    void schedule
      .list({ active: true, limit: 500 })
      .then(async (page: any) => {
        for (const task of page.items ?? []) {
          if (!targetsPreset(task, config.preset)) continue
          if (onlyId !== undefined && task.id !== onlyId) continue
          const r: any = await schedule.edit({ id: task.id, action: 'update', patch: { active: false } })
            const ok = r?.id === task.id && r.code === undefined
            emit({
              ts: now(),
              event: 'pause',
              reason: ok ? `paused:${why}` : `edit-miss:${r?.code ?? 'unknown'}`,
              op: String(task.id),
              level: ok ? 'warn' : 'error',
            })
          }
        })
      .catch((e: any) => emit({ ts: now(), event: 'pause', reason: `edit-failed:${String(e?.message ?? e)}`, level: 'error' }))
  }

  const handle = (outcome: TurnOutcome): void => {
    rollover(state, now(), config.timeZone)
    state.day.turns += 1
    state.day.inputTokens += outcome.inputTokens
    emit({
      ts: now(),
      event: 'turn',
      session: outcome.sessionId,
      turn: outcome.turn,
      chars: outcome.text.length,
      outcome: `${outcome.completed ? 'completed' : 'incomplete'}:${outcome.inputTokens}t`,
    })
    if (overBudget(state, config)) {
      emit({ ts: now(), event: 'budget', reason: 'over', session: outcome.sessionId, level: 'warn' })
      pauseAll('budget')
    }
    if (!outcome.completed) {
      save()
      return
    }
    releaseHeld()
    const decision = decide({
      config,
      state,
      now: now(),
      outcome,
      hasChat: state.bound === true && ctx.im!.chat(key) !== undefined,
      bound: state.bound === true,
    })
    if (decision.kind === 'send') {
      void send(decision.op, decision.text, outcome.sessionId, outcome.turn)
    } else if (decision.kind === 'hold') {
      if (state.held.length < HELD_MAX) state.held.push({ text: outcome.text.slice(0, config.maxChars), ts: now(), reason: decision.reason })
      emit({ ts: now(), event: decision.reason, session: outcome.sessionId, turn: outcome.turn, reason: 'held' })
    } else {
      emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: outcome.turn, reason: decision.reason })
    }
    save()
  }

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', (session: any, event: any) => {
      try {
        if (event?.type === 'agent/disposed') return tracker.forget(session?.id)
        const outcome = tracker.observe(session, event)
        if (outcome) handle(outcome)
      } catch (e) {
        emit({ ts: now(), event: 'error', reason: String((e as Error)?.stack ?? e), level: 'error' })
      }
    })
    const offStored = ctx.on('im/stored', (message: any) => {
      try {
        if (message?.chat !== key || message?.sender?.self || message?.sender?.id !== config.ownerOpenId) return
        state.bound = true
        if (state.circuitOpenAt === undefined) {
          save()
          return
        }
        state.circuitOpenAt = undefined
        state.probeSeq += 1
        emit({ ts: now(), event: 'circuit', outcome: 'closed-by-inbound', op: `push:probe:${state.probeSeq}` })
        save()
      } catch (e) {
        emit({ ts: now(), event: 'error', reason: String((e as Error)?.stack ?? e), level: 'error' })
      }
    })
    return () => {
      disposed = true
      offEvent()
      offStored()
      for (const wake of sleepers) wake()
      saveState(statePath, state)
    }
  })
  emit({ ts: now(), event: 'loaded', reason: `preset=${config.preset} bound=${state.bound === true}` })
}
