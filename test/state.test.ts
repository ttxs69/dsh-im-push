import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { emptyDay, emptyState, HELD_MAX, loadState, normalize, rollover, saveState } from '../src/state.ts'
import type { PushState } from '../src/types.ts'

const tmp = (t: { after(f: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-push-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state.json')
}

test('missing file gives a fresh state', (t) => {
  const st = loadState(tmp(t))
  assert.equal(st.version, 2)
  assert.equal(st.day.count, 0)
  assert.deepEqual(st.held, [])
})

test('round trip, 0600, and unreadable file fails loud', (t) => {
  const f = tmp(t)
  const st: PushState = { ...emptyState('2026-12-20'), day: { ...emptyDay('2026-12-20'), count: 3 }, boundTo: 'stub|user:owner' }
  saveState(f, st)
  assert.deepEqual(loadState(f), st)
  assert.equal(statSync(f).mode & 0o777, 0o600)
  writeFileSync(f, '{broken')
  assert.throws(() => loadState(f), /unreadable/)
  writeFileSync(f, JSON.stringify({ version: 3 }))
  assert.throws(() => loadState(f), /unreadable/)
  writeFileSync(f, JSON.stringify({ version: 1, day: { date: '2026-12-19', count: 1 } }))
  assert.equal(loadState(f).version, 2, 'a v1 file is read as v2')
})

test('a file written by the v0 shape (held inside day, no bound) still loads', () => {
  const st = normalize({ version: 1, day: { date: '2026-12-19', count: '1', lastConfirmedAt: 5, held: [{ text: 'x', ts: 1, reason: 'quiet' }], inputTokens: 10, turns: 2, refusedStreak: 0 } } as any)
  assert.deepEqual(st.held, [])
  assert.equal(st.day.count, 0, 'a non-numeric counter is reset, not NaN')
  assert.equal(st.boundTo, undefined)
})

test('rollover resets the day but keeps the circuit and held items', () => {
  const st: PushState = { ...emptyState('2026-12-20'), day: { ...emptyDay('2026-12-20'), count: 6 }, circuitOpenAt: 1, held: [{ text: 'late', ts: 1, reason: 'quiet' }] }
  const nextDay = Date.UTC(2026, 11, 21, 1)
  assert.equal(rollover(st, nextDay, 'UTC'), true)
  assert.equal(st.day.count, 0)
  assert.equal(st.day.date, '2026-12-21')
  assert.equal(st.circuitOpenAt, 1)
  assert.deepEqual(st.held, [{ text: 'late', ts: 1, reason: 'quiet' }])
  assert.equal(rollover(st, nextDay, 'UTC'), false)
  assert.ok(HELD_MAX >= 1)
})
