import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveConfig } from '../src/config.ts'

test('required keys fail loud', () => {
  assert.throws(() => resolveConfig(undefined), /"bot" is required/)
  assert.throws(() => resolveConfig({ bot: 'b' }), /"ownerOpenId" is required/)
  assert.throws(() => resolveConfig({ bot: 'b', ownerOpenId: 'o' }), /"preset" is required/)
  assert.throws(() => resolveConfig({ bot: 'b', ownerOpenId: ' ', preset: 'p' }), /"ownerOpenId" is required/)
})

test('defaults and validation', () => {
  const c = resolveConfig({ bot: ' b ', ownerOpenId: 'o', preset: 'p' })
  assert.equal(c.bot, 'b')
  assert.equal(c.enabled, true)
  assert.equal(c.timeZone, 'Asia/Hong_Kong')
  assert.equal(c.dailyLimit, 6)
  assert.equal(c.cooldownMinutes, 30)
  assert.equal(c.maxChars, 1500)
  assert.equal(c.dailyInputTokens, 200_000)
  assert.equal(c.maxTurnsPerDay, 12)
  assert.throws(() => resolveConfig({ bot: 'b', ownerOpenId: 'o', preset: 'p', timeZone: 'Mars/Olympus' }), /timeZone/)
  assert.throws(() => resolveConfig({ bot: 'b', ownerOpenId: 'o', preset: 'p', dailyLimit: 0 }), /dailyLimit/)
  assert.throws(() => resolveConfig({ bot: 'b', ownerOpenId: 'o', preset: 'p', maxChars: 10 }), /maxChars/)
})
