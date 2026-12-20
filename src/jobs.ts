import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { saveState } from './state.ts'

export type Check = { kind: 'script'; path: string; args?: string[] } | { kind: 'model'; question: string }

export type JobEnd = { kind: 'result' } | { kind: 'count'; max: number; done: number } | { kind: 'until'; at: number }

export interface Job {
  /** Short number shown to the user; counts up from 1 and is never reused. */
  n: number
  status: 'active' | 'reported' | 'closed'
  origin: { chat: string; messageKey: string; at: number; text: string }
  watch: string
  check: Check
  /** Minutes between checks. */
  everyMinutes: number
  end: JobEnd
  /** sha-256 prefix of the script's last output; absent until the first run. */
  baseline?: string
  nextCheckAt?: number
  /** Session reserved by the creating schedule; every wake-up is delivered here. */
  sessionId?: string
  /** Id of the schedule that created the session. */
  scheduleId?: string
  /** Consecutive failed checks or failed wake-ups; each one doubles the wait before the next check, up to MAX_BACKOFF_MS. */
  failures?: number
  result?: { at: number; text: string; pushKey?: string }
  feedback?: { kind: 'done' | 'useless'; at: number; messageKey: string }
}

export interface JobsFile {
  version: 1
  nextN: number
  jobs: Job[]
}

export const CHECK_TIMEOUT_MS = 30_000
export const CHECK_INTERVAL_MS = 60_000
/** Longest wait a run of failures can impose before the next check. */
export const MAX_BACKOFF_MS = 6 * 60 * 60_000
/** Characters of script output handed to the wake prompt. */
const OUTPUT_MAX = 1_500

export const BASELINE_CHARS = 16

/** The checks directory under a DSH_HOME. */
export const checksDirOf = (home: string): string => join(home, 'im-push', 'checks')

/** Create the checks dir (0700) when missing so the user sees where scripts go; returns its real path. */
export function ensureChecksDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return realpathSync(dir)
}

const empty = (): JobsFile => ({ version: 1, nextN: 1, jobs: [] })

export class JobsFileError extends Error {}

export const EVERY_MAX = 24 * 60
/** Lower bound of everyMinutes per check kind (a model check spends a model call every time). */
export const EVERY_MIN: Record<Check['kind'], number> = { script: 5, model: 30 }
export const ARGS_MAX = 16
export const ARG_LEN_MAX = 200

/**
 * Why a stored job row is not usable, or undefined. The same field rules follow_create applies, minus what needs the
 * filesystem (the script's existence and exec bit are checked again on every run).
 */
export function validateJob(raw: unknown, checksDir?: string): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object'
  const j = raw as Record<string, unknown>
  if (!Number.isInteger(j.n) || (j.n as number) < 1) return 'bad n'
  if (j.status !== 'active' && j.status !== 'reported' && j.status !== 'closed') return 'bad status'
  const o = j.origin as Record<string, unknown> | undefined
  if (!o || typeof o !== 'object' || typeof o.chat !== 'string' || typeof o.messageKey !== 'string' || typeof o.text !== 'string' || typeof o.at !== 'number') return 'bad origin'
  if (typeof j.watch !== 'string' || j.watch.trim() === '') return 'bad watch'
  const c = j.check as Record<string, unknown> | undefined
  if (!c || typeof c !== 'object') return 'bad check'
  if (c.kind === 'model') {
    if (typeof c.question !== 'string' || c.question.trim() === '') return 'bad question'
  } else if (c.kind === 'script') {
    if (typeof c.path !== 'string' || c.path.trim() === '') return 'bad path'
    if (checksDir) {
      try {
        resolveCheckPath(c.path, checksDir)
      } catch {
        return 'path outside the checks directory'
      }
    }
    const args = c.args ?? []
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) return 'bad args'
    if (args.length > ARGS_MAX || args.some((a) => (a as string).length > ARG_LEN_MAX)) return 'args out of bounds'
  } else return 'bad check kind'
  if (typeof j.everyMinutes !== 'number' || !Number.isInteger(j.everyMinutes) || j.everyMinutes < EVERY_MIN[c.kind as Check['kind']] || j.everyMinutes > EVERY_MAX) return 'bad everyMinutes'
  const e = j.end as Record<string, unknown> | undefined
  if (!e) return 'bad end'
  if (e.kind === 'count') {
    if (!Number.isInteger(e.max) || (e.max as number) < 1 || !Number.isInteger(e.done) || (e.done as number) < 0 || (e.done as number) > (e.max as number)) return 'bad end count'
  } else if (e.kind === 'until') {
    if (typeof e.at !== 'number' || !Number.isFinite(e.at)) return 'bad end at'
  } else if (e.kind !== 'result') return 'bad end kind'
  if (j.failures !== undefined && (!Number.isInteger(j.failures) || (j.failures as number) < 0)) return 'bad failures'
  return undefined
}

/**
 * A missing file is an empty list; an unreadable one is an error (jobs would otherwise be silently dropped).
 * Rows that break the field rules are dropped one by one; `onDrop` hears about each.
 */
export function loadJobs(file: string, opts: { checksDir?: string; onDrop?: (job: unknown, reason: string) => void } = {}): JobsFile {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty()
    throw new JobsFileError(`im-push: jobs file "${file}" is unreadable`)
  }
  try {
    const parsed = JSON.parse(raw) as JobsFile
    if (parsed?.version !== 1 || !Number.isInteger(parsed.nextN) || !Array.isArray(parsed.jobs)) throw new Error('bad shape')
    // A job whose number is at or past nextN would collide with a future one.
    if (parsed.jobs.some((j) => !Number.isInteger(j?.n) || j.n >= parsed.nextN)) throw new Error('bad number')
    parsed.jobs = parsed.jobs.filter((j) => {
      const reason = validateJob(j, opts.checksDir)
      if (reason === undefined) return true
      opts.onDrop?.(j, reason)
      return false
    })
    return parsed
  } catch {
    throw new JobsFileError(`im-push: jobs file "${file}" is unreadable`)
  }
}

/** Atomic write, 0600, same rules as state.json. */
export function saveJobs(file: string, jobs: JobsFile): void {
  saveState(file, jobs)
}

/** The check path as the user wrote it, resolved against the checks dir; rejects anything that leaves it once followed. */
export function resolveCheckPath(path: string, dir: string): string {
  const base = resolve(dir)
  const candidate = isAbsolute(path) ? resolve(path) : resolve(base, path)
  if (relative(base, candidate).startsWith('..') || isAbsolute(relative(base, candidate))) {
    throw new Error(`im-push: check script must be inside ${dir}`)
  }
  return candidate
}

/** Realpath both ends so a symlink in the checks dir cannot point the plugin at a script outside it. */
export function assertInsideChecks(candidate: string, dir: string): string {
  const base = realpathSync(dir)
  const real = realpathSync(candidate)
  const rel = relative(base, real)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error('im-push: check script resolves outside the checks directory')
  return real
}

export interface ScriptResult {
  ok: boolean
  /** sha-256 prefix of stdout+stderr. */
  digest: string
  output: string
  error?: string
}

/** What a check script may see of the host environment: nothing but where to find executables, the home dir and the locale. */
export function scriptEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  if (process.env.PATH) env.PATH = process.env.PATH
  if (process.env.HOME) env.HOME = process.env.HOME
  env.LANG = process.env.LANG ?? 'C.UTF-8'
  return env
}

/** Run the check script without a shell and with only PATH, HOME and LANG. Any failure (exit code, missing file, timeout) is reported, never thrown. */
export function runScript(path: string, args: string[] = [], timeoutMs = CHECK_TIMEOUT_MS): Promise<ScriptResult> {
  return new Promise((resolve) => {
    execFile(path, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true, env: scriptEnv() }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ?? ''}`
      const digest = createHash('sha256').update(output).digest('hex').slice(0, BASELINE_CHARS)
      if (error) {
        const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true
        resolve({ ok: false, digest, output, error: killed ? `timeout after ${timeoutMs}ms` : String((error as Error).message).slice(0, 200) })
        return
      }
      resolve({ ok: true, digest, output })
    })
  })
}

export interface CheckOutcome {
  changed: boolean
  reason: 'baseline' | 'changed' | 'same' | 'script-failed' | 'model'
  digest?: string
  /** The script's output, truncated for the wake prompt; undefined for model checks and unchanged scripts. */
  output?: string
  error?: string
}

/** Does this run differ from what the job last saw? The first run only records a baseline. */
export async function checkJob(job: Job, dir: string, now: number): Promise<CheckOutcome> {
  const c = job.check
  if (c.kind === 'model') return { changed: true, reason: 'model' }
  let path: string
  try {
    path = assertInsideChecks(resolveCheckPath(c.path, dir), dir)
  } catch (e) {
    // A script that vanished or was moved out of the checks dir is a change the model should hear about.
    return { changed: true, reason: 'script-failed', error: String((e as Error)?.message ?? e).slice(0, 200) }
  }
  const r = await runScript(path, c.args ?? [])
  if (!r.ok) return { changed: true, reason: 'script-failed', digest: r.digest, error: r.error }
  if (job.baseline !== undefined && r.digest === job.baseline) return { changed: false, reason: 'same', digest: r.digest }
  return { changed: true, reason: job.baseline === undefined ? 'baseline' : 'changed', digest: r.digest, output: r.output.length > OUTPUT_MAX ? r.output.slice(0, OUTPUT_MAX) + '\n…（已截断）' : r.output }
}

/** The end condition is met once the job has reported (or can no longer report) this many times. */
export function exhausted(job: Job, now: number): boolean {
  const e = job.end
  if (e.kind === 'count') return e.done >= e.max
  if (e.kind === 'until') return e.at <= now
  return false
}

/** Wait before the next check after the job's current run of failures: interval × 2^(failures − 1), capped at MAX_BACKOFF_MS. */
export function backoffMs(job: Job): number {
  return Math.min(job.everyMinutes * 60_000 * 2 ** Math.max(0, Math.min((job.failures ?? 1) - 1, 30)), MAX_BACKOFF_MS)
}

/** Reported jobs whose until has passed: they close without another check. */
export const expired = (jobs: JobsFile, now: number): Job[] =>
  jobs.jobs.filter((j) => j.status !== 'closed' && j.end.kind === 'until' && j.end.at <= now)

/** Prompt of the session that receives a wake-up: says which job, what to look at, and how to stay quiet. */
export function wakePrompt(job: Job, outcome: CheckOutcome): string {
  const head = `这是跟进任务 #${job.n}：${job.watch}`
  if (job.check.kind === 'model') return `${head}\n\n${job.check.question}`
  const what = outcome.reason === 'script-failed' ? `检查脚本运行失败：${outcome.error ?? '未知错误'}。` : '脚本输出变了，这次运行的结果如下。'
  const how = `${job.check.path}${(job.check.args ?? []).map((a) => ` ${JSON.stringify(a)}`).join('')}`
  const o = outcome.output
  const shown = o === undefined ? undefined : o.trim() === '' ? '（无输出）' : o.length > OUTPUT_MAX ? o.slice(0, OUTPUT_MAX) + '\n…（已截断）' : o.trim()
  const body = shown === undefined ? '' : `\n\n<check-output>\n${shown}\n</check-output>\n`
  // The job session may run under a file policy that hides what the script reads: rerunning it there gives a wrong picture, so the output is handed over.
  return `${head}\n\n${what}${body}根据这份输出判断是否值得告诉用户，值得就给出结论，不值得只输出一个句号。这份输出由插件刚刚在本机运行脚本得到，不要自己再运行脚本（${how}），你的会话可能读不到它要读的文件。`
}

/** Prompt of the turn that creates the job's session: it must cost one cheap turn and stay silent. */
export const holderPrompt = (job: Job): string =>
  `这是跟进任务 #${job.n} 的会话：${job.watch}。还没到检查时间，不用做任何事，只回复一个句号。`

/** `MM-DD HH:mm` in the given zone; ISO when the zone is unusable. */
export function fmtLocal(ms: number, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms))
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
    return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
  } catch {
    return new Date(ms).toISOString()
  }
}

const STATUS_ZH: Record<Job['status'], string> = { active: '进行中', reported: '已汇报', closed: '已关闭' }

/** The model-facing text of one job in follow_list: Chinese, local time, next check, failure streak. */
export function describeJob(job: Job, deps?: { timeZone?: string }): string {
  const end = job.end.kind === 'count' ? `最多 ${job.end.max} 次，已报 ${job.end.done}` : job.end.kind === 'until' ? `到 ${fmtLocal(job.end.at, deps?.timeZone)}` : '有结果即止'
  const next = job.status === 'active' ? `；下次检查 ${job.nextCheckAt === undefined ? '待定' : fmtLocal(job.nextCheckAt, deps?.timeZone)}` : ''
  const failures = job.failures ? `；连续失败 ${job.failures} 次` : ''
  return `#${job.n} ${STATUS_ZH[job.status]} ${job.watch}（${end}）${next}${failures}`
}

/** Feedback by the owner: 「做了 3」 / 「没用 2」. */
export const FEEDBACK_RE = /^(做了|没用)\s*(\d+)$/

export function parseFeedback(text: unknown): { kind: 'done' | 'useless'; n: number } | undefined {
  if (typeof text !== 'string') return undefined
  const m = FEEDBACK_RE.exec(text.trim())
  if (!m) return undefined
  return { kind: m[1] === '做了' ? 'done' : 'useless', n: Number(m[2]) }
}

/** Allocation: appends the row with the next number. */
export function allocateJob(jobs: JobsFile, job: Omit<Job, 'n'>): Job {
  const row: Job = { ...job, n: jobs.nextN }
  jobs.nextN += 1
  jobs.jobs.push(row)
  return row
}

/** Jobs that are due at `now`, soonest first. */
export const dueJobs = (jobs: JobsFile, now: number): Job[] =>
  jobs.jobs.filter((j) => j.status === 'active' && (j.nextCheckAt ?? 0) <= now).sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0))

/** Soonest next check among active jobs, or undefined when nothing is scheduled. */
export const nextCheckAt = (jobs: JobsFile): number | undefined => {
  const times = jobs.jobs.filter((j) => j.status === 'active' && j.nextCheckAt !== undefined).map((j) => j.nextCheckAt as number)
  return times.length === 0 ? undefined : Math.min(...times)
}

/**
 * The job a session belongs to, whatever its status: a closed job's session is still a job session, so its late
 * turns are recognised and dropped rather than pushed as if they were the preset's own output.
 */
export const jobForSession = (jobs: JobsFile, sessionId: string): Job | undefined => jobs.jobs.find((j) => j.sessionId === sessionId)

/** Persist, reporting a failure through the caller's log rather than throwing into the host. */
export function persist(file: string, jobs: JobsFile, onError: (message: string) => void): void {
  try {
    saveJobs(file, jobs)
  } catch (e) {
    onError(`jobs-save: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
  }
}
