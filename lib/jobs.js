import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { dateKey } from './quiet.js';
import { scrubReport } from './scrub.js';
import { assertInterpreterAllowed, describeFile, runScript, scriptIntegrity } from './script.js';
import { saveState } from './state.js';
export const NOTIFY_RULES_MAX = 5;
export const RULE_TEXT_MIN = 6;
export const RULE_TEXT_MAX = 120;
/** Longest follow_report.text. */
export const REPORT_TEXT_MAX = 200;
/** Pushes per job per day. The plugin-level dailyLimit applies on top. */
export const JOB_PUSH_PER_DAY = 2;
/** Consecutive failed script checks before the owner hears about it (DESIGN-v4 §2.2). */
export const FAILURE_NOTICE_AFTER = 2;
export const SCRIPT_SOURCE_MAX = 16 * 1024;
/** The synchronous first run while follow_create executes. */
export const CREATE_CHECK_TIMEOUT_MS = 10_000;
/** A due check. */
export const CHECK_TIMEOUT_MS = 30_000;
/** After this many rejections in one turn follow_report answers 「不要再调」. */
export const REJECT_PER_TURN_MAX = 3;
/** Budget precheck before creating a job: one cold turn of input must stay. */
export const COLD_TURN_TOKENS = 30_000;
/** Turns that must be left today to create a job: creating one spends no turn, so one wake must still fit. */
export const CREATE_MIN_TURNS = 1;
export const CHECK_INTERVAL_MS = 60_000;
/** Longest wait a run of failures can impose before the next check. */
export const MAX_BACKOFF_MS = 6 * 60 * 60_000;
/** A wake older than this whose turn never ended (host reload, cancelled turn) is a failed wake: the baseline goes back and the check backs off. Covers CHECK_TIMEOUT and one slow turn. */
export const WAKE_TTL_MS = 15 * 60_000;
/** A wake is owed but its turn will never come (older than WAKE_TTL_MS). Checked at startup and on every tick, not only when the next check is due. */
export const wakeExpired = (job, now) => job.pendingWake !== undefined && now - job.pendingWake.at > WAKE_TTL_MS;
/** Characters of script output handed to the wake prompt. */
const OUTPUT_MAX = 1_500;
/** Characters of a model answer kept in lastAnswer. */
export const ANSWER_MAX = 200;
/** Rule a v1 row gets when it never had one. */
export const DEFAULT_NOTIFY = { rules: [{ text: '脚本输出变了就报告' }] };
export const BASELINE_CHARS = 16;
/** The checks directory under a DSH_HOME. */
export const checksDirOf = (home) => join(home, 'im-push', 'checks');
/** Create the checks dir (0700) when missing so the user sees where scripts go; returns its real path. */
export function ensureChecksDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return realpathSync(dir);
}
const empty = () => ({ version: 2, nextN: 1, jobs: [] });
export class JobsFileError extends Error {
}
export const EVERY_MAX = 24 * 60;
/** Lower bound of everyMinutes per check kind (a model check spends a model call every time). */
export const EVERY_MIN = { script: 5, model: 30 };
export const ARGS_MAX = 16;
export const ARG_LEN_MAX = 200;
/**
 * Why a stored job row is not usable, or undefined. The same field rules follow_create applies, minus what needs the
 * filesystem (the script's existence and exec bit are checked again on every run).
 */
export function validateJob(raw, checksDir) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return 'not an object';
    const j = raw;
    if (!Number.isInteger(j.n) || j.n < 1)
        return 'bad n';
    if (j.status !== 'active' && j.status !== 'reported' && j.status !== 'closed')
        return 'bad status';
    const o = j.origin;
    if (!o || typeof o !== 'object' || typeof o.chat !== 'string' || typeof o.messageKey !== 'string' || typeof o.text !== 'string' || typeof o.at !== 'number')
        return 'bad origin';
    if (typeof j.watch !== 'string' || j.watch.trim() === '')
        return 'bad watch';
    if (typeof j.goal !== 'string' || j.goal.trim() === '')
        return 'bad goal';
    const rules = j.notify?.rules;
    if (!Array.isArray(rules) || rules.length === 0 || rules.length > NOTIFY_RULES_MAX)
        return 'bad notify';
    if (rules.some((r) => typeof r?.text !== 'string' || r.text.trim() === '' || r.text.length > RULE_TEXT_MAX))
        return 'bad notify rule';
    const pushes = j.pushes;
    if (!pushes || typeof pushes.date !== 'string' || !Number.isInteger(pushes.count) || pushes.count < 0)
        return 'bad pushes';
    const pw = j.pendingWake;
    if (pw !== undefined && (typeof pw?.at !== 'number' || !WAKE_REASONS.includes(pw.reason) || (pw.done !== undefined && typeof pw.done !== 'boolean') || (pw.sessionId !== undefined && typeof pw.sessionId !== 'string')))
        return 'bad pendingWake';
    if (j.turnsRan !== undefined && !(typeof j.turnsRan === 'number' && Number.isInteger(j.turnsRan) && j.turnsRan >= 0))
        return 'bad turnsRan';
    if (j.lastCheckAt !== undefined && typeof j.lastCheckAt !== 'number')
        return 'bad lastCheckAt';
    if (j.lastCheckReason !== undefined && !CHECK_REASONS.includes(j.lastCheckReason))
        return 'bad lastCheckReason';
    const c = j.check;
    if (!c || typeof c !== 'object')
        return 'bad check';
    if (c.kind === 'model') {
        if (typeof c.question !== 'string' || c.question.trim() === '')
            return 'bad question';
    }
    else if (c.kind === 'script') {
        if (typeof c.path !== 'string' || c.path.trim() === '')
            return 'bad path';
        if (typeof c.sha256 !== 'string' || typeof c.interpreter !== 'string')
            return 'bad script identity';
        if (checksDir) {
            try {
                resolveCheckPath(c.path, checksDir);
            }
            catch {
                return 'path outside the checks directory';
            }
        }
        const args = c.args ?? [];
        if (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))
            return 'bad args';
        if (args.length > ARGS_MAX || args.some((a) => a.length > ARG_LEN_MAX))
            return 'args out of bounds';
    }
    else
        return 'bad check kind';
    if (typeof j.everyMinutes !== 'number' || !Number.isInteger(j.everyMinutes) || j.everyMinutes < EVERY_MIN[c.kind] || j.everyMinutes > EVERY_MAX)
        return 'bad everyMinutes';
    const e = j.end;
    if (!e)
        return 'bad end';
    if (e.kind === 'count') {
        if (!Number.isInteger(e.max) || e.max < 1 || !Number.isInteger(e.done) || e.done < 0 || e.done > e.max)
            return 'bad end count';
    }
    else if (e.kind === 'until') {
        if (typeof e.at !== 'number' || !Number.isFinite(e.at))
            return 'bad end at';
    }
    else if (e.kind !== 'result')
        return 'bad end kind';
    if (j.failures !== undefined && (!Number.isInteger(j.failures) || j.failures < 0))
        return 'bad failures';
    if (j.checkFailures !== undefined && (!Number.isInteger(j.checkFailures) || j.checkFailures < 0))
        return 'bad checkFailures';
    if (j.failureNotified !== undefined && typeof j.failureNotified !== 'boolean')
        return 'bad failureNotified';
    if (j.lastFailure !== undefined) {
        const lf = j.lastFailure;
        if (!lf || typeof lf !== 'object' || Array.isArray(lf) || typeof lf.at !== 'number' || !Number.isFinite(lf.at) || typeof lf.kind !== 'string' || lf.kind.length === 0 || lf.kind.length > 60)
            return 'bad lastFailure';
    }
    if (j.failureStreak !== undefined && (!Number.isInteger(j.failureStreak) || j.failureStreak < 0))
        return 'bad failureStreak';
    if (j.nextCheckAt !== undefined && (typeof j.nextCheckAt !== 'number' || !Number.isFinite(j.nextCheckAt)))
        return 'bad nextCheckAt';
    if (j.sessionId !== undefined && typeof j.sessionId !== 'string')
        return 'bad sessionId';
    if (j.scheduleId !== undefined && typeof j.scheduleId !== 'string')
        return 'bad scheduleId';
    const day = j.day;
    if (day !== undefined && (typeof day?.date !== 'string' || !['checks', 'changed', 'failed'].every((k) => Number.isInteger(day[k]))))
        return 'bad day';
    const la = j.lastAnswer;
    if (la !== undefined && (typeof la?.at !== 'number' || typeof la?.text !== 'string'))
        return 'bad lastAnswer';
    return undefined;
}
const CHECK_REASONS = ['changed', 'same', 'baseline', 'script-failed', 'model', 'quiet'];
const WAKE_REASONS = CHECK_REASONS;
/**
 * Bring a row up to the current shape; false when its interpreter is not allowed. The file is not rewritten, so this
 * runs on every load. A script that cannot be read keeps empty identity fields and fails loudly on its next run.
 */
export function upgradeJob(raw, opts) {
    raw.goal ??= raw.watch;
    raw.notify ??= structuredClone(DEFAULT_NOTIFY);
    raw.pushes ??= { date: opts.today, count: 0 };
    // A row from before failure notices (DESIGN-v4) counts its failed checks in `failures` alone. Without this seed its
    // first failure after the upgrade would open a streak (no notice) while the backoff already runs at `failures` + 1.
    if (typeof raw.failures === 'number' && raw.failures > 0) {
        raw.checkFailures ??= 1;
        raw.failureStreak ??= 1;
    }
    // The first report is gone (DESIGN-v3 §2.1): the field is dropped, and a wake that only owed it is not owed.
    delete raw.firstReport;
    if (raw.pendingWake?.reason === 'first')
        delete raw.pendingWake;
    const c = raw.check;
    if (c?.kind === 'script' && (typeof c.sha256 !== 'string' || typeof c.interpreter !== 'string')) {
        try {
            Object.assign(c, describeFile(resolveCheckPath(c.path, opts.checksDir)));
        }
        catch {
            c.sha256 = '';
            c.interpreter = '';
        }
        if (c.interpreter !== '') {
            try {
                assertInterpreterAllowed(c.interpreter, opts.home);
            }
            catch {
                return false;
            }
        }
    }
    return true;
}
/**
 * A missing file is an empty list; an unreadable one is an error (jobs would otherwise be silently dropped).
 * Rows that break the field rules are dropped one by one; `onDrop` hears about each.
 */
export function loadJobs(file, opts = {}) {
    let raw;
    try {
        raw = readFileSync(file, 'utf8');
    }
    catch (e) {
        if (e.code === 'ENOENT')
            return empty();
        throw new JobsFileError(`im-push: jobs file "${file}" is unreadable`);
    }
    try {
        const parsed = JSON.parse(raw);
        if (parsed?.version !== 1 && parsed?.version !== 2 || !Number.isInteger(parsed.nextN) || !Array.isArray(parsed.jobs))
            throw new Error('bad shape');
        parsed.version = 2;
        const today = dateKey(Date.now(), opts.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
        parsed.jobs = parsed.jobs.filter((j) => {
            // A job whose number is at or past nextN would collide with a future one: that row goes, the file stays.
            if (!Number.isInteger(j?.n) || j.n < 1 || j.n >= parsed.nextN) {
                opts.onDrop?.(j, 'bad number');
                return false;
            }
            if (!upgradeJob(j, { checksDir: opts.checksDir, home: opts.home, today })) {
                opts.onDrop?.(j, 'interpreter');
                return false;
            }
            const reason = validateJob(j, opts.checksDir);
            if (reason === undefined)
                return true;
            opts.onDrop?.(j, reason);
            return false;
        });
        return parsed;
    }
    catch {
        throw new JobsFileError(`im-push: jobs file "${file}" is unreadable`);
    }
}
/** Atomic write, 0600, same rules as state.json. */
export function saveJobs(file, jobs) {
    saveState(file, jobs);
}
/** The check path as the user wrote it, resolved against the checks dir; rejects anything that leaves it once followed. */
export function resolveCheckPath(path, dir) {
    const base = resolve(dir);
    const candidate = isAbsolute(path) ? resolve(path) : resolve(base, path);
    if (relative(base, candidate).startsWith('..') || isAbsolute(relative(base, candidate))) {
        throw new Error(`im-push: check script must be inside ${dir}`);
    }
    return candidate;
}
/** Realpath both ends so a symlink in the checks dir cannot point the plugin at a script outside it. */
export function assertInsideChecks(candidate, dir) {
    const base = realpathSync(dir);
    const real = realpathSync(candidate);
    const rel = relative(base, real);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel))
        throw new Error('im-push: check script resolves outside the checks directory');
    return real;
}
/** Does this run differ from what the job last saw? The first run only records a baseline. */
export async function checkJob(job, dir, now) {
    const c = job.check;
    if (c.kind === 'model')
        return { changed: true, reason: 'model' };
    let path;
    try {
        path = assertInsideChecks(resolveCheckPath(c.path, dir), dir);
    }
    catch (e) {
        // A script that vanished or was moved out of the checks dir is a change the model should hear about.
        return { changed: true, reason: 'script-failed', ...scrubbed(String(e?.message ?? e), (error) => ({ error: error.slice(0, 200) })) };
    }
    const tampered = scriptIntegrity(c, dir);
    if (tampered !== undefined)
        return { changed: true, reason: 'script-failed', ...scrubbed(tampered, (error) => ({ error: error.slice(0, 200) })) };
    const r = await runScript(path, c.args ?? [], { cwd: c.cwd });
    if (!r.ok)
        return { changed: true, reason: 'script-failed', digest: r.digest, errorKind: r.kind, ...scrubbed(r.error ?? 'script failed', (error) => ({ error: error.slice(0, 200) })) };
    if (job.baseline !== undefined && r.digest === job.baseline)
        return { changed: false, reason: 'same', digest: r.digest };
    // Silence after a baseline is not a change: the contract is to print only when something is worth saying, so an output
    // that went from words to nothing (a first-run note, then a steady state) becomes the baseline without waking anyone.
    if (job.baseline !== undefined && r.output.trim() === '')
        return { changed: false, reason: 'same', digest: r.digest };
    return { changed: true, reason: job.baseline === undefined ? 'baseline' : 'changed', digest: r.digest, ...scrubbed(r.output, (output) => ({ output: output.length > OUTPUT_MAX ? output.slice(0, OUTPUT_MAX) + '\n…（已截断）' : output })) };
}
/** Scrub before any truncation, so a secret cut in half cannot slip past the patterns. */
const scrubbed = (text, pick) => {
    const { text: clean, hits } = scrubReport(text);
    return { ...pick(clean), ...(hits.length === 0 ? {} : { scrubbed: hits }) };
};
/** The end condition is met once the job has reported (or can no longer report) this many times. */
export function exhausted(job, now) {
    const e = job.end;
    if (e.kind === 'count')
        return e.done >= e.max;
    if (e.kind === 'until')
        return e.at <= now;
    return false;
}
/**
 * A wake is over without a report: the failure streak grows, the next check waits for the backoff, and the change stays owed
 * (the old baseline comes back). Used by the tick, the host's turn-end handler and an expired wake alike.
 */
export function failWake(job, now) {
    job.failures = (job.failures ?? 0) + 1;
    const interval = job.everyMinutes * 60_000;
    job.nextCheckAt = now + (job.check.kind === 'model' ? Math.min(2 * interval, MAX_BACKOFF_MS) : backoffMs(job));
    if (job.pendingWake?.prevBaseline !== undefined)
        job.baseline = job.pendingWake.prevBaseline;
    delete job.pendingWake;
}
/**
 * A wake expired before its turn ever ran (a reload between turn/start and turn/end, a cancelled turn). The host never looked,
 * so the script is not blamed: no failure, no backoff. The baseline goes back and the check runs again at once.
 */
export function expireWake(job, now) {
    if (job.pendingWake?.prevBaseline !== undefined)
        job.baseline = job.pendingWake.prevBaseline;
    delete job.pendingWake;
    job.nextCheckAt = now;
}
/** Wait before the next check after the job's current run of failures: interval × 2^(failures − 1), capped at MAX_BACKOFF_MS. */
export function backoffMs(job) {
    return Math.min(job.everyMinutes * 60_000 * 2 ** Math.max(0, Math.min((job.failures ?? 1) - 1, 30)), MAX_BACKOFF_MS);
}
/** Reported jobs whose until has passed: they close without another check. */
/** Reported jobs that have nothing left: until passed, or every report of a count job delivered. They close without another check. */
export const expired = (jobs, now) => jobs.jobs.filter((j) => j.status !== 'closed' && ((j.end.kind === 'until' && j.end.at <= now) || (j.status === 'reported' && exhausted(j, now))));
/** `MM-DD HH:mm` in the given zone; ISO when the zone is unusable. */
export function fmtLocal(ms, timeZone) {
    try {
        const parts = new Intl.DateTimeFormat('en-GB', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
        const get = (t) => parts.find((p) => p.type === t)?.value ?? '00';
        return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
    }
    catch {
        return new Date(ms).toISOString();
    }
}
/** Allocation: appends the row with the next number. */
export function allocateJob(jobs, job) {
    const row = { ...job, n: jobs.nextN };
    jobs.nextN += 1;
    jobs.jobs.push(row);
    return row;
}
/** Soonest next check among active jobs, or undefined when nothing is scheduled. */
export const nextCheckAt = (jobs) => {
    const times = jobs.jobs.filter((j) => j.status === 'active' && j.nextCheckAt !== undefined).map((j) => j.nextCheckAt);
    return times.length === 0 ? undefined : Math.min(...times);
};
/**
 * The job a session belongs to, whatever its status: a closed job's session is still a job session, so its late
 * turns are recognised and dropped rather than pushed as if they were the preset's own output.
 */
export const jobForSession = (jobs, sessionId) => jobs.jobs.find((j) => j.sessionId === sessionId || j.pendingWake?.sessionId === sessionId);
/** Persist, reporting a failure through the caller's log rather than throwing into the host. */
export function persist(file, jobs, onError) {
    try {
        saveJobs(file, jobs);
    }
    catch (e) {
        onError(`jobs-save: ${String(e?.message ?? e).slice(0, 200)}`);
    }
}
