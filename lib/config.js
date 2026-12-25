import { parseQuietHours } from './quiet.js';
export const DEFAULTS = {
    enabled: true,
    /** Must match the preset row this bundle inserts (preset-im-push). */
    preset: 'im-push',
    taskPreset: 'im-push-task',
    timeZone: 'Asia/Hong_Kong',
    dailyLimit: 6,
    cooldownMinutes: 30,
    maxChars: 1500,
    dailyInputTokens: 200_000,
    maxTurnsPerDay: 12,
};
/** Throws on anything that would make the plugin push to the wrong place or person. */
export function resolveConfig(raw) {
    const r = raw ?? {};
    for (const key of ['bot', 'ownerOpenId']) {
        if (typeof r[key] !== 'string' || r[key].trim() === '') {
            throw new Error(`im-push: config "${key}" is required (refusing to load without it)`);
        }
    }
    if (r.preset !== undefined && (typeof r.preset !== 'string' || r.preset.trim() === '')) {
        throw new Error('im-push: config "preset" must not be blank; omit it to use the bundled preset');
    }
    // dsh-im's bot id is <platform>:<appId>; the connector storage id (bot-…) never matches a chat key.
    if (!/^[a-z][a-z0-9_-]*:[A-Za-z0-9_-]+$/.test(r.bot.trim())) {
        throw new Error('im-push: config "bot" must be the dsh-im bot id "<platform>:<appId>" (e.g. qq:123456), not the connector storage id');
    }
    parseQuietHours(r.quietHours);
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: r.timeZone ?? DEFAULTS.timeZone });
    }
    catch {
        throw new Error(`im-push: unknown timeZone "${r.timeZone}"`);
    }
    const num = (v, d, name, min) => {
        const n = v ?? d;
        if (!Number.isFinite(n) || n < min)
            throw new Error(`im-push: config "${name}" must be >= ${min}`);
        return n;
    };
    return {
        enabled: r.enabled ?? DEFAULTS.enabled,
        bot: r.bot.trim(),
        ownerOpenId: r.ownerOpenId.trim(),
        preset: (r.preset ?? DEFAULTS.preset).trim(),
        taskPreset: (r.taskPreset ?? DEFAULTS.taskPreset).trim(),
        quietHours: r.quietHours,
        timeZone: r.timeZone ?? DEFAULTS.timeZone,
        dailyLimit: num(r.dailyLimit, DEFAULTS.dailyLimit, 'dailyLimit', 1),
        cooldownMinutes: num(r.cooldownMinutes, DEFAULTS.cooldownMinutes, 'cooldownMinutes', 0),
        maxChars: num(r.maxChars, DEFAULTS.maxChars, 'maxChars', 50),
        dailyInputTokens: num(r.dailyInputTokens, DEFAULTS.dailyInputTokens, 'dailyInputTokens', 1),
        maxTurnsPerDay: num(r.maxTurnsPerDay, DEFAULTS.maxTurnsPerDay, 'maxTurnsPerDay', 1),
    };
}
/**
 * Who the owner is, without asking a first-time user to dig an open platform id out of a JSON file.
 *
 * - Both values in config: used as given.
 * - Otherwise: dsh-im already knows who may talk to each bot (a source's `users` allowlist).
 *   Only a source that allows exactly one user counts as naming an owner. If exactly one such
 *   (bot, owner) pair fits whatever config did give, it is adopted; anything else is an error.
 *   Never guesses between candidates: pushing a private answer to the wrong chat is worse than not loading.
 */
export function resolveIdentity(raw, status) {
    const r = raw ?? {};
    const wantBot = typeof r.bot === 'string' && r.bot.trim() !== '' ? r.bot.trim() : undefined;
    const wantOwner = typeof r.ownerOpenId === 'string' && r.ownerOpenId.trim() !== '' ? r.ownerOpenId.trim() : undefined;
    if (wantBot !== undefined && wantOwner !== undefined)
        return { bot: wantBot, ownerOpenId: wantOwner, auto: false };
    // A bot id that is not of the <platform>:<appId> shape can never match a chat key; resolveConfig says so later.
    const sources = Array.isArray(status?.sources) ? status.sources : [];
    const single = sources.flatMap((s) => {
        const bot = typeof s?.bot === 'string' ? s.bot.trim() : '';
        const u = Array.isArray(s?.users) && s.users.length === 1 && typeof s.users[0] === 'string' ? s.users[0].trim() : '';
        return bot !== '' && u !== '' && bot !== '*' ? [{ bot, owner: u }] : [];
    });
    // Admission in dsh-im is first-match and an empty `users` admits anyone, so a single-user rule only names an owner when
    // every rule for that bot names the same person; one wider rule on the same bot would let someone else in.
    const owned = single.filter((c) => sources.every((s) => s?.bot?.trim() !== c.bot || (s.users?.length === 1 && s.users[0]?.trim() === c.owner)));
    let cands = owned;
    if (wantBot !== undefined)
        cands = cands.filter((c) => c.bot === wantBot);
    if (wantOwner !== undefined)
        cands = cands.filter((c) => c.owner === wantOwner);
    const bots = [...new Set(cands.map((c) => c.bot))];
    const owners = [...new Set(cands.map((c) => c.owner))];
    if (bots.length === 1 && owners.length === 1)
        return { bot: bots[0], ownerOpenId: owners[0], auto: true };
    const hints = [];
    if (wantBot !== undefined)
        hints.push(`bot=${wantBot}`);
    if (wantOwner !== undefined)
        hints.push('ownerOpenId set');
    const what = hints.length ? ` (config: ${hints.join(', ')})` : '';
    let why;
    if (single.length === 0)
        why = 'no dsh-im bot allows exactly one user; give the bot an allowlist of one, or set both "bot" and "ownerOpenId" in the im-push config';
    else if (owned.length === 0)
        why = 'no dsh-im bot admits only one user: each candidate bot also has a rule that admits others; set both "bot" and "ownerOpenId" in the im-push config';
    else if (bots.length > 1)
        why = `${bots.length} bots match${what}; set "bot"`;
    else if (owners.length > 1)
        why = `${owners.length} users match for that bot${what}; set "ownerOpenId"`;
    else
        why = `no dsh-im bot with a single allowed user matches${what}; set both "bot" and "ownerOpenId" in the im-push config`;
    return { error: why };
}
