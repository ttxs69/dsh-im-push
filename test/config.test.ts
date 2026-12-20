import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveConfig } from '../src/config.ts'

test('required keys fail loud', () => {
  assert.throws(() => resolveConfig(undefined), /"bot" is required/)
  assert.throws(() => resolveConfig({ bot: 'stub:1' }), /"ownerOpenId" is required/)
  assert.throws(() => resolveConfig({ bot: 'stub:1', ownerOpenId: 'o' }), /"preset" is required/)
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
