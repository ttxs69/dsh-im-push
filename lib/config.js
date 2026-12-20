import { parseQuietHours } from './quiet.js';
export const DEFAULTS = {
    enabled: true,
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
    for (const key of ['bot', 'ownerOpenId', 'preset']) {
        if (typeof r[key] !== 'string' || r[key].trim() === '') {
            throw new Error(`im-push: config "${key}" is required (refusing to load without it)`);
        }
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
        preset: r.preset.trim(),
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
