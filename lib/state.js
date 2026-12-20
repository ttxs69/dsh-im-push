import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { dateKey } from './quiet.js';
/** Active follow jobs one owner may have (follow.ts ACTIVE_MAX is read there, not here: state.ts is below jobs.ts in the import chain). */
export const ACTIVE_JOBS_MAX = 20;
/** Held items kept in state; an older list longer than this is cut on load and by the hold path. */
export const HELD_MAX = ACTIVE_JOBS_MAX + 5;
/** Confirmed bodies kept for the 60-minute duplicate check. */
export const RECENT_MAX = 10;
export function emptyDay(date) {
    return { date, count: 0, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 };
}
export function emptyState(date = '') {
    return { version: 2, day: emptyDay(date), held: [], paused: { budget: [], circuit: [] }, sessions: [], scanned: { budget: '', circuit: '' } };
}
/** Fill fields an older or hand-edited file may lack, so later code never sees undefined arrays. */
export function normalize(parsed) {
    const day = parsed.day ?? emptyDay('');
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const next = {
        ...parsed,
        day: {
            ...day,
            count: num(day.count),
            recent: Array.isArray(day.recent) ? day.recent : [],
            inputTokens: num(day.inputTokens),
            turns: num(day.turns),
            refusedStreak: num(day.refusedStreak),
        },
        held: Array.isArray(parsed.held) ? parsed.held.filter((h) => typeof h?.text === 'string') : [],
        paused: {
            budget: ids(parsed.paused?.budget),
            circuit: ids(parsed.paused?.circuit),
        },
        sessions: ids(parsed.sessions),
        boundTo: typeof parsed.boundTo === 'string' ? parsed.boundTo : undefined,
        scanned: {
            budget: typeof parsed.scanned?.budget === 'string' ? parsed.scanned.budget : '',
            circuit: typeof parsed.scanned?.circuit === 'string' ? parsed.scanned.circuit : '',
        },
    };
    const h = holder(parsed.holder);
    if (h)
        next.holder = h;
    const ib = parsed.inbound;
    if (typeof ib?.key === 'string' && typeof ib.at === 'number')
        next.inbound = { key: ib.key, at: ib.at };
    return next;
}
const holder = (v) => {
    const pid = v?.pid;
    const startedAt = v?.startedAt;
    return Number.isInteger(pid) && typeof startedAt === 'number' ? { pid, startedAt } : undefined;
};
export const hostStartedAt = () => Date.now() - process.uptime() * 1000;
/** True when the recorded holder is another live process. Same pid means a reused pid or our own earlier write. */
export function heldByOther(state) {
    const h = state.holder;
    if (!h || h.pid === process.pid)
        return false;
    try {
        process.kill(h.pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
export class StateFileError extends Error {
}
export function loadState(file) {
    let raw;
    try {
        raw = readFileSync(file, 'utf8');
    }
    catch (e) {
        if (e.code === 'ENOENT')
            return emptyState();
        throw new StateFileError(`im-push: state file "${file}" is unreadable: ${String(e)}`);
    }
    try {
        const parsed = JSON.parse(raw);
        if (parsed?.version !== 1 && parsed?.version !== 2)
            throw new Error('bad shape');
        // Version 1 differs in nothing the plugin reads: the number only says the file predates the v3 job shape.
        return normalize({ ...parsed, version: 2 });
    }
    catch (e) {
        // An unreadable state file must not silently reset counters: fail loud.
        throw new StateFileError(`im-push: state file "${file}" is unreadable: ${String(e)}`);
    }
}
export function saveState(file, state) {
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.tmp`;
    // writeFileSync's mode only applies to new files; a stale tmp must not leak its permissions into the renamed file.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
}
/** Roll the day counter when the calendar date changed. Circuit state and held items survive. */
export function rollover(state, now, tz) {
    const today = dateKey(now, tz);
    if (state.day.date === today)
        return false;
    const prev = state.day;
    state.day = emptyDay(today);
    // A push sent just before midnight still anchors the cooldown and the duplicate window.
    state.day.lastConfirmedAt = prev.lastConfirmedAt;
    state.day.recent = prev.recent.filter((r) => now - r.ts < 60 * 60_000);
    return true;
}
