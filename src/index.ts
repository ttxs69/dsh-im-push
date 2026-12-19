import { chmodSync, closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveConfig, type RawConfig } from './config.ts'
import { deliver, redact, type Emit } from './deliver.ts'
import { canRelease, decide, digestOp, digestText, overBudget } from './gate.ts'
import { HELD_MAX, heldByOther, hostStartedAt, loadState, rollover, saveState } from './state.ts'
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

export type PauseReason = 'budget' | 'circuit'

/** Does this schedule task feed the managed preset? new/new_once declare it; session targets are matched by id. */
export function targetsPreset(task: any, preset: string, sessions: readonly string[]): boolean {
  const t = task?.target
  if (!t) return false
  if (t.kind === 'new' || t.kind === 'new_once') return t.create?.agentPreset === preset
  return t.kind === 'session' && sessions.includes(String(t.sessionId))
}

const SESSIONS_MAX = 50

/** Every active task, following the host's page cursor (single page cap is 500). */
async function listAll(schedule: any): Promise<any[]> {
  const out: any[] = []
  for (let offset = 0; ; offset += 500) {
    const page = await schedule.list({ active: true, limit: 500, offset })
    out.push(...(page.items ?? []))
    if (out.length >= Number(page.total ?? 0) || (page.items ?? []).length === 0) break
  }
  return out
}

/** The host calls this with the plugin's scope. All registration goes through ctx.effect. */
export function apply(ctx: ContextLike, raw: RawConfig): void {
  const config = resolveConfig(raw)
  if (!config.enabled) return
  const statePath = stateFile()
  const logPath = logFile()
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  chmodSync(dirname(logPath), 0o700)
  const emit: Emit = (rec: EventRecord) => {
    try {
      const fd = openSync(logPath, 'a', 0o600)
      try {
        writeSync(fd, JSON.stringify(rec) + '\n')
      } finally {
        closeSync(fd)
      }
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
  if (heldByOther(state)) {
    emit({ ts: now(), event: 'error', reason: `another im-push instance (pid ${state.holder!.pid}) holds the state file`, level: 'error' })
    return
  }
  state.holder = { pid: process.pid, startedAt: hostStartedAt() }
  let disposed = false
  const sleepers = new Set<() => void>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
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
      timer.unref?.()
      timers.add(timer)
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

  const send = (op: string, text: string, session?: string, turn?: number): Promise<void> =>
    deliver(
      {
        send: (id, body) => ctx.im!.send(key, body, { operationId: id }),
        state,
        now,
        emit,
        sleep,
        disposed: () => disposed,
        canRetry: () => state.day.count < config.dailyLimit && state.circuitOpenAt === undefined,
        session,
        turn,
        onCircuitOpen: () => pauseAll('circuit'),
      },
      op,
      text,
    ).then(save)

  const releaseHeld = (): void => {
    if (!canRelease(state, config, now())) return
    const held = state.held.splice(0, state.held.length)
    void send(digestOp(state, now(), config.timeZone), digestText(held, config.maxChars))
  }

  const editTasks = async (ids: readonly string[], patch: { active: boolean }, why: string): Promise<void> => {
    const schedule = ctx.get('schedule')
    if (!schedule?.edit) {
      emit({ ts: now(), event: 'pause', reason: 'no-schedule-service', level: 'error' })
      return
    }
    for (const id of ids) {
      const r: any = await schedule.edit({ id, action: 'update', patch })
      const ok = r?.id === id && r.code === undefined
      emit({ ts: now(), event: patch.active ? 'resume' : 'pause', reason: ok ? `${why}` : `edit-miss:${r?.code ?? 'unknown'}`, op: id, level: ok ? 'warn' : 'error' })
    }
  }

  /** Pause every active schedule that feeds this preset, once per reason per day. Ids are kept so resume can undo exactly these. */
  const pauseAll = (why: PauseReason): void => {
    // One scan per reason per day: an over-budget turn still arrives every time the schedule fires.
    if (state.paused[why].length > 0 || state.scanned[why] === state.day.date) return
    const schedule = ctx.get('schedule')
    if (!schedule?.edit || !schedule?.list) {
      emit({ ts: now(), event: 'pause', reason: 'no-schedule-service', level: 'error' })
      return
    }
    void listAll(schedule)
      .then(async (tasks: any[]) => {
        state.scanned[why] = state.day.date
        const ids = tasks.filter((task: any) => targetsPreset(task, config.preset, state.sessions)).map((task: any) => String(task.id))
        await editTasks(ids, { active: false }, `paused:${why}`)
        state.paused[why] = ids
        save()
      })
      .catch((e: any) => emit({ ts: now(), event: 'pause', reason: `edit-failed:${String(e?.message ?? e)}`, level: 'error' }))
  }

  const resumeAll = (why: PauseReason): void => {
    const ids = state.paused[why]
    if (ids.length === 0) return
    state.paused[why] = []
    state.scanned[why] = ''
    void editTasks(ids, { active: true }, `resumed:${why}`).then(save)
  }

  /** New calendar day: counters reset, budget-paused tasks go back on, held content goes out. */
  const onRollover = (): void => {
    if (!rollover(state, now(), config.timeZone)) return
    emit({ ts: now(), event: 'rollover', reason: state.day.date })
    resumeAll('budget')
    releaseHeld()
    save()
  }

  let hinted = false
  const handle = (outcome: TurnOutcome): void => {
    onRollover()
    if (!state.sessions.includes(outcome.sessionId)) {
      state.sessions.push(outcome.sessionId)
      if (state.sessions.length > SESSIONS_MAX) state.sessions.splice(0, state.sessions.length - SESSIONS_MAX)
    }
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
    const paid = overBudget(state, config)
    if (paid) {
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
      hasChat: ctx.im!.chat(key) !== undefined,
      bound: state.boundTo === key,
      paid,
    })
    if (decision.kind === 'send') {
      void send(decision.op, decision.text, outcome.sessionId, outcome.turn)
    } else if (decision.kind === 'hold') {
      if (state.held.length < HELD_MAX) state.held.push({ text: outcome.text.slice(0, config.maxChars), ts: now(), reason: decision.reason })
      emit({ ts: now(), event: decision.reason, session: outcome.sessionId, turn: outcome.turn, reason: 'held' })
    } else {
      emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: outcome.turn, reason: decision.reason })
      if (decision.reason === 'unbound' && state.boundTo === undefined && !hinted) {
        hinted = true
        emit({ ts: now(), event: 'hint', reason: `owner has not written to ${config.bot} since install; check ownerOpenId, then send the bot one message from that QQ account` })
      }
    }
    save()
  }

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', (session: any, event: any) => {
      try {
        const outcome = tracker.observe(session, event)
        if (outcome) handle(outcome)
        // A reload between turn/start and turn/end leaves this instance without the entry: say so instead of losing the turn silently.
        else if (event?.type === 'turn/end' && tracker.manages(session) && !tracker.isTracked(session.id)) {
          emit({ ts: now(), event: 'skip', session: session.id, turn: Number(event.data?.turn), reason: 'untracked-turn' })
        }
      } catch (e) {
        emit({ ts: now(), event: 'error', reason: redact(String((e as Error)?.message ?? e)), level: 'error' })
      }
    })
    const offDisposed = ctx.on('session/disposed', (session: any) => tracker.forget(session?.id))
    const offStored = ctx.on('im/stored', (message: any) => {
      try {
        if (message?.chat?.key !== key || message?.sender?.self || message?.sender?.id !== config.ownerOpenId) return
        state.boundTo = key
        onRollover()
        if (state.circuitOpenAt === undefined) {
          save()
          return
        }
        state.circuitOpenAt = undefined
        state.probeSeq += 1
        emit({ ts: now(), event: 'circuit', outcome: 'closed-by-inbound', op: `push:probe:${state.probeSeq}` })
        resumeAll('circuit')
        save()
      } catch (e) {
        emit({ ts: now(), event: 'error', reason: redact(String((e as Error)?.message ?? e)), level: 'error' })
      }
    })
    // No turn may come for hours; the day must still roll over at local midnight.
    const scheduleMidnight = (): void => {
      const midnight = new Date(`${state.day.date || '1970-01-01'}T00:00:00Z`)
      midnight.setUTCDate(midnight.getUTCDate() + 1)
      let wait = midnight.getTime() - now() + 1000
      if (state.day.date === '' || wait < 0 || wait > 86_400_000) wait = 60_000
      const t = setTimeout(() => {
        timers.delete(t)
        if (disposed) return
        try {
          onRollover()
        } finally {
          scheduleMidnight()
        }
      }, wait)
      t.unref?.()
      timers.add(t)
    }
    scheduleMidnight()
    return () => {
      disposed = true
      offEvent()
      offStored()
      offDisposed()
      for (const wake of sleepers) wake()
      for (const t of timers) clearTimeout(t)
      try {
        saveState(statePath, state)
      } catch {
        /* last write; nothing left to log to */
      }
    }
  })
  save()
  emit({ ts: now(), event: 'loaded', reason: `preset=${config.preset} bound=${state.boundTo === key}` })
}
