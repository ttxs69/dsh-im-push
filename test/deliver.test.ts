import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bodyHash, deliver, errorTag, redact } from '../src/deliver.ts'
import { emptyDay, emptyState } from '../src/state.ts'
import type { EventRecord, PushState, SendResultLike } from '../src/types.ts'

function rig(results: SendResultLike[] | (() => Promise<SendResultLike>)) {
  const state: PushState = emptyState('2026-12-20')
  const log: EventRecord[] = []
  const fired: { op: string; text: string }[] = []
  let clock = 1_000_000
  let disposed = false
  const sleeps: { ms: number; wake: () => void }[] = []
  const send = async (op: string, text: string) => {
    fired.push({ op, text })
    const r = typeof results === 'function' ? results() : results.shift()
    if (r === undefined) throw new Error('no more results')
    return r
  }
  const deps = {
    send,
    state,
    now: () => clock,
    emit: (r: EventRecord) => log.push(r),
    sleep: (ms: number) => new Promise<void>((resolve) => sleeps.push({ ms, wake: () => { clock += ms; resolve() } })),
    disposed: () => disposed,
  }
  return { deps, state, log, fired, sleeps, dispose: () => (disposed = true) }
}

const REFUSED_MSG = { status: 'failed', error: 'this chat does not allow active messages' } as SendResultLike
const TOO_LONG_MSG = { status: 'failed', error: 'message content exceeds the platform length limit' } as SendResultLike

test('confirmed records cooldown anchor, dedupe list capped at 10, and resolves after the chain', async () => {
  const r = rig([{ status: 'confirmed' }])
  await deliver(r.deps, 'push:s:1', 'hello')
  assert.equal(r.state.day.count, 1)
  assert.equal(r.state.day.lastConfirmedAt, 1_000_000)
  assert.deepEqual(r.state.day.recent, [{ hash: bodyHash('hello'), ts: 1_000_000 }])
  assert.equal(JSON.stringify(r.state).includes('hello'), false, 'the body is not persisted')
  assert.equal(r.log.at(-1)?.outcome, 'confirmed')
})

test('failed retries once after 60s inside the same promise, then gives up', async () => {
  const r = rig([{ status: 'failed' }, { status: 'failed' }])
  const p = deliver(r.deps, 'push:s:1', 'hello')
  await new Promise((res) => setTimeout(res, 0))
  assert.equal(r.fired.length, 1)
  assert.equal(r.sleeps.length, 1)
  assert.equal(r.sleeps[0].ms, 60_000)
  assert.equal(r.state.day.count, 1)
  r.sleeps[0].wake()
  await p
  assert.equal(r.fired.length, 2)
  assert.equal(r.fired[1].op, 'push:s:1:r1')
  assert.equal(r.state.day.count, 2)
  assert.match(String(r.log.at(-1)?.outcome), /^failed:/)
})

test('too long halves the text on retry; host sentences, not numeric codes, are matched', async () => {
  const r = rig([TOO_LONG_MSG, { status: 'confirmed' }])
  const p = deliver(r.deps, 'push:s:1', 'abcdefgh')
  await new Promise((res) => setTimeout(res, 0))
  assert.equal(r.log.some((l) => l.event === 'retry' && l.reason === 'too-long'), true)
  r.sleeps[0].wake()
  await p
  assert.equal(r.fired[1].text, 'abcd')
})

test('refused twice opens the circuit; uncertain and partial never retry', async () => {
  let opened = 0
  const r = rig([REFUSED_MSG, { status: 'uncertain' }, { status: 'partial' }, { status: 'failed', error: 'the user rejected messages from this bot' }])
  await deliver(r.deps, 'push:s:1', 'a')
  assert.equal(r.state.day.refusedStreak, 1)
  assert.equal(r.state.circuitOpenAt, undefined)
  await deliver(r.deps, 'push:s:2', 'b')
  assert.equal(r.sleeps.length, 0, 'uncertain is not retried')
  await deliver(r.deps, 'push:s:3', 'c')
  assert.equal(r.sleeps.length, 0, 'partial is not retried')
  assert.equal(r.state.day.refusedStreak, 1)
  await deliver({ ...r.deps, onCircuitOpen: () => opened++ }, 'push:s:4', 'd')
  assert.equal(r.state.circuitOpenAt, 1_000_000)
  assert.equal(opened, 1)
  assert.ok(r.log.some((l) => l.event === 'circuit' && l.outcome === 'open'))
})

test('dropped by the host is recorded and never retried', async () => {
  const r = rig([{ status: 'failed', dropped: true, error: 'The publication was dropped before dispatch; no message was sent: quiet' }])
  await deliver(r.deps, 'push:s:1', 'a')
  assert.equal(r.fired.length, 1)
  assert.equal(r.sleeps.length, 0)
  assert.equal(r.state.day.refusedStreak, 0)
  assert.equal(r.log.at(-1)?.outcome, 'dropped')
})

test('a retry scheduled before dispose is not sent after it', async () => {
  const r = rig([{ status: 'failed' }])
  const p = deliver(r.deps, 'push:s:1', 'a')
  await new Promise((res) => setTimeout(res, 0))
  r.dispose()
  r.sleeps[0].wake()
  await p
  assert.equal(r.fired.length, 1)
  assert.match(String(r.log.at(-1)?.outcome), /disposed/)
})

test('thrown send is reject:<code>, counts, and conflict is an error', async () => {
  const r = rig(() => Promise.reject(Object.assign(new Error('x'), { code: 'conflict' })))
  await deliver(r.deps, 'push:s:1', 'a')
  assert.equal(r.state.day.count, 1)
  assert.equal(r.log.at(-1)?.outcome, 'reject:conflict')
  assert.equal(r.log.at(-1)?.level, 'error')
})

test('errorTag and redact hide ids', () => {
  assert.equal(errorTag({ status: 'confirmed' }, undefined), 'confirmed')
  assert.equal(errorTag({ status: 'failed', error: 'boom sk-live-abc' }, undefined), 'failed:failed', 'no host sentence reaches the log')
  assert.equal(errorTag({ status: 'failed', error: 'this chat does not allow active messages' }, undefined), 'failed:refused')
  assert.equal(errorTag(undefined, { code: 'access' }), 'reject:access')
  assert.equal(errorTag(undefined, new Error('x')), 'reject:error')
  assert.equal(redact('user 1234567890123456789 token abcdefabcdefabcdefabcdefabcdef X'), 'user <n> token <id> X')
})

test('a command answer spends no push quota (no count, no cooldown anchor) and keeps its retry', async () => {
  const r = rig([{ status: 'failed', error: 'boom' }, { status: 'confirmed' }])
  const p = deliver({ ...r.deps, command: true }, 'follow-command:m:1', '跟进任务 #1 已关闭')
  await new Promise((res) => setTimeout(res, 0))
  assert.deepEqual([r.fired.length, r.sleeps[0].ms], [1, 60_000], 'the retry chain is the same')
  r.sleeps[0].wake()
  await p
  assert.deepEqual([r.fired.length, r.fired[1].op, r.log.at(-1)?.outcome], [2, 'follow-command:m:1:r1', 'confirmed'])
  assert.deepEqual([r.state.day.count, r.state.day.lastConfirmedAt, r.state.day.recent.length], [0, undefined, 1], 'two attempts, nothing charged; the dedupe list keeps the body hash')
})

test('the 60s retry is gated by the daily limit and the circuit', async () => {
  const state = { day: { count: 6, recent: [], lastConfirmedAt: undefined, refusedStreak: 0 } } as any
  const events: any[] = []
  const sends: string[] = []
  await deliver({ send: async (_id: string, body: string) => { sends.push(body); return { status: 'failed', error: 'boom' } }, state, now: () => 0, emit: (r) => events.push(r), sleep: async () => {}, disposed: () => false, canRetry: () => false }, 'push:a:1', 'x')
  assert.equal(sends.length, 1)
  assert.equal(events.at(-1)?.outcome, 'no-retry:failed:gated')
})

test('a requested answer spends no push quota either, but it anchors the cooldown', async () => {
  const r = rig([{ status: 'confirmed' }])
  await deliver({ ...r.deps, requested: true }, 'follow-create:1:1', '已建好')
  assert.deepEqual([r.state.day.count, r.state.day.lastConfirmedAt, r.state.day.recent.length], [0, 1_000_000, 1])
})
