import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveConfig, resolveIdentity } from '../src/config.ts'

test('required keys fail loud', () => {
  assert.throws(() => resolveConfig(undefined), /"bot" is required/)
  assert.throws(() => resolveConfig({ bot: 'stub:1' }), /"ownerOpenId" is required/)
  // preset is optional: it defaults to the bundled preset.
  assert.equal(resolveConfig({ bot: 'stub:1', ownerOpenId: 'o' }).preset, 'im-push')
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: '  ' }), /"preset" must not be blank/)
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: ' ', preset: 'p' }), /"ownerOpenId" is required/)
})

test('defaults and validation', () => {
  const c = resolveConfig({ bot: ' stub:1 ', ownerOpenId: 'o', preset: 'p' })
  assert.equal(c.bot, 'stub:1')
  assert.equal(c.enabled, true)
  assert.equal(c.timeZone, 'Asia/Hong_Kong')
  assert.equal(c.dailyLimit, 6)
  assert.equal(c.cooldownMinutes, 30)
  assert.equal(c.maxChars, 1500)
  assert.equal(c.dailyInputTokens, 200_000)
  assert.equal(c.maxTurnsPerDay, 12)
  assert.equal(c.taskPreset, 'im-push-task')
  assert.equal(resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', taskPreset: ' tp ' }).taskPreset, 'tp')
  // The connector storage id (bot-…) never matches a dsh-im chat key; refuse it at load.
  assert.throws(() => resolveConfig({ bot: 'bot-a9d68c5881fa', ownerOpenId: 'o', preset: 'p' }), /<platform>:<appId>/)
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', quietHours: '25:00-08:00' }), /quietHours/)
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', timeZone: 'Mars/Olympus' }), /timeZone/)
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', dailyLimit: 0 }), /dailyLimit/)
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', maxChars: 10 }), /maxChars/)
})

test('identity: explicit values win and status is not consulted', () => {
  const id = resolveIdentity({ bot: 'qq:1', ownerOpenId: 'o1' }, { sources: [{ bot: 'qq:1', users: ['o1', 'o2'] }] })
  assert.deepEqual(id, { bot: 'qq:1', ownerOpenId: 'o1', auto: false })
})

test('identity: the only single-user source supplies bot and owner', () => {
  const status = { sources: [{ bot: 'qq:1', users: ['o1', 'o2'] }, { bot: 'qq:2', users: [] }, { bot: 'lark:3', users: ['ok3'] }] }
  assert.deepEqual(resolveIdentity({}, status), { bot: 'lark:3', ownerOpenId: 'ok3', auto: true })
  assert.deepEqual(resolveIdentity({ bot: 'lark:3' }, status), { bot: 'lark:3', ownerOpenId: 'ok3', auto: true })
  assert.deepEqual(resolveIdentity({ ownerOpenId: 'ok3' }, status), { bot: 'lark:3', ownerOpenId: 'ok3', auto: true })
  assert.deepEqual(resolveIdentity(undefined, status), { bot: 'lark:3', ownerOpenId: 'ok3', auto: true })
})

test('identity: ambiguity is an error, never a guess', () => {
  const many = { sources: [{ bot: 'qq:1', users: ['o1'] }, { bot: 'qq:2', users: ['o2'] }] }
  const r1 = resolveIdentity({}, many) as { error: string }
  assert.match(r1.error, /2 bots match/)
  assert.match(r1.error, /set "bot"/)
  const r2 = resolveIdentity({ bot: 'qq:1' }, many)
  assert.deepEqual(r2, { bot: 'qq:1', ownerOpenId: 'o1', auto: true })
  const r3 = resolveIdentity({ bot: 'qq:3' }, many) as { error: string }
  assert.match(r3.error, /no dsh-im bot with a single allowed user matches \(config: bot=qq:3\)/)
  const both = { sources: [{ bot: 'qq:1', users: ['o1'] }, { bot: 'qq:1', users: ['o2'] }] }
  const r4 = resolveIdentity({}, both) as { error: string }
  assert.match(r4.error, /no dsh-im bot admits only one user.*set both "bot" and "ownerOpenId"/)
  // With bot qq:1 given, its two rules name two different owners, so neither rule proves an exclusive owner either.
  const r4b = resolveIdentity({ bot: 'qq:1' }, both) as { error: string }
  assert.match(r4b.error, /no dsh-im bot admits only one user/)
  // A rule with no users admits anyone; that bot has no provable owner.
  const r4c = resolveIdentity({}, { sources: [{ bot: 'qq:1', users: ['o1'] }, { bot: 'qq:1' }] }) as { error: string }
  assert.match(r4c.error, /no dsh-im bot admits only one user/)
  const r4d = resolveIdentity({}, { sources: [{ bot: '*', users: ['o1'] }] }) as { error: string }
  assert.match(r4d.error, /no dsh-im bot allows exactly one user/)
  for (const status of [undefined, {}, { sources: [] }, { sources: [{ bot: 'qq:1', users: [] }, { bot: 'qq:2' }] }]) {
    const r = resolveIdentity({}, status as any) as { error: string }
    assert.match(r.error, /no dsh-im bot allows exactly one user/)
  }
  const inconsistent = resolveIdentity({ ownerOpenId: 'o9' }, many) as { error: string }
  assert.match(inconsistent.error, /no dsh-im bot with a single allowed user matches \(config: ownerOpenId set\)/)
  // Both values given is a deliberate choice and is used verbatim, allowlist or not.
  assert.deepEqual(resolveIdentity({ bot: 'qq:1', ownerOpenId: 'o9' }, many), { bot: 'qq:1', ownerOpenId: 'o9', auto: false })
})
