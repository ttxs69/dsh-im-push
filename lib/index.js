import { chmodSync, closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveConfig, resolveIdentity } from './config.js';
import { cancelInputOf, COMMAND_NAME, commandOfText, followCommand, FOLLOW_USAGE, parseFollowCommand } from './command.js';
import { cancelFollowJobs, imChatHeader, listFollowJobs, registerFollowTools, startCheckTimer } from './follow.js';
import { isQuietText } from './gate.js';
import { deliver, redact } from './deliver.js';
import { canRelease, decide, digestOp, digestText, nextReleaseAt, overBudget } from './gate.js';
import { dateKey, inQuiet, nextLocalMidnight, nextQuietEnd, parseQuietHours } from './quiet.js';
import { ANSWER_MAX, checksDirOf, failWake, ensureChecksDir, exhausted, jobForSession, loadJobs, fmtLocal, FAILURE_NOTICE_AFTER, saveJobs } from './jobs.js';
import { HELD_MAX, heldByOther, hostStartedAt, loadState, rollover, saveState } from './state.js';
import { TurnTracker } from './turn.js';
export const name = 'im-push';
// schedule is required: follow_create reserves a session through it and the check timer wakes sessions through it.
// tools is what follow_* register with; cordis refuses ctx.tools without it.
export const inject = ['im', 'schedule', 'tools'];
export const chatKey = (bot, ownerOpenId) => `${bot}|user:${ownerOpenId}`;
/** DSH_HOME of the running host; isolated hosts (DSH_HOME=/tmp/x) get their own state and log. */
export function dshHome(env = process.env) {
    return env.DSH_HOME ?? join(homedir(), '.dsh');
}
export const logFile = (env) => join(dshHome(env), 'logs', 'im-push.jsonl');
export const stateFile = (env) => join(dshHome(env), 'im-push', 'state.json');
export const jobsFile = (env) => join(dshHome(env), 'im-push', 'jobs.json');
export const checksDir = (env) => checksDirOf(dshHome(env));
/** Does this schedule task feed a managed preset (the dispatch one or the task one)? new/new_once declare it; session targets are matched by id. */
export function targetsPreset(task, presets, sessions) {
    const t = task?.target;
    if (!t)
        return false;
    if (t.kind === 'new' || t.kind === 'new_once')
        return presets.includes(t.create?.agentPreset);
    return t.kind === 'session' && sessions.includes(String(t.sessionId));
}
const SESSIONS_MAX = 50;
/** Every active task, following the host's page cursor (single page cap is 500). */
async function listAll(schedule) {
    const out = [];
    for (let offset = 0;; offset += 500) {
        const page = await schedule.list({ active: true, limit: 500, offset });
        out.push(...(page.items ?? []));
        if (out.length >= Number(page.total ?? 0) || (page.items ?? []).length === 0)
            break;
    }
    return out;
}
/** Read the host's current admission rules; a host without status() behaves as "none published yet". */
function readStatus(ctx) {
    try {
        return ctx.im?.status?.();
    }
    catch {
        return undefined;
    }
}
/** Sources are published by the connector during its own async start-up, which can finish after this plugin applies. */
export const IDENTITY_POLL_MS = 50;
export const IDENTITY_WAIT_MS = 3_000;
export async function waitForIdentity(ctx, r, firstError, waitMs = IDENTITY_WAIT_MS, alive = () => true) {
    const until = Date.now() + waitMs;
    let identity = { error: firstError };
    while (Date.now() < until) {
        await new Promise((done) => setTimeout(done, IDENTITY_POLL_MS));
        if (!alive())
            return identity;
        identity = resolveIdentity(r, readStatus(ctx));
        if (!('error' in identity))
            return identity;
    }
    return identity;
}
/** The host calls this with the plugin's scope. All registration goes through ctx.effect. */
export function apply(ctx, raw) {
    const r = raw ?? {};
    if (r.enabled === false)
        return;
    // A bundle install starts with an empty config: the bot whose allowlist names exactly one user tells us both values.
    const explicit = typeof r.bot === 'string' && r.bot.trim() !== '' && typeof r.ownerOpenId === 'string' && r.ownerOpenId.trim() !== '';
    // Set as soon as the host drops this plugin (reload or disable) while the identity wait below is still pending.
    let disposed = false;
    ctx.effect(() => () => {
        disposed = true;
    });
    const identity = resolveIdentity(r, explicit ? undefined : readStatus(ctx));
    if ('error' in identity) {
        // Two bots or two users match: more sources cannot make that unambiguous, so fail now.
        // "no ..." only means the connector has not published its rules yet; give it a moment.
        if (explicit || !identity.error.startsWith('no dsh-im bot'))
            throw new Error(`im-push: cannot tell whom to push to: ${identity.error}`);
        return waitForIdentity(ctx, r, identity.error, IDENTITY_WAIT_MS, () => !disposed).then((late) => {
            // Dropped by the host while waiting: nothing to boot and nothing to complain about.
            if (disposed)
                return undefined;
            // Still unknown after the wait: this plugin is unusable until the bot or the config changes.
            if ('error' in late)
                throw new Error(`im-push: cannot tell whom to push to: ${late.error}`);
            return boot(ctx, r, late);
        });
    }
    return boot(ctx, r, identity);
}
function boot(ctx, r, identity) {
    const config = resolveConfig({ ...r, bot: identity.bot, ownerOpenId: identity.ownerOpenId });
    if (!config.enabled)
        return;
    const statePath = stateFile();
    const logPath = logFile();
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(logPath), 0o700);
    try {
        chmodSync(logPath, 0o600);
    }
    catch {
        /* not created yet */
    }
    let logBroken = false;
    /** Last follow_report rejection of a session's current turn (reportRejected), read back for the tool-rejected wake failure. */
    const lastReject = new Map();
    const emit = (rec) => {
        try {
            const fd = openSync(logPath, 'a', 0o600);
            try {
                writeSync(fd, JSON.stringify(rec) + '\n');
            }
            finally {
                closeSync(fd);
            }
        }
        catch {
            // Logging must never break delivery; say once through the host logger so a dead log file is not silent.
            if (!logBroken) {
                logBroken = true;
                try {
                    ctx.logger?.error('im-push: cannot write its log file; events continue without a trace');
                }
                catch {
                    /* nothing left */
                }
            }
        }
    };
    const now = () => Date.now();
    let state;
    try {
        state = loadState(statePath);
    }
    catch (e) {
        // Counters are unknown: refuse to push rather than guess a fresh budget.
        // V8's JSON.parse message can echo file content; the file holds message bodies, so never copy the message.
        const code = e.code ?? e.name;
        emit({ ts: now(), event: 'error', reason: `state file unreadable (${redact(String(code))})`, level: 'error' });
        return;
    }
    if (heldByOther(state)) {
        emit({ ts: now(), event: 'error', reason: `another im-push instance (pid ${state.holder.pid}) holds the state file`, level: 'error' });
        return;
    }
    state.holder = { pid: process.pid, startedAt: hostStartedAt() };
    let disposed = false;
    const sleepers = new Set();
    const timers = new Set();
    const sleep = (ms) => new Promise((resolve) => {
        const wake = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            sleepers.delete(wake);
            resolve();
        }, ms);
        timer.unref?.();
        timers.add(timer);
        sleepers.add(wake);
    });
    const save = () => {
        if (disposed)
            return;
        try {
            saveState(statePath, state);
        }
        catch (e) {
            emit({ ts: now(), event: 'error', reason: `save: ${redact(String(e?.message ?? e))}`, level: 'error' });
        }
    };
    const jobsPath = jobsFile();
    let jobs;
    try {
        jobs = loadJobs(jobsPath, {
            checksDir: checksDir(),
            onDrop: (job, reason) => emit({ ts: now(), event: 'follow-drop', job: Number(job?.n), reason, level: 'error' }),
        });
    }
    catch (e) {
        emit({ ts: now(), event: 'error', reason: redact(String(e?.message ?? e)).slice(0, 120), level: 'error' });
        return;
    }
    let checks = '';
    try {
        checks = ensureChecksDir(checksDir());
    }
    catch (e) {
        emit({ ts: now(), event: 'error', reason: `checks-dir: ${redact(String(e?.message ?? e)).slice(0, 120)}`, level: 'error' });
    }
    const saveJobsNow = () => {
        if (disposed)
            return;
        try {
            saveJobs(jobsPath, jobs);
        }
        catch (e) {
            emit({ ts: now(), event: 'error', reason: `jobs-save: ${redact(String(e?.message ?? e)).slice(0, 120)}`, level: 'error' });
        }
    };
    saveJobsNow();
    const tracker = new TurnTracker(config.preset, (id) => jobForSession(jobs, id) !== undefined);
    /** The preset of a job's session; falls back to the dispatch preset when the host does not know the configured one. */
    let taskPreset = config.taskPreset;
    const presetMissing = (preset) => {
        if (preset !== config.taskPreset || taskPreset !== config.taskPreset)
            return undefined;
        taskPreset = config.preset;
        emit({ ts: now(), event: 'error', reason: `task-preset-missing: ${preset} is unknown to the host; job sessions use the preset "${config.preset}" from now on`, level: 'error' });
        return config.preset;
    };
    // The host's schedule service does not check a new_once preset; the preset registry does. Ask it once, before the first wake.
    const presets = ctx.get('agentPresets');
    if (typeof presets?.resolve === 'function' && taskPreset !== undefined) {
        void presets
            .resolve(taskPreset)
            .then(() => {
            emit({ ts: now(), event: 'task-preset', op: taskPreset, outcome: 'ok' });
        })
            .catch((e) => {
            if (e?.code === 'agent-preset/not-found' || /Unknown agent preset/.test(String(e?.message ?? '')))
                presetMissing(taskPreset);
            else
                emit({ ts: now(), event: 'error', reason: `task-preset-check: ${redact(String(e?.message ?? e)).slice(0, 120)}`, level: 'error' });
        });
    }
    // The model's handle on follow jobs. Registered in the plugin's own scope.
    let pokeTimer;
    const refuse = (reason) => ({ ok: false, reason: `跟进任务只能由 owner 在 IM 里发起：${reason}` });
    // Latest IM message this instance saw arrive on a session, by session id. It is the same evidence the session log holds, read
    // while it is certain to exist.
    const imSeen = new Map();
    const rememberIm = (sessionId, data) => {
        if (typeof sessionId !== 'string')
            return;
        if (imSeen.size >= 50)
            imSeen.delete(imSeen.keys().next().value);
        imSeen.set(sessionId, { data, at: now() });
    };
    // When each session's current turn started (turn/start), to tell the turn the owner's message opened from a later one.
    const turnStarted = new Map();
    /** The latest IM message seen on the session when it is the owner's and arrived inside its current turn (at or after turn/start): the one the owner just wrote. */
    const ownerMessageThisTurn = (sessionId) => {
        const seen = imSeen.get(sessionId);
        const started = turnStarted.get(sessionId);
        return seen !== undefined && started !== undefined && seen.at >= started && imChatHeader(seen.data?.content)?.key === key ? seen : undefined;
    };
    const ownerAsked = (sessionId) => ownerMessageThisTurn(sessionId) !== undefined;
    const prove = (data) => {
        if (data?.source?.kind !== 'im')
            return refuse(`这轮输入不是 IM 消息（来源 ${JSON.stringify(data?.source ?? null).slice(0, 60)}）`);
        const header = imChatHeader(data.content);
        if (header?.key !== key)
            return refuse(`消息来自聊天 ${header?.key ?? '未知'}，不是 owner 私聊 ${key}`);
        // Only the owner's messages are recorded from that chat; a body that is not the latest of them cannot be proven to be the owner's.
        if (state.boundTo !== key || !state.inbound || inboundText !== header.body)
            return refuse('对不上 owner 最近发的那条消息，无法确认发送者');
        return { ok: true, origin: { chat: key, messageKey: state.inbound.key, at: state.inbound.at, text: inboundText } };
    };
    // The QQ renderer publishes a session's own turn text. The dispatch session answers a successful follow_create with a bare
    // period (the tool asks for that), which would reach the owner as a lone dot: a send without an operation id (ours always
    // carry one) whose text is empty or only dots is dropped. A session the plugin manages (its own preset, or a job's)
    // has its turn text delivered by the plugin through the gate, so the renderer's copy of that text is dropped too: one sender.
    const DOT_ONLY = /^[.。．…]*$/;
    const managedSessions = new Set();
    const fragmentText = (fragment) => typeof fragment === 'string' ? fragment : Array.isArray(fragment) ? fragment.map(fragmentText).join('') : Array.isArray(fragment?.children) ? fragment.children.map(fragmentText).join('') : '';
    if (ctx.tools?.register) {
        registerFollowTools(ctx, {
            jobs, checksDir: checks, now, schedule: ctx.get('schedule'),
            config, state,
            jobAdded: () => pokeTimer?.(),
            timerRunning: () => timerRunning(),
            timeZone: config.timeZone,
            quiet: () => inQuiet(now(), parseQuietHours(config.quietHours), config.timeZone),
            quietEnd: () => nextQuietEnd(now(), parseQuietHours(config.quietHours), config.timeZone),
            // What this turn has spent so far, from the steps the tracker has already seen (0 before the first usage block).
            turnInput: (sessionId) => tracker.inputSoFar(sessionId),
            turnStartedAt: (sessionId) => turnStarted.get(sessionId),
            pushReport: (job, text) => pushReport(job, text),
            // The owner just wrote, so the passive window is open and the confirmation is a reply to that message: no gate, one send, op unique per job.
            // The calling turn has then said its piece: its own end text is dropped (see pluginSent).
            tellUser: (text, n, sessionId) => {
                if (typeof sessionId === 'string')
                    pluginSent.add(sessionId);
                return send(`follow-create:${n}:${now()}`, text, undefined, undefined, quoteFor(), n, false, true);
            },
            reportRejected: (sessionId, _job, code) => {
                lastReject.set(sessionId, code);
            },
            caller: async (exec) => {
                const session = exec.agent?.session;
                // The live record first: this instance saw the IM message arrive on that session inside its current turn (the same
                // freshness ownerAsked asks, so a steer or a scheduled turn cannot prove as the owner's last message). The session log
                // below did not always show it seconds later (0.3.0 refused the owner's first request for that reason).
                const seen = typeof session?.id === 'string' ? ownerMessageThisTurn(session.id) : undefined;
                if (seen?.data?.source?.kind === 'im')
                    return { ...prove(seen.data), proof: 'live' };
                if (typeof session?.readEvents !== 'function')
                    return refuse('这个会话没有可读的消息记录');
                let events;
                try {
                    events = await session.readEvents();
                }
                catch (e) {
                    return refuse(`读不到会话消息：${redact(String(e?.message ?? e)).slice(0, 120)}`);
                }
                // Runtime context (skills, clock) also arrives as user/message after the IM turn; the proof is the latest IM-sourced one.
                const data = [...events].reverse().find((e) => e?.type === 'user/message' && e?.data?.source?.kind === 'im')?.data;
                if (!data)
                    return refuse('这个会话还没有用户消息');
                return { ...prove(data), proof: 'log' };
            },
            save: saveJobsNow,
            emit: (rec) => emit(rec),
        });
    }
    else {
        emit({ ts: now(), event: 'error', reason: 'no-tools-service: follow_* tools not registered', level: 'error' });
    }
    /** Sessions whose current turn got a report through follow_report: the turn's own text is dropped. */
    const reported = new Set();
    /** Sessions whose current turn already sent the owner a message through the plugin (the read-back of a new job): its end text is dropped. */
    const pluginSent = new Set();
    const cleanup = [];
    const quietRange = parseQuietHours(config.quietHours);
    const key = chatKey(config.bot, config.ownerOpenId);
    /** Text of the owner's last message: the follow tools record it as a job's origin. */
    let inboundText = '';
    let timerRunning = () => false;
    /** Passive replies are allowed only inside the platform window after the owner's last message (QQ: 60 min, 4 replies). */
    const PASSIVE_WINDOW_MS = 55 * 60_000;
    const quoteFor = () => (state.inbound && now() - state.inbound.at < PASSIVE_WINDOW_MS ? state.inbound.key : undefined);
    /** One send through the chain. command: the answer to an owner command. requested: the reply to what the owner just wrote. Neither counts against the daily limit. */
    const send = (op, text, session, turn, quote, job, command = false, requested = false) => deliver({
        send: (id, body) => ctx.im.send(key, body, quote === undefined ? { operationId: id } : { operationId: id, quote }),
        state,
        now,
        emit,
        sleep,
        disposed: () => disposed,
        canRetry: () => state.day.count < config.dailyLimit && state.circuitOpenAt === undefined && !inQuiet(now(), quietRange, config.timeZone),
        command,
        requested,
        session,
        turn,
        job,
        onCircuitOpen: () => pauseAll('circuit'),
    }, op, text).then((reached) => {
        save();
        scheduleRelease();
        return reached;
    });
    /**
     * Held items dropped to keep the list within HELD_MAX. A dropped failure notice never reached the owner, so its job
     * owes a notice for the same streak again (DESIGN-v4 §2.2); the log line names the dropped item.
     */
    const evictHeld = (dropped, of = {}) => {
        let owed = false;
        for (const h of dropped) {
            const j = h.failureNotice === true ? jobs.jobs.find((x) => x.n === h.job) : undefined;
            if (j !== undefined && j.failureStreak === h.streak) {
                j.failureNotified = false;
                owed = true;
            }
            emit({ ts: now(), event: 'skip', reason: 'held-dropped', session: of.session, turn: of.turn, ts_of: h.ts, job: h.job ?? of.job });
        }
        if (owed)
            saveJobsNow();
    };
    /**
     * Hand held content out as one digest. The items leave the list only when the chat got them;
     * otherwise they go back and the next trigger (a turn, an inbound message, a timer) tries again.
     */
    const releaseHeld = (force = false) => {
        if (!force && !canRelease(state, config, now()))
            return;
        if (state.held.length === 0)
            return;
        if (state.boundTo !== key || ctx.im.chat(key) === undefined)
            return;
        const held = state.held.splice(0, state.held.length);
        // A held failure notice is only true while its job is still active and still failing (DESIGN-v4 §2.3).
        const live = held.filter((h) => {
            if (h.failureNotice !== true)
                return true;
            const j = jobs.jobs.find((x) => x.n === h.job);
            if (j !== undefined && j.status === 'active' && (j.checkFailures ?? 0) >= FAILURE_NOTICE_AFTER && j.failureStreak === h.streak)
                return true;
            emit({ ts: now(), event: 'skip', reason: 'notice-stale', job: h.job });
            return false;
        });
        if (live.length === 0) {
            if (releaseTimer !== undefined) {
                clearTimeout(releaseTimer);
                releaseTimer = undefined;
            }
            save();
            return;
        }
        inFlight = live;
        const text = digestText(live, config.maxChars);
        const op = digestOp({ ...state, held: live }, now(), config.timeZone);
        emit({ ts: now(), event: 'digest', op, items: live.length, chars: text.length });
        void send(op, text).then((reached) => {
            inFlight = undefined;
            if (!reached) {
                state.held.unshift(...live.filter((h) => !state.held.includes(h)));
                evictHeld(state.held.splice(HELD_MAX));
                emit({ ts: now(), event: 'digest-dropped', op, items: live.length, level: 'warn' });
            }
            if (disposed) {
                // The disposer already wrote the file without these items; write them back or they vanish.
                try {
                    saveState(statePath, state);
                }
                catch {
                    /* last write */
                }
            }
            save();
        });
    };
    /** Held content must not wait for the next turn: wake at the next moment the gate could open. */
    /** Held items handed to a send that has not settled; the disposer puts them back. */
    let inFlight;
    let releaseTimer;
    const scheduleRelease = () => {
        if (releaseTimer !== undefined) {
            clearTimeout(releaseTimer);
            releaseTimer = undefined;
        }
        if (disposed || state.held.length === 0)
            return;
        const at = nextReleaseAt(state, config, now());
        if (!Number.isFinite(at))
            return;
        releaseTimer = setTimeout(() => {
            releaseTimer = undefined;
            if (disposed)
                return;
            onRollover();
            releaseHeld();
            scheduleRelease();
        }, Math.max(1_000, at - now() + 1_000));
        releaseTimer.unref?.();
        timers.add(releaseTimer);
    };
    /** Edit tasks; returns the ids the host did not change, so a resume can keep them. */
    const editTasks = async (ids, patch, why) => {
        const schedule = ctx.get('schedule');
        if (!schedule?.edit) {
            if (!warnedNoSchedule) {
                warnedNoSchedule = true;
                emit({ ts: now(), event: 'pause', reason: 'no-schedule-service', level: 'error' });
            }
            return [...ids];
        }
        const missed = [];
        for (const id of ids) {
            // edit throws ScheduleInputError for an archived or missing session; the host's fail-loud handler would exit on an unhandled rejection.
            let r;
            let thrown;
            try {
                r = await schedule.edit({ id, action: 'update', patch });
            }
            catch (e) {
                thrown = e;
            }
            const ok = thrown === undefined && r?.id === id && r.code === undefined;
            if (!ok)
                missed.push(id);
            const reason = thrown !== undefined ? `edit-failed:${redact(String(thrown?.message ?? thrown)).slice(0, 80)}` : ok ? `${why}` : `edit-miss:${r?.code ?? 'unknown'}`;
            emit({ ts: now(), event: patch.active ? 'resume' : 'pause', reason, op: id, level: ok ? 'warn' : 'error' });
        }
        return missed;
    };
    let warnedNoSchedule = false;
    const scanning = new Set();
    /** Pause every active schedule that feeds this preset. Ids are kept so resume can undo exactly these. */
    const pauseAll = (why) => {
        // Scanned again on every call: schedules created while paused must be caught too, and the budget may be spent
        // again after a rollover. One scan at a time per reason.
        if (scanning.has(why))
            return;
        const schedule = ctx.get('schedule');
        if (!schedule?.edit || !schedule?.list) {
            emit({ ts: now(), event: 'pause', reason: 'no-schedule-service', level: 'error' });
            return;
        }
        scanning.add(why);
        void listAll(schedule)
            .then(async (tasks) => {
            scanning.delete(why);
            if (disposed) {
                emit({ ts: now(), event: 'pause', reason: 'aborted:disposed', level: 'warn' });
                return;
            }
            // Job sessions count too: their wake-ups would otherwise keep running past an exhausted budget.
            const jobSessions = jobs.jobs.filter((j) => j.status === 'active' && j.sessionId !== undefined).map((j) => j.sessionId);
            const ids = tasks.filter((task) => targetsPreset(task, [config.preset, config.taskPreset], [...state.sessions, ...jobSessions])).map((task) => String(task.id));
            const missed = await editTasks(ids, { active: false }, `paused:${why}`);
            // Only tasks the host really paused are ours to resume; the misses are reported and left alone.
            state.paused[why] = [...new Set([...state.paused[why], ...ids.filter((id) => !missed.includes(id))])];
            if (ids.length === 0)
                emit({ ts: now(), event: 'pause', reason: 'no-schedule-matches-preset' });
            save();
        })
            .catch((e) => {
            scanning.delete(why);
            emit({ ts: now(), event: 'pause', reason: `edit-failed:${redact(String(e?.message ?? e))}`, level: 'error' });
        });
    };
    const resumeAll = (why) => {
        const ids = state.paused[why];
        if (ids.length === 0)
            return;
        state.scanned[why] = '';
        void editTasks(ids, { active: true }, `resumed:${why}`).then((missed) => {
            // A failed resume must not orphan a paused task: keep its id for the next attempt.
            state.paused[why] = missed;
            save();
        }).catch((e) => emit({ ts: now(), event: 'resume', reason: `edit-failed:${redact(String(e?.message ?? e))}`, level: 'error' }));
    };
    /** New calendar day: counters reset, budget-paused tasks go back on, held content goes out. */
    const onRollover = () => {
        if (!rollover(state, now(), config.timeZone))
            return;
        emit({ ts: now(), event: 'rollover', reason: state.day.date });
        // One line per job with checks yesterday: what the day cost, before the counters start over.
        for (const j of jobs.jobs) {
            if (j.day === undefined || j.status === 'closed')
                continue;
            emit({ ts: now(), event: 'follow-check', job: j.n, reason: `day checks=${j.day.checks} changed=${j.day.changed} failed=${j.day.failed}` });
            delete j.day;
        }
        saveJobsNow();
        resumeAll('budget');
        releaseHeld();
        save();
    };
    /** Push one gated text: send now, hold for a digest, or log why it was skipped. */
    const dispatch = (decision, outcome, quote, job, after) => {
        if (decision.kind === 'send') {
            if (decision.truncated > 0)
                emit({ ts: now(), event: 'truncated', session: outcome.sessionId, turn: outcome.turn, truncated: decision.truncated, job });
            const sent = send(after?.op ?? decision.op, decision.text, outcome.sessionId, outcome.turn, quote, job, after?.command === true, decision.requested);
            // The last push of the day spends the limit: let the timer tell the owner now. An answer the owner asked for spends none of it.
            if (after?.command !== true && !decision.requested && state.day.count + 1 >= config.dailyLimit)
                pokeTimer?.();
            if (after?.done)
                void sent.then(after.done, () => after.done?.(false));
        }
        else if (decision.kind === 'hold') {
            if (state.held.length >= HELD_MAX)
                evictHeld(state.held.splice(0, state.held.length - HELD_MAX + 1), { job, session: outcome.sessionId, turn: outcome.turn });
            state.held.push({ text: outcome.text.slice(0, config.maxChars), ts: now(), reason: decision.reason, ...(job !== undefined ? { job } : {}), ...after?.held });
            emit({ ts: now(), event: 'hold', session: outcome.sessionId, turn: outcome.turn, reason: decision.reason, job });
            scheduleRelease();
            after?.done?.(true);
        }
        else {
            emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: outcome.turn, reason: decision.reason, job });
            if (decision.reason === 'unbound' && state.boundTo === undefined && !hinted) {
                hinted = true;
                emit({ ts: now(), event: 'hint', reason: `owner has not written to ${config.bot} since install; check ownerOpenId, then send the bot one message from that QQ account` });
            }
        }
        save();
    };
    /** The sending end of follow_report (gated, quoted, op unique per report). The caller commits job state once this settles. */
    const pushReport = (job, text) => {
        const sessionId = job.sessionId ?? `follow-${job.n}`;
        if (job.sessionId !== undefined)
            reported.add(job.sessionId);
        const outcome = { sessionId, turn: 0, completed: true, text, inputTokens: 0 };
        releaseHeld();
        // A job hit is not a reply to something the owner just wrote: quiet hours hold it and the daily limit drops it; only the
        // cooldown (the owner may have just been told something) and the token-budget skip are waived, as before ae0a1ba.
        const decision = decide({ ...gateInput(text, sessionId, 0, true), outcome, cooldownFree: true });
        if (decision.kind === 'skip')
            return Promise.resolve({ kind: 'skip', reason: decision.reason });
        if (decision.kind === 'hold') {
            dispatch(decision, outcome, undefined, job.n);
            return Promise.resolve({ kind: 'hold', reached: true });
        }
        return new Promise((resolve) => {
            dispatch(decision, outcome, quoteFor(), job.n, { op: `follow-report:${job.n}:${now()}`, done: (reached) => resolve({ kind: 'send', reached }) });
        });
    };
    /** `12/25`, or `12/25 18:05` when the until is not midnight, in the configured zone. */
    const untilDate = (at, timeZone) => {
        const local = fmtLocal(at, timeZone);
        return local.endsWith(' 00:00') ? local.slice(0, 5).replace('-', '/') : local.replace('-', '/');
    };
    /** Why a job ended by itself, in the owner's words: the count is used up, the date has come, or the checks kept coming back empty. */
    const selfEndText = (job) => {
        if (job.end.kind === 'count' && job.end.done >= job.end.max)
            return `#${job.n} 已推满 ${job.end.max} 次，停止盯：${job.watch}`;
        if (job.end.kind === 'until' && job.end.at <= now())
            return `#${job.n} 到了 ${untilDate(job.end.at, config.timeZone)}，停止盯：${job.watch}`;
        return `#${job.n} 检查一直没结果，停止盯：${job.watch}`;
    };
    /**
     * A job that ended by itself (count used up, until passed, checks exhausted): close it and tell the owner why,
     * through the normal gate and send chain. The timer's closeEnded has already marked the row closed, so the
     * once-only guard is a per-process set, not the row status (it used to be, and the timer path never told the owner).
     */
    const notified = new WeakSet();
    /** Days on which the owner was already told that the budget is spent, one entry per reason. */
    const exhaustedTold = new Set();
    /** The day's budget ran out with jobs still active: tell the owner once which ones resume at midnight, through the requested path. */
    const exhaustedNotice = (why, active) => {
        const day = dateKey(now(), config.timeZone);
        if (exhaustedTold.has(`${why}:${day}`))
            return;
        exhaustedTold.add(`${why}:${day}`);
        const text = `今天额度用完了，${active.map((n) => `#${n}`).join(' ')} 零点接着盯`;
        const outcome = { sessionId: 'follow-exhausted', turn: 0, completed: true, text, inputTokens: 0 };
        // The owner did not write (a scheduled turn spent the budget): past the cooldown, but still inside quiet hours and the daily limit.
        const decision = decide({ ...gateInput(text, 'follow-exhausted', 0, true), outcome, cooldownFree: true });
        // The owner must learn why nothing arrives: when the day's push quota is gone too, the notice waits in the digest instead of being dropped.
        // (skip reasons are kept on the hold so the log says which rule would have dropped it)
        const d = decision.kind === 'send' ? decision : decision.kind === 'hold' ? decision : { kind: 'hold', reason: 'quiet' };
        emit({ ts: now(), event: 'follow-exhausted', reason: why, items: active.length });
        dispatch(d, outcome, undefined, undefined, { op: `follow-exhausted:${why}:${day}` });
    };
    const closeNotify = (job, reason) => {
        if (notified.has(job))
            return;
        notified.add(job);
        job.status = 'closed';
        job.nextCheckAt = undefined;
        delete job.pendingWake;
        saveJobsNow();
        emit({ ts: now(), event: 'follow-close', job: job.n, reason });
        const text = selfEndText(job);
        const outcome = { sessionId: `follow-${job.n}`, turn: 0, completed: true, text, inputTokens: 0 };
        const decision = decide(gateInput(text, `follow-${job.n}`, 0, false));
        // The owner must learn why a job stopped: when the day's quota is gone the notice waits in the digest instead of being dropped.
        const held = decision.kind === 'skip' && (decision.reason === 'daily-limit' || decision.reason === 'budget') ? { kind: 'hold', reason: 'quiet' } : decision;
        dispatch(held, outcome, undefined, job.n);
    };
    /** A job's check failed FAILURE_NOTICE_AFTER times in a row: tell the owner once per streak, through the normal gate and send chain. */
    const notifyFailure = (job, text) => {
        const outcome = { sessionId: `follow-${job.n}`, turn: 0, completed: true, text, inputTokens: 0 };
        // The cooldown does not hold the notice: the job is already broken, nothing else of it will arrive, and it is once per streak (the read-back at creation would otherwise delay it by the whole cooldown).
        const decision = decide({ ...gateInput(text, `follow-${job.n}`, 0, false), cooldownFree: true });
        // When the day's quota is gone the notice waits in the digest instead of being dropped.
        const d = decision.kind === 'skip' && (decision.reason === 'daily-limit' || decision.reason === 'budget') ? { kind: 'hold', reason: 'quiet' } : decision;
        // A skip that is not turned into a hold did not reach the owner: the next failed check tries the gate again.
        if (d.kind === 'skip') {
            job.failureNotified = false;
            saveJobsNow();
        }
        emit({ ts: now(), event: 'follow-notice', job: job.n, outcome: d.kind, reason: d.kind === 'skip' ? d.reason : undefined, failures: job.checkFailures });
        dispatch(d, outcome, undefined, job.n, { op: `follow-failed:${job.n}:${now()}`, held: { failureNotice: true, streak: job.failureStreak } });
    };
    const gateInput = (text, sessionId, turn, paid) => ({
        config,
        state,
        now: now(),
        outcome: { sessionId, turn, completed: true, text, inputTokens: 0 },
        hasChat: ctx.im.chat(key) !== undefined,
        bound: state.boundTo === key,
        paid,
    });
    let hinted = false;
    const handle = (letOutcome) => {
        let outcome = letOutcome;
        onRollover();
        if (!state.sessions.includes(outcome.sessionId)) {
            state.sessions.push(outcome.sessionId);
            if (state.sessions.length > SESSIONS_MAX)
                state.sessions.splice(0, state.sessions.length - SESSIONS_MAX);
        }
        state.day.turns += 1;
        state.day.inputTokens += outcome.inputTokens;
        emit({
            ts: now(),
            event: 'turn',
            session: outcome.sessionId,
            turn: outcome.turn,
            chars: outcome.text.length,
            outcome: `${outcome.completed ? 'completed' : 'incomplete'}:${outcome.inputTokens}t`,
            reason: `day ${state.day.inputTokens}/${config.dailyInputTokens}t turns ${state.day.turns}/${config.maxTurnsPerDay}`,
        });
        const paid = overBudget(state, config);
        if (paid) {
            emit({ ts: now(), event: 'budget', reason: 'over', session: outcome.sessionId, level: 'warn' });
            pauseAll('budget');
            // The timer may be asleep until the next check: wake it so the owner hears now that the jobs wait for midnight.
            pokeTimer?.();
        }
        if (!outcome.completed) {
            // A wake turn that ended without completing (cancelled, interrupted) is over: a report that was pushed counts, anything else is a failed wake.
            const pending = jobForSession(jobs, outcome.sessionId);
            if (pending?.pendingWake) {
                if (reported.delete(outcome.sessionId))
                    delete pending.pendingWake;
                else
                    failWake(pending, now());
                saveJobsNow();
            }
            save();
            return;
        }
        // A turn of a job session counts as the job's wake-up turn only while its wake is pending and the job is
        // active. Every other turn of that session (the holder turn, a turn arriving after the job closed) is the model
        // talking to itself: its text never reaches the owner.
        const job = jobForSession(jobs, outcome.sessionId);
        if (job) {
            // A job session's own text never reaches the owner; only follow_report does.
            wakeTurn(job, outcome);
            save();
            return;
        }
        // Not forced here: the owner's message itself triggers the passive digest (im/stored); a turn only follows the clock.
        releaseHeld();
        // The turn already told the owner through the plugin (a new job's read-back): its end text is a second word on it.
        if (pluginSent.delete(outcome.sessionId)) {
            save();
            emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: outcome.turn, reason: 'plugin-sent-this-turn', chars: outcome.text.length });
            return;
        }
        // The owner's own message started this turn: its text is the answer they asked for, not an unprompted push, so the cooldown does not hold it.
        const decision = decide({ ...gateInput(outcome.text, outcome.sessionId, outcome.turn, paid), outcome, requested: ownerAsked(outcome.sessionId) });
        dispatch(decision, outcome, quoteFor());
    };
    /**
     * The ended turn of a job session. The task preset sees follow_report and nothing else, so a wake turn that was
     * neither refused nor empty was the model choosing silence: it consumed the wake (the baseline stays advanced).
     * Only a refused call and an empty turn (no text, no call) fail the wake.
     */
    const wakeTurn = (job, outcome) => {
        const wake = job.pendingWake;
        job.turnsRan = (job.turnsRan ?? 0) + 1;
        const reject = lastReject.get(outcome.sessionId);
        lastReject.delete(outcome.sessionId);
        const toolReported = reported.delete(outcome.sessionId);
        if (job.check.kind === 'model' && !isQuietText(outcome.text.trim()))
            job.lastAnswer = { at: now(), text: outcome.text.slice(0, ANSWER_MAX) };
        // follow_report already pushed and moved a result-type job to `reported`: this turn is the wake's own tail, not a closed job.
        if (toolReported) {
            delete job.pendingWake;
            saveJobsNow();
            emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: outcome.turn, reason: 'follow-tool-reported', job: job.n });
            return;
        }
        if (job.status !== 'active' || wake === undefined) {
            emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: outcome.turn, reason: job.status === 'active' ? 'follow-not-wake' : 'follow-closed', job: job.n });
            return;
        }
        const text = outcome.text.trim();
        if (reject === undefined && text !== '') {
            delete job.pendingWake;
            if (exhausted(job, now()))
                closeNotify(job, 'exhausted:silent');
            else
                saveJobsNow();
            emit({ ts: now(), event: 'follow-wake', job: job.n, session: outcome.sessionId, turn: outcome.turn, outcome: 'silent', text: redact(text).slice(0, 60) });
            return;
        }
        // A recorded rejection means the tool was called and refused this turn; empty means the turn said and did nothing.
        const reason = reject !== undefined ? `tool-rejected:${reject}` : 'no-output';
        failWake(job, now());
        saveJobsNow();
        emit({ ts: now(), event: 'follow-wake', job: job.n, session: outcome.sessionId, turn: outcome.turn, outcome: 'failed', reason, failures: job.failures, next: job.nextCheckAt, level: 'error' });
    };
    ctx.effect(() => {
        const offEvent = ctx.on('session/event', (session, event) => {
            try {
                if (event?.type === 'turn/start' && typeof session?.id === 'string') {
                    turnStarted.set(session.id, now());
                    pluginSent.delete(session.id);
                }
                if (tracker.manages(session) && typeof session?.id === 'string')
                    managedSessions.add(session.id);
                if (event?.type === 'user/message' && event?.data?.source?.kind === 'im')
                    rememberIm(session?.id, event.data);
                const outcome = tracker.observe(session, event);
                if (outcome)
                    handle(outcome);
                // A reload between turn/start and turn/end leaves this instance without the entry: say so instead of losing the turn silently.
                else if (event?.type === 'turn/end' && tracker.manages(session) && !tracker.isTracked(session.id)) {
                    emit({ ts: now(), event: 'skip', session: session.id, turn: Number(event.data?.turn), reason: 'untracked-turn' });
                }
            }
            catch (e) {
                emit({ ts: now(), event: 'error', reason: redact(String(e?.message ?? e)), level: 'error' });
            }
        });
        // A lone dot or nothing from the dispatch session's own turn text is not a message (see DOT_ONLY); a managed session's
        // turn text is sent by the plugin, not twice.
        const offTurnText = ctx.on('im/before-send', (outgoing, next) => {
            // A bare dot is never a message, whoever sends it: the plugin's own sends carry text, and the dispatch model's
            // im_reply('.') goes through the same waterfall with an operationId of its own.
            const own = outgoing?.chat === key;
            const bare = DOT_ONLY.test(fragmentText(outgoing?.content).trim());
            if (own && (bare || outgoing?.options?.operationId === undefined && managedSessions.has(outgoing?.options?.session))) {
                outgoing.drop = bare ? 'im-push: empty turn text' : 'im-push: turn text sent by the plugin';
                emit({ ts: now(), event: 'send', op: 'turn-text', outcome: 'dropped', session: outgoing?.options?.session, chars: 0 });
                return;
            }
            return next();
        });
        const offDisposed = ctx.on('session/disposed', (session) => {
            tracker.forget(session?.id);
            if (typeof session?.id !== 'string')
                return;
            turnStarted.delete(session.id);
            managedSessions.delete(session.id);
        });
        const offStored = ctx.on('im/stored', (message) => {
            try {
                if (message?.chat?.key !== key || message?.sender?.self || message?.sender?.id !== config.ownerOpenId)
                    return;
                state.boundTo = key;
                if (typeof message.key === 'string')
                    state.inbound = { key: message.key, at: now() };
                // A `/follow` command never starts a turn, so it is not the text a tool call has to match: the last non-command message stays.
                if (typeof message.text === 'string' && message.command?.name.toLowerCase() !== 'follow' && commandOfText(message.text) === undefined)
                    inboundText = message.text.slice(0, 500);
                onRollover();
                if (state.circuitOpenAt === undefined) {
                    save();
                    // The owner just wrote: a held digest is a passive reply now, whatever the clock says.
                    releaseHeld(true);
                    scheduleRelease();
                    return;
                }
                state.circuitOpenAt = undefined;
                emit({ ts: now(), event: 'circuit', outcome: 'closed-by-inbound' });
                resumeAll('circuit');
                save();
                releaseHeld();
                scheduleRelease();
                // The digest after a circuit closes is a passive reply to the owner's message: it must go out even if the active-message switch is still off.
            }
            catch (e) {
                emit({ ts: now(), event: 'error', reason: redact(String(e?.message ?? e)), level: 'error' });
            }
        });
        // The owner's `/follow …` commands are answered here, before any model turn: a leading-slash command is the control
        // channel (DESIGN-v3 §4), and a mistyped one gets the usage text rather than a turn that might guess. Everything else
        // goes on down the waterfall (the dispatcher is the innermost fallback). Listener order is load-order dependent: this hook
        // and dsh-im-session-commands both prepend, so the one loaded later runs first; the command path is safe only while
        // 'follow' is not in that plugin's passthrough list (it returns next() for a name it does not know).
        const jobDeps = { jobs, checksDir: checks, now, save: saveJobsNow, emit, timeZone: config.timeZone, timerRunning: () => timerRunning() };
        const usage = (cmd) => (cmd.said === undefined ? FOLLOW_USAGE : `没看懂：${cmd.said}\n${FOLLOW_USAGE}`);
        const commandText = (cmd, messageKey) => {
            if (cmd.kind === 'list')
                return listFollowJobs(jobDeps);
            if (cmd.kind === 'usage')
                return usage(cmd);
            if (cmd.kind === 'stop' && cmd.n === undefined && !cmd.all) {
                // A bare stop names the one job there is; with none or several the owner has to say which.
                const active = jobs.jobs.filter((j) => j.status === 'active');
                if (active.length !== 1)
                    return active.length === 0 ? `现在没有在盯的任务\n${FOLLOW_USAGE}` : `${FOLLOW_USAGE}\n在盯的任务：${active.map((j) => `#${j.n}`).join(' ')}`;
                return cancelFollowJobs(jobDeps, { n: active[0].n }, messageKey, 'by-command').text;
            }
            return cancelFollowJobs(jobDeps, cancelInputOf(cmd), messageKey, 'by-command').text;
        };
        /** The job a command answer is about, for the log: a stop or a feedback names it; stop all and list name none. */
        const jobOfCommand = (cmd) => cmd.kind === 'feedback' ? cmd.n : cmd.kind === 'stop' ? cmd.n : undefined;
        // dsh's own /help (dsh-im-session-commands) lists the built-ins plus the commands found in ctx.commands whose
        // names are in its passthrough config. /follow is answered by the im/message listener below, not by this
        // registry; registering the name here is what makes it discoverable. IM messages do not reach this handler: the
        // listener runs first (both prepend, this plugin loads later). It is also what the Web composer offers.
        const commandRegistry = ctx.get('commands');
        if (typeof commandRegistry?.register === 'function') {
            try {
                cleanup.push(commandRegistry.register({
                    name: COMMAND_NAME,
                    description: '在盯的任务：/follow list；停掉：/follow stop [n|all]；有用没用：/follow done n、/follow useless n',
                    handler: (invocation) => {
                        const cmd = parseFollowCommand({ name: COMMAND_NAME, rawInput: String(invocation?.rawInput ?? '') });
                        if (cmd === undefined)
                            return { kind: 'success', text: FOLLOW_USAGE };
                        return { kind: 'success', text: commandText(cmd, 'web:' + now()) };
                    },
                }));
            }
            catch (e) {
                emit({ ts: now(), event: 'error', reason: redact(String(e?.message ?? e)), level: 'error' });
            }
        }
        const offCommand = ctx.on('im/message', async (event, next) => {
            const message = event?.message;
            // Only the owner, in their own private chat: the same check im/stored makes; anyone else's message goes on unchanged.
            const looksLikeCommand = commandOfText(message?.text) !== undefined;
            if (message?.chat?.key !== key || message?.sender?.self || message?.sender?.id !== config.ownerOpenId) {
                // Diagnostic only (no text, no openid): a `/follow` from someone who is not the owner goes on unchanged.
                if (looksLikeCommand)
                    emit({ ts: now(), event: 'follow-command', outcome: 'not-owner' });
                return next();
            }
            const found = followCommand(message);
            if (found === undefined) {
                if (looksLikeCommand)
                    emit({ ts: now(), event: 'follow-command', outcome: 'not-a-command' });
                return next();
            }
            const { path, command: cmd } = found;
            try {
                emit({ ts: now(), event: 'follow-command', outcome: cmd.kind, path });
                const text = commandText(cmd, String(message.key ?? ''));
                const outcome = { sessionId: 'follow-command', turn: 0, completed: true, text, inputTokens: 0 };
                // The owner asked for this answer: nothing holds or drops it except the circuit. It is not charged to any turn.
                const job = jobOfCommand(cmd);
                const decision = decide({ ...gateInput(outcome.text, outcome.sessionId, 0, true), outcome, requested: true, command: true });
                if (decision.kind === 'skip')
                    emit({ ts: now(), event: 'skip', session: outcome.sessionId, turn: 0, reason: decision.reason, job });
                else
                    dispatch(decision, outcome, quoteFor(), job, { op: `follow-command:${String(message.key ?? '')}:${now()}`, command: true });
            }
            catch (e) {
                emit({ ts: now(), event: 'error', reason: redact(String(e?.message ?? e)), level: 'error' });
            }
            return { kind: 'handled', by: name };
        }, { prepend: true });
        // No turn may come for hours; the day must still roll over at local midnight.
        const scheduleMidnight = () => {
            let wait = nextLocalMidnight(now(), config.timeZone) - now() + 1000;
            if (state.day.date === '' || wait < 0 || wait > 86_400_000)
                wait = 60_000;
            const t = setTimeout(() => {
                timers.delete(t);
                if (disposed)
                    return;
                try {
                    onRollover();
                }
                finally {
                    scheduleMidnight();
                }
            }, wait);
            t.unref?.();
            timers.add(t);
        };
        scheduleMidnight();
        // Checks run on the plugin's own clock: every minute, and once at the earliest nextCheckAt.
        if (checks) {
            const stopTimer = startCheckTimer({
                jobs, checksDir: checks, now, schedule: ctx.get('schedule'), save: saveJobsNow, emit, notify: closeNotify, notifyFailure, timeZone: config.timeZone,
                get preset() {
                    return taskPreset;
                },
                presetMissing,
                blockedNotice: exhaustedNotice,
                quiet: () => inQuiet(now(), quietRange, config.timeZone),
                quietEnd: () => nextQuietEnd(now(), quietRange, config.timeZone),
                // Nothing the session says can leave today once the push limit is spent: do not spend a turn finding out.
                blocked: () => (state.circuitOpenAt !== undefined ? 'circuit' : overBudget(state, config) ? 'budget' : state.day.count >= config.dailyLimit ? 'limit' : undefined),
                disposed: () => disposed,
            });
            pokeTimer = stopTimer.poke;
            timerRunning = stopTimer.running;
            cleanup.push(stopTimer);
        }
        else {
            emit({ ts: now(), event: 'error', reason: 'check-timer-not-started: no checks directory', level: 'error' });
        }
        return () => {
            disposed = true;
            for (const stop of cleanup)
                stop();
            if (inFlight !== undefined) {
                // Settles after this instance is gone: put the items back before the final write.
                state.held.unshift(...inFlight);
                inFlight = undefined;
            }
            offEvent();
            offTurnText();
            offStored();
            offCommand();
            offDisposed();
            for (const wake of sleepers)
                wake();
            for (const t of timers)
                clearTimeout(t);
            try {
                saveState(statePath, state);
            }
            catch {
                /* last write; nothing left to log to */
            }
        };
    });
    save();
    emit({
        ts: now(),
        event: 'loaded',
        reason: `preset=${config.preset} identity=${identity.auto ? 'auto' : 'config'} bound=${state.boundTo === key} held=${state.held.length} circuit=${state.circuitOpenAt === undefined ? 'closed' : 'open'} pausedBudget=${state.paused.budget.length} pausedCircuit=${state.paused.circuit.length} day=${state.day.date}`,
    });
    /** Test seam: owes job n a wake, so its next turn is handled as the wake-up turn. */
    return {
        wake: (n) => {
            const job = jobs.jobs.find((j) => j.n === n);
            if (job)
                job.pendingWake = { at: now(), reason: 'changed', prevBaseline: job.baseline };
        },
        /** Test seam: end every pending send-chain wait now (the 60s retry) instead of after its delay. */
        skipWaits: () => {
            for (const wake of sleepers)
                wake();
        },
    };
}
