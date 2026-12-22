import { bodyHash } from '../src/deliver.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveConfig } from '../src/config.ts'
import { canRelease, decide, digestText, isSilent, nextReleaseAt, overBudget, truncate } from '../src/gate.ts'
import { parseQuietHours } from '../src/quiet.ts'
import { emptyDay, emptyState } from '../src/state.ts'
import type { PushState, TurnOutcome } from '../src/types.ts'

const tz = 'UTC'
// 2026-12-20T12:00:00Z, outside 22:00-08:00
const DAY = Date.UTC(2026, 11, 20, 12, 0, 0)
const config = resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', timeZone: tz, quietHours: '22:00-08:00' })
const outcome = (text: string): TurnOutcome => ({ sessionId: 's1', turn: 1, completed: true, text, inputTokens: 100 })
const fresh = (): PushState => emptyState('2026-12-20')
const ok = { hasChat: true, bound: true }

test('silence token', () => {
  assert.equal(isSilent(''), true)
  assert.equal(isSilent('  '), true)
  assert.equal(isSilent('.'), true)
  assert.equal(isSilent('. '), true)
  assert.equal(isSilent('..'), false)
  assert.equal(isSilent('PONG'), false)
})

test('truncate keeps a marker and stays under max', () => {
  const r = truncate('x'.repeat(2000), 1500)
  assert.ok(r.text.length <= 1500)
  assert.match(r.text, /截断 520 字/)
  assert.equal(r.truncated, 520)
  assert.deepEqual(truncate('abc', 1500), { text: 'abc', truncated: 0 })
})

test('decision order', () => {
  const st = fresh()
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('.'), hasChat: true, bound: true }), { kind: 'skip', reason: 'quiet' })
  st.day.inputTokens = config.dailyInputTokens
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'skip', reason: 'budget' })
  st.day.inputTokens = 0
  st.circuitOpenAt = DAY
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'hold', reason: 'circuit' })
  delete st.circuitOpenAt
  const NIGHT = Date.UTC(2026, 11, 20, 23, 0, 0)
  assert.deepEqual(decide({ config, state: st, now: NIGHT, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'hold', reason: 'quiet' })
  assert.equal(decide({ config, state: st, now: NIGHT, outcome: outcome('a'), hasChat: true, bound: true, requested: true }).kind, 'send', 'a requested answer is not held by quiet hours')
  st.day.lastConfirmedAt = DAY - 10 * 60_000
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'hold', reason: 'cooldown' })
  assert.equal(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true, requested: true }).kind, 'send', 'a result the owner asked for is not held by the cooldown')
  st.circuitOpenAt = DAY - 1
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true, requested: true }), { kind: 'hold', reason: 'circuit' }, 'the circuit still holds it')
  delete st.circuitOpenAt
  delete st.day.lastConfirmedAt
  st.day.recent.push({ hash: bodyHash('a'), ts: DAY })
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'skip', reason: 'duplicate' })
  // The same body three hours later is not a duplicate
  assert.equal(decide({ config, state: st, now: DAY + 3 * 60 * 60_000, outcome: outcome('a'), hasChat: true, bound: true }).kind, 'send')
  st.day.recent = []
  st.day.count = config.dailyLimit
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'skip', reason: 'daily-limit' })
  assert.equal(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true, requested: true }).kind, 'send', 'a requested answer is not dropped by the daily limit')
  st.circuitOpenAt = DAY
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true, requested: true }), { kind: 'hold', reason: 'circuit' }, 'the circuit still holds it past the daily limit')
  delete st.circuitOpenAt
  st.day.count = 0
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: false, bound: true }), { kind: 'skip', reason: 'no-chat' })
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: false }), { kind: 'skip', reason: 'unbound' })
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'send', text: 'a', op: 'push:s1:1', truncated: 0, requested: false })
})

test('a send decision says whether the owner asked for it, so the send chain knows not to count it against the daily limit', () => {
  const st = fresh()
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true, requested: true }), { kind: 'send', text: 'a', op: 'push:s1:1', truncated: 0, requested: true })
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), hasChat: true, bound: true }), { kind: 'send', text: 'a', op: 'push:s1:1', truncated: 0, requested: false })
})

test('disabled and no quiet hours', () => {
  const off = resolveConfig({ enabled: false, bot: 'stub:1', ownerOpenId: 'o', preset: 'p', timeZone: tz })
  assert.equal(decide({ config: off, state: fresh(), now: DAY, outcome: outcome('a'), hasChat: true, bound: true }).kind, 'skip')
  const noQuiet = resolveConfig({ bot: 'stub:1', ownerOpenId: 'o', preset: 'p', timeZone: tz })
  const NIGHT = Date.UTC(2026, 11, 20, 23, 0, 0)
  assert.equal(decide({ config: noQuiet, state: fresh(), now: NIGHT, outcome: outcome('a'), hasChat: true, bound: true }).kind, 'send')
})

test('turn cap is inclusive and over-budget is shared by decide and canRelease', () => {
  const st = fresh()
  st.day.turns = config.maxTurnsPerDay - 1
  assert.equal(overBudget(st, config), false)
  st.day.turns = config.maxTurnsPerDay
  assert.equal(overBudget(st, config), true)
  assert.deepEqual(decide({ config, state: st, now: DAY, outcome: outcome('a'), ...ok }), { kind: 'skip', reason: 'budget' })
})

test('canRelease ignores token budget but respects quiet, cooldown, circuit and cap', () => {
  const st = fresh()
  st.day.inputTokens = config.dailyInputTokens
  assert.equal(canRelease(st, config, DAY), false, 'nothing held')
  st.held.push({ text: 'a', ts: 1, reason: 'quiet' })
  assert.equal(canRelease(st, config, DAY), true, 'paid content is still released')
  const NIGHT = Date.UTC(2026, 11, 20, 23, 0, 0)
  assert.equal(canRelease(st, config, NIGHT), false)
  st.day.lastConfirmedAt = DAY - 60_000
  assert.equal(canRelease(st, config, DAY), false)
  delete st.day.lastConfirmedAt
  st.circuitOpenAt = DAY
  assert.equal(canRelease(st, config, DAY), false)
  delete st.circuitOpenAt
  st.day.count = config.dailyLimit
  assert.equal(canRelease(st, config, DAY), false)
})

test('digest merges held items in order and truncates', () => {
  const d = digestText([{ text: 'one', ts: 1 }, { text: 'two', ts: 2 }], 1500)
  assert.match(d, /^期间积累 2 条：\n\n1\. one\n\n2\. two$/)
  const big = digestText([{ text: 'x'.repeat(3000), ts: 1 }], 200)
  assert.ok(big.length <= 200 + 10)
  assert.match(big, /截断/)
})

test('digest text spends the budget per item and keeps the newest', () => {
  const held = [1, 2, 3, 4].map((i) => ({ text: 'item' + i + ':' + 'x'.repeat(300), ts: i }))
  const text = digestText(held, 500)
  assert.ok(text.length <= 500, 'inside the limit: ' + text.length)
  assert.match(text, /item4/)
  assert.match(text, /item1/)
  assert.match(text, /另有 \d+ 条放不下|…/)
  const tiny = digestText(held, 60)
  assert.match(tiny, /另有 4 条放不下/)
})

test('next release time follows quiet end, cooldown end and budget reset', () => {
  const state = fresh()
  // 23:00Z is inside quiet; it ends at 08:00Z next day
  const night = Date.UTC(2026, 11, 20, 23, 0, 0)
  assert.equal(nextReleaseAt(state, config, night), Date.UTC(2026, 11, 21, 8, 0, 0))
  // daytime, nothing sent yet, circuit closed: nothing to wait for
  assert.equal(nextReleaseAt(state, config, DAY), Number.POSITIVE_INFINITY)
  // cooldown running
  const cooling = fresh()
  cooling.day.lastConfirmedAt = DAY - 10 * 60_000
  assert.equal(nextReleaseAt(cooling, config, DAY), DAY + 20 * 60_000)
  // daily limit reached: local midnight
  const full = fresh()
  full.day.count = config.dailyLimit
  assert.equal(nextReleaseAt(full, config, DAY), Date.UTC(2026, 11, 21, 0, 0, 0))
})
