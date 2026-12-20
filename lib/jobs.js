import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { saveState } from './state.js';
export const CHECK_TIMEOUT_MS = 30_000;
export const CHECK_INTERVAL_MS = 60_000;
/** Longest wait a run of failures can impose before the next check. */
export const MAX_BACKOFF_MS = 6 * 60 * 60_000;
export const BASELINE_CHARS = 16;
/** The checks directory under a DSH_HOME. */
export const checksDirOf = (home) => join(home, 'im-push', 'checks');
/** Create the checks dir (0700) when missing so the user sees where scripts go; returns its real path. */
export function ensureChecksDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return realpathSync(dir);
}
const empty = () => ({ version: 1, nextN: 1, jobs: [] });
export class JobsFileError extends Error {
}
/** A missing file is an empty list; an unreadable one is an error (jobs would otherwise be silently dropped). */
export function loadJobs(file) {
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
        if (parsed?.version !== 1 || !Number.isInteger(parsed.nextN) || !Array.isArray(parsed.jobs))
            throw new Error('bad shape');
        // A job whose number is at or past nextN would collide with a future one.
        if (parsed.jobs.some((j) => !Number.isInteger(j?.n) || j.n >= parsed.nextN))
            throw new Error('bad number');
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
/** Run the check script without a shell. Any failure (exit code, missing file, timeout) is reported, never thrown. */
export function runScript(path, args = [], timeoutMs = CHECK_TIMEOUT_MS) {
    return new Promise((resolve) => {
        execFile(path, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
            const output = `${stdout ?? ''}${stderr ?? ''}`;
            const digest = createHash('sha256').update(output).digest('hex').slice(0, BASELINE_CHARS);
            if (error) {
                const killed = error.killed === true;
                resolve({ ok: false, digest, output, error: killed ? `timeout after ${timeoutMs}ms` : String(error.message).slice(0, 200) });
                return;
            }
            resolve({ ok: true, digest, output });
        });
    });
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
        return { changed: true, reason: 'script-failed', error: String(e?.message ?? e).slice(0, 200) };
    }
    const r = await runScript(path, c.args ?? []);
    if (!r.ok)
        return { changed: true, reason: 'script-failed', digest: r.digest, error: r.error };
    if (job.baseline !== undefined && r.digest === job.baseline)
        return { changed: false, reason: 'same', digest: r.digest };
    return { changed: true, reason: job.baseline === undefined ? 'baseline' : 'changed', digest: r.digest };
}
/** The end condition is met once the job has reported (or can no longer report) this many times. */
export function exhausted(job, now) {
    const e = job.end;
    if (e.kind === 'count')
        return e.done >= e.max;
    if (e.kind === 'until')
        return e.at <= now;
    return false;
}
/** Wait before the next check after the job's current run of failures: interval × 2^(failures − 1), capped at MAX_BACKOFF_MS. */
export function backoffMs(job) {
    return Math.min(job.everyMinutes * 60_000 * 2 ** Math.max(0, Math.min((job.failures ?? 1) - 1, 30)), MAX_BACKOFF_MS);
}
/** Reported jobs whose until has passed: they close without another check. */
export const expired = (jobs, now) => jobs.jobs.filter((j) => j.status !== 'closed' && j.end.kind === 'until' && j.end.at <= now);
/** Prompt of the session that receives a wake-up: says which job, what to look at, and how to stay quiet. */
export function wakePrompt(job, outcome) {
    const head = `这是跟进任务 #${job.n}：${job.watch}`;
    if (job.check.kind === 'model')
        return `${head}\n\n${job.check.question}`;
    const what = outcome.reason === 'script-failed' ? `检查脚本运行失败：${outcome.error ?? '未知错误'}。` : '脚本输出变了。';
    const how = `${job.check.path}${(job.check.args ?? []).map((a) => ` ${JSON.stringify(a)}`).join('')}`;
    return `${head}\n\n${what}判断是否值得告诉用户，值得就给出结论，不值得只输出一个句号。脚本：${how}`;
}
/** Prompt of the turn that creates the job's session: it must cost one cheap turn and stay silent. */
export const holderPrompt = (job) => `这是跟进任务 #${job.n} 的会话：${job.watch}。还没到检查时间，不用做任何事，只回复一个句号。`;
/** The model-facing text of one job in follow_list. */
export function describeJob(job) {
    const end = job.end.kind === 'count' ? `最多 ${job.end.max} 次，已报 ${job.end.done}` : job.end.kind === 'until' ? `到 ${new Date(job.end.at).toISOString()}` : '有结果即止';
    return `#${job.n} ${job.status} ${job.watch}（${end}）`;
}
/** Feedback by the owner: 「做了 3」 / 「没用 2」. */
export const FEEDBACK_RE = /^(做了|没用)\s*(\d+)$/;
export function parseFeedback(text) {
    if (typeof text !== 'string')
        return undefined;
    const m = FEEDBACK_RE.exec(text.trim());
    if (!m)
        return undefined;
    return { kind: m[1] === '做了' ? 'done' : 'useless', n: Number(m[2]) };
}
/** Allocation: appends the row with the next number. */
export function allocateJob(jobs, job) {
    const row = { ...job, n: jobs.nextN };
    jobs.nextN += 1;
    jobs.jobs.push(row);
    return row;
}
/** Jobs that are due at `now`, soonest first. */
export const dueJobs = (jobs, now) => jobs.jobs.filter((j) => j.status === 'active' && (j.nextCheckAt ?? 0) <= now).sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0));
/** Soonest next check among active jobs, or undefined when nothing is scheduled. */
export const nextCheckAt = (jobs) => {
    const times = jobs.jobs.filter((j) => j.status === 'active' && j.nextCheckAt !== undefined).map((j) => j.nextCheckAt);
    return times.length === 0 ? undefined : Math.min(...times);
};
/**
 * The job a session belongs to, whatever its status: a closed job's session is still a job session, so its late
 * turns are recognised and dropped rather than pushed as if they were the preset's own output.
 */
export const jobForSession = (jobs, sessionId) => jobs.jobs.find((j) => j.sessionId === sessionId);
/** Persist, reporting a failure through the caller's log rather than throwing into the host. */
export function persist(file, jobs, onError) {
    try {
        saveJobs(file, jobs);
    }
    catch (e) {
        onError(`jobs-save: ${String(e?.message ?? e).slice(0, 200)}`);
    }
}
