// follow_create / follow_list / follow_cancel: the model's handle on follow jobs.
// Tool definitions are hand-built (name, description, raw JSON Schema, output, execute): this plugin has no runtime
// dependency on @deepseek-ai/dsh-tools, which is not resolvable from a profile's node_modules.
import { statSync } from 'node:fs'
import { ARGS_MAX, ARG_LEN_MAX, CHECK_INTERVAL_MS, EVERY_MAX, EVERY_MIN, allocateJob, assertInsideChecks, backoffMs, checkJob, DEFAULT_NOTIFY, describeJob, dueJobs, exhausted, expired, holderPrompt, nextCheckAt, resolveCheckPath, wakePrompt, type Check, type Job, type JobEnd, type JobsFile } from './jobs.ts'
import { dateKey } from './quiet.ts'
import { describeFile } from './script.ts'
import type { EventRecord } from './types.ts'

export interface ScheduleLike {
  create(request: any, actorSessionId?: string, signal?: AbortSignal): Promise<any>
}

export interface FollowDeps {
  jobs: JobsFile
  preset: string
  checksDir: string
  now(): number
  schedule: ScheduleLike | undefined
  /** The owner IM message behind the calling turn, or why the caller is not the owner's IM dispatch session. */
  caller(exec: ToolRunLike): Promise<CallerVerdict> | CallerVerdict
  save(): void
  emit(rec: EventRecord): void
  /** Called after a job got its session: lets the check timer aim at the new nextCheckAt. */
  jobAdded?(): void
  /** Whether the check timer is running (false when the checks directory could not be created or the plugin is disposed). */
  timerRunning?(): boolean
  /** IANA zone for follow_list times; the host default when omitted. */
  timeZone?: string
}

export interface ToolRunLike {
  agent?: { session: { id: string; header?: { cwd?: string }; readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly any[]> } }
  signal?: AbortSignal
}

export interface ToolDefinitionLike {
  name: string
  host: 'independent'
  description: string
  parameters: Record<string, unknown>
  output: { schema: Record<string, unknown>; render(args: unknown, value: unknown): unknown[] }
  execute(args: any, exec: ToolRunLike): Promise<unknown>
}

export type CallerVerdict = { ok: true; origin: Job['origin'] } | { ok: false; reason: string }

/** Active jobs one owner may have at once. */
export const ACTIVE_MAX = 20
const HEADER_RE = /^<im-chat key="([^"]*)" source="[^"]*" type="([^"]*)" \/>\s*(?:<im-message\b[^>]*>\s*)?/

// The host hands an IM turn to the session as a text part list; older builds passed one string.
const contentText = (content: unknown): string | undefined => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts = content.map((p) => (p && typeof p === 'object' && (p as any).type === 'text' && typeof (p as any).text === 'string' ? (p as any).text : ''))
  return parts.every((p) => typeof p === 'string') ? parts.join('') : undefined
}
const unescapeAttr = (v: string) => v.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
/** The chat a dispatched IM message names in its first line, and the body below it. */
export function imChatHeader(content: unknown): { key: string; type: string; body: string } | undefined {
  const text = contentText(content)
  if (text === undefined) return undefined
  const m = HEADER_RE.exec(text)
  if (!m) return undefined
  const body = text.slice(m[0].length).replace(/<\/im-message>\s*$/, '').trim()
  return { key: unescapeAttr(m[1]!), type: unescapeAttr(m[2]!), body }
}

// The host calls render(args, value); rendering the first parameter echoes the arguments back to the model.
const text = (_args: unknown, value: unknown): unknown[] => [{ type: 'text', text: JSON.stringify(value) }]
const str = (description: string) => ({ type: 'string', description })

const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'How to check. script: run a file inside the checks directory and compare its output with the last run; model: ask the question every time.',
  properties: {
    kind: { type: 'string', enum: ['script', 'model'], description: 'script or model' },
    path: { type: 'string', description: 'Script path, relative to the checks directory or absolute inside it' },
    args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the script (no shell)' },
    question: { type: 'string', description: 'The question asked each time (kind model)' },
  },
  required: ['kind'],
} as const

const END_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'When the job ends. result: after the first report; count: after max reports; until: at an ISO time.',
  properties: {
    kind: { type: 'string', enum: ['result', 'count', 'until'], description: 'result, count or until' },
    max: { type: 'integer', description: 'Number of reports before the job closes (kind count)' },
    at: { type: 'string', description: 'ISO time after which the job closes (kind until)' },
  },
  required: ['kind'],
} as const

const OK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' }, n: { type: 'integer' }, text: { type: 'string' } },
  required: ['ok', 'text'],
} as const

/** Argument errors are reported to the model, never thrown. */
class ArgError extends Error {}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)

function parseCheck(raw: unknown, dir: string): Check {
  if (!raw || typeof raw !== 'object') throw new ArgError('check is required')
  const c = raw as Record<string, unknown>
  if (c.kind === 'model') {
    if (typeof c.question !== 'string' || c.question.trim() === '') throw new ArgError('check.question is required for kind model')
    return { kind: 'model', question: c.question.trim() }
  }
  if (c.kind === 'script') {
    if (typeof c.path !== 'string' || c.path.trim() === '') throw new ArgError('check.path is required for kind script')
    if (c.args !== undefined && !(Array.isArray(c.args) && c.args.every((a) => typeof a === 'string'))) throw new ArgError('check.args must be an array of strings')
    const args = (c.args ?? []) as string[]
    if (args.length > ARGS_MAX) throw new ArgError(`check.args takes at most ${ARGS_MAX} arguments`)
    if (args.some((a) => a.length > ARG_LEN_MAX)) throw new ArgError(`each check.args entry is at most ${ARG_LEN_MAX} characters`)
    let path: string
    // Must exist now, be a regular executable file, and stay inside the checks directory once symlinks are followed.
    try {
      path = resolveCheckPath(c.path.trim(), dir)
      assertInsideChecks(path, dir)
      const st = statSync(path)
      if (!st.isFile() || (st.mode & 0o111) === 0) throw new Error('not an executable regular file')
      Object.assign(c, describeFile(path))
    } catch (e) {
      throw new ArgError(`check.path must be an existing executable file inside the checks directory (${String((e as Error)?.message ?? e).slice(0, 120)})`)
    }
    return { kind: 'script', path: c.path.trim(), sha256: c.sha256 as string, interpreter: c.interpreter as string, ...(c.args === undefined ? {} : { args }) }
  }
  throw new ArgError('check.kind must be script or model')
}

function parseEnd(raw: unknown, now: number): JobEnd {
  if (raw === undefined) return { kind: 'result' }
  if (!raw || typeof raw !== 'object') throw new ArgError('end must be an object')
  const e = raw as Record<string, unknown>
  if (e.kind === 'count') {
    if (!isInt(e.max) || e.max < 1) throw new ArgError('end.max must be a positive integer')
    return { kind: 'count', max: e.max, done: 0 }
  }
  if (e.kind === 'until') {
    const at = typeof e.at === 'string' ? Date.parse(e.at) : NaN
    if (!Number.isFinite(at)) throw new ArgError('end.at must be an ISO time')
    if (at <= now) throw new ArgError('end.at must be in the future')
    return { kind: 'until', at }
  }
  if (e.kind === 'result') return { kind: 'result' }
  throw new ArgError('end.kind must be result, count or until')
}

const fail = (message: string) => ({ ok: false, text: message })

/** Title of the creating schedule, within the host's 120-character cap. */
export const jobTitle = (n: number, watch: string): string => `跟进 #${n}：${watch}`.slice(0, 120)

/** Register the three tools; the caller has checked that ctx.tools exists. */
export function registerFollowTools(ctx: { tools: { register(tool: ToolDefinitionLike): unknown } }, deps: FollowDeps): void {
  const find = (n: unknown): Job | undefined => (isInt(n) ? deps.jobs.jobs.find((j) => j.n === n) : undefined)

  ctx.tools.register({
    name: 'follow_create',
    host: 'independent',
    description:
      'Create a follow job when the user asks to watch something and be told when there is a result (「盯着 X，有结果告诉我」). '
      + 'Use this tool for 「盯着」, not schedule_create: schedule_create would spin a fresh session every time with no check, no gate and no record. '
      + `Script checks live in ${deps.checksDir} (put the file there first; only trusted sessions may write there). `
      + 'Prefer kind script: a model check spends a model call on every check. '
      + `Suggested everyMinutes: script 15, model 60 (minimum script ${EVERY_MIN.script}, model ${EVERY_MIN.model}). `
      + 'The plugin runs a cheap check on a timer and only wakes a model session when the check changes; '
      + 'the result is pushed to the user with the job number, and the user closes it by answering 「做了 n」.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        watch: str('What is being watched, in the user\'s words'),
        check: CHECK_SCHEMA,
        everyMinutes: { type: 'integer', description: `Minutes between checks: script checks ${EVERY_MIN.script} to ${EVERY_MAX}, model checks ${EVERY_MIN.model} to ${EVERY_MAX} (every model check spends a model call)` },
        end: END_SCHEMA,
      },
      required: ['watch', 'check', 'everyMinutes'],
    },
    output: { schema: OK_SCHEMA, render: text },
    async execute(args: any, exec: ToolRunLike) {
      try {
        if (typeof args?.watch !== 'string' || args.watch.trim() === '') throw new ArgError('watch is required')
        const now = deps.now()
        const check = parseCheck(args.check, deps.checksDir)
        const end = parseEnd(args.end, now)
        const min = EVERY_MIN[check.kind]
        if (!isInt(args.everyMinutes) || args.everyMinutes < min || args.everyMinutes > EVERY_MAX) throw new ArgError(`everyMinutes must be an integer from ${min} to ${EVERY_MAX} for a ${check.kind} check`)
        if (deps.jobs.jobs.filter((j) => j.status === 'active').length >= ACTIVE_MAX) throw new ArgError(`${ACTIVE_MAX} follow jobs are already active; close some with 「做了 n」 or follow_cancel first`)
        if (!deps.schedule) throw new ArgError('the host has no schedule service; follow jobs need dsh-schedule')
        const caller = await deps.caller(exec)
        if (!caller.ok) {
          deps.emit({ ts: deps.now(), event: 'follow-create', outcome: 'failed', reason: caller.reason, level: 'warn' })
          throw new ArgError(caller.reason)
        }
        const origin = caller.origin
        const job = allocateJob(deps.jobs, {
          status: 'active', origin, watch: args.watch.trim(), goal: args.watch.trim(), check, everyMinutes: args.everyMinutes, end,
          notify: structuredClone(DEFAULT_NOTIFY), firstReport: { status: 'delivered', attempts: 0 }, pushes: { date: dateKey(now, deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone), count: 0 },
          nextCheckAt: now + args.everyMinutes * 60_000,
        })
        deps.save()
        const cwd = exec.agent?.session?.header?.cwd
        let entry: any
        try {
          // The reserve task fires at once: a new_once target only becomes a Session at its first delivery, and
          // later wake-ups need an existing Session to target.
          entry = await deps.schedule.create({
            title: jobTitle(job.n, job.watch),
            prompt: holderPrompt(job),
            timing: { kind: 'at', at: new Date(now + 1_000).toISOString() },
            target: { kind: 'new_once', create: { agentPreset: deps.preset, ...(cwd ? { cwd } : {}) } },
          }, exec.agent?.session?.id, exec.signal)
        } catch (e) {
          entry = undefined
          // Nothing was shown to the user: give the number back and drop the row.
          const i = deps.jobs.jobs.indexOf(job)
          if (i >= 0) deps.jobs.jobs.splice(i, 1)
          if (deps.jobs.nextN === job.n + 1) deps.jobs.nextN = job.n
          deps.save()
          const detail = String((e as Error)?.message ?? e).slice(0, 200)
          deps.emit({ ts: deps.now(), event: 'follow-create', outcome: 'failed', reason: detail, level: 'error' })
          return fail(`schedule.create failed: ${detail}`)
        }
        const sessionId = entry?.target?.sessionId
        if (typeof sessionId !== 'string' || typeof entry?.id !== 'string') {
          return fail(`schedule.create returned no session: ${JSON.stringify(entry).slice(0, 200)}`)
        }
        job.sessionId = sessionId
        job.scheduleId = entry.id
        deps.save()
        deps.jobAdded?.()
        deps.emit({ ts: deps.now(), event: 'follow-create', outcome: 'ok', job: job.n, op: entry.id, session: sessionId, reason: `every ${args.everyMinutes}m` })
        return { ok: true, n: job.n, text: `跟进任务 #${job.n} 已建：${job.watch}。每 ${args.everyMinutes} 分钟检查一次；有结果会推给你，做完回复「做了 ${job.n}」。不要替用户复述这句话以外的事。` }
      } catch (e) {
        if (e instanceof ArgError) return fail(e.message)
        throw e
      }
    },
  })

  ctx.tools.register({
    name: 'follow_list',
    host: 'independent',
    description: 'List the follow jobs of this user in Chinese with local times: number, status, what is watched, how each ends, next check, consecutive failures, and whether the check timer is running.',
    parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    output: { schema: OK_SCHEMA, render: text },
    async execute() {
      const live = deps.jobs.jobs.filter((j) => j.status !== 'closed')
      const closed = deps.jobs.jobs.length - live.length
      const body = live.length === 0 ? '没有未关闭的跟进任务' : live.map((j) => describeJob(j, deps)).join('\n')
      const head = `检查计时器：${deps.timerRunning?.() === false ? '未运行' : '在跑'}`
      return { ok: true, text: [head, body, closed === 0 ? undefined : `（已关闭 ${closed} 个）`].filter(Boolean).join('\n') }
    },
  })

  ctx.tools.register({
    name: 'follow_cancel',
    host: 'independent',
    description: 'Close a follow job by its number; no further checks or pushes are made for it.',
    parameters: { type: 'object', additionalProperties: false, properties: { n: { type: 'integer', description: 'Job number' } }, required: ['n'] },
    output: { schema: OK_SCHEMA, render: text },
    async execute(args: any) {
      const job = find(args?.n)
      if (!job) return fail(`没有编号为 ${String(args?.n)} 的跟进任务`)
      if (job.status === 'closed') return { ok: true, n: job.n, text: `#${job.n} 已经关闭` }
      job.status = 'closed'
      deps.save()
      deps.emit({ ts: deps.now(), event: 'follow-cancel', job: job.n, reason: 'by-model' })
      return { ok: true, n: job.n, text: `跟进任务 #${job.n} 已关闭` }
    },
  })
}
export interface TimerDeps {
  jobs: JobsFile
  checksDir: string
  now(): number
  schedule: ScheduleLike | undefined
  /** Numbers of jobs whose wake-up is out and not yet answered by a turn. */
  wakePending: Set<number>
  save(): void
  emit(rec: EventRecord): void
  /** Tells the owner that a job ended by itself (count used up or until passed); the job is already closed. */
  notify?(job: Job, reason: string): void
  /** Why checks must not run now (budget spent, circuit open), or undefined to run them. */
  /** Why no check may run now; 'limit' means today's pushes are spent, so a turn could not reach the owner anyway. */
  blocked?(): 'budget' | 'circuit' | 'limit' | undefined
  /** True once the plugin was disposed: nothing may be scheduled any more. */
  disposed?(): boolean
}

/** Close a job that ended by itself and tell the owner. */
const closeEnded = (deps: TimerDeps, job: Job, reason: string): void => {
  job.status = 'closed'
  job.nextCheckAt = undefined
  deps.save()
  deps.emit({ ts: deps.now(), event: 'follow-close', job: job.n, reason })
  deps.notify?.(job, reason)
}

/** A wake-up could not be scheduled: keep the old baseline so the change is seen again, and back off. */
const wakeFailed = (deps: TimerDeps, job: Job, at: number, prevBaseline: string | undefined, detail: string): void => {
  job.failures = (job.failures ?? 0) + 1
  job.nextCheckAt = at + backoffMs(job)
  job.baseline = prevBaseline
  deps.save()
  deps.emit({ ts: deps.now(), event: 'follow-wake', job: job.n, outcome: 'failed', reason: redactShort(detail), failures: job.failures, next: job.nextCheckAt, level: 'error' })
}

/**
 * Run every check that is due, one job at a time. An unchanged script only moves nextCheckAt; a change wakes the
 * job's session through a one-shot schedule due now.
 * @returns How many jobs were checked.
 */
export async function runDueChecks(deps: TimerDeps): Promise<number> {
  // A reported job still ends when its until passes, even with nothing new to look at.
  for (const job of expired(deps.jobs, deps.now())) closeEnded(deps, job, 'until')
  const due = dueJobs(deps.jobs, deps.now())
  for (const job of due) {
    const at = deps.now()
    const interval = job.everyMinutes * 60_000
    let outcome
    try {
      outcome = await checkJob(job, deps.checksDir, at)
    } catch (e) {
      outcome = { changed: true, reason: 'script-failed' as const, error: String((e as Error)?.message ?? e).slice(0, 200) }
    }
    if (outcome.reason !== 'script-failed') job.failures = 0
    // The first run only records the baseline: there is nothing earlier to compare, so nobody is told.
    if (!outcome.changed || outcome.reason === 'baseline') {
      if (outcome.digest !== undefined) job.baseline = outcome.digest
      if (exhausted(job, at)) {
        closeEnded(deps, job, `exhausted:${outcome.reason}`)
        continue
      }
      job.nextCheckAt = at + interval
      deps.save()
      continue
    }
    const prevBaseline = job.baseline
    if (outcome.digest !== undefined) job.baseline = outcome.digest
    // Spent (max reports reached, or past until): close it without paying for a model turn.
    if (exhausted(job, at)) {
      closeEnded(deps, job, `exhausted:${outcome.reason}`)
      continue
    }
    // A run of script failures wakes the model once; every further failure only doubles the wait.
    if (outcome.reason === 'script-failed' && (job.failures ?? 0) >= 1) {
      job.failures = (job.failures ?? 0) + 1
      job.nextCheckAt = at + backoffMs(job)
      deps.save()
      deps.emit({ ts: deps.now(), event: 'follow-check', job: job.n, outcome: 'failed', reason: redactShort(outcome.error ?? 'script failed'), failures: job.failures, next: job.nextCheckAt, level: 'warn' })
      continue
    }
    const sessionId = job.sessionId
    if (!deps.schedule || sessionId === undefined) {
      wakeFailed(deps, job, at, prevBaseline, 'no-session-or-schedule')
      continue
    }
    if (deps.wakePending.has(job.n)) {
      // The previous wake-up has not run yet: a second one would stack turns on the same session.
      job.nextCheckAt = at + interval
      deps.save()
      deps.emit({ ts: deps.now(), event: 'follow-wake', job: job.n, session: sessionId, outcome: 'held', reason: 'wake-pending' })
      continue
    }
    if (deps.disposed?.()) {
      wakeFailed(deps, job, at, prevBaseline, 'disposed')
      continue
    }
    let entry: any
    let thrown: unknown
    try {
      entry = await deps.schedule.create({
        title: jobTitle(job.n, job.watch),
        prompt: wakePrompt(job, outcome),
        timing: { kind: 'at', at: new Date(deps.now() + 1_000).toISOString() },
        target: { kind: 'session', sessionId },
      })
    } catch (e) {
      thrown = e
    }
    if (thrown !== undefined || !entry || entry.code !== undefined || typeof entry.id !== 'string') {
      const detail = thrown !== undefined ? String((thrown as Error)?.message ?? thrown) : `${entry?.code ?? 'no id'}`
      wakeFailed(deps, job, at, prevBaseline, detail)
      continue
    }
    if (outcome.reason === 'script-failed') job.failures = 1
    if (job.end.kind === 'count') job.end.done += 1
    job.nextCheckAt = at + interval
    deps.wakePending.add(job.n)
    deps.save()
    deps.emit({ ts: deps.now(), event: 'follow-wake', job: job.n, session: sessionId, op: entry.id, reason: outcome.reason, outcome: `${job.end.kind === 'count' ? `${job.end.done}/${job.end.max}` : job.end.kind}` })
  }
  return due.length
}

const redactShort = (s: string): string => s.replace(/[A-Za-z0-9_-]{24,}/g, '<id>').slice(0, 160)

/** While blocked, how often the tick re-checks whether it still is (a blocked tick leaves nextCheckAt in the past, so the early timer must not re-arm at 0ms). */
const BLOCKED_POLL_MS = 1_000
/** Every minute, plus one wake at the earliest next check (also after a reload, when that time is already past). */
export type CheckTimer = (() => void) & { poke(): void; running(): boolean }

export function startCheckTimer(deps: TimerDeps): CheckTimer {
  let running = false
  let stopped = false
  let lastBlocked: string | undefined
  const tick = async (): Promise<void> => {
    if (running) return
    const why = deps.blocked?.()
    if (why) {
      // No check runs while the budget is spent or the circuit is open; one line per change of state.
      if (why !== lastBlocked) deps.emit({ ts: deps.now(), event: 'follow-check', reason: `skipped:${why}`, level: 'warn' })
      lastBlocked = why
      return
    }
    lastBlocked = undefined
    running = true
    try {
      await runDueChecks(deps)
    } catch (e) {
      deps.emit({ ts: deps.now(), event: 'error', reason: `check-tick: ${redactShort(String((e as Error)?.message ?? e))}`, level: 'error' })
    } finally {
      running = false
    }
  }
  const interval = setInterval(() => void tick().finally(armEarly), CHECK_INTERVAL_MS)
  interval.unref?.()
  let early: ReturnType<typeof setTimeout> | undefined
/** A poke runs the tick now, blocked or not; the plain re-arm below only polls while blocked. */
let forced = false
  const armEarly = (): void => {
    if (early !== undefined) clearTimeout(early)
    early = undefined
    const next = nextCheckAt(deps.jobs)
    if (next === undefined || stopped) return
    const delay = forced ? 0 : lastBlocked === undefined ? Math.max(0, Math.min(next - deps.now() + 200, 2_147_000_000)) : BLOCKED_POLL_MS
    forced = false
    early = setTimeout(
      () => {
        early = undefined
        void tick().finally(armEarly)
      },
      // While blocked the tick leaves nextCheckAt where it is: poll at BLOCKED_POLL_MS, never re-arm at 0ms in a spin.
      delay,
    )
    early.unref?.()
  }
  armEarly()
  void tick()
  const stop = (): void => {
    stopped = true
    clearInterval(interval)
    if (early !== undefined) clearTimeout(early)
  }
  /** Call after a job was added: the early timer is otherwise only re-armed after a tick. */
  const timer = stop as CheckTimer
  timer.poke = () => {
    forced = true
    armEarly()
  }
  timer.running = () => !stopped
  return timer
}
