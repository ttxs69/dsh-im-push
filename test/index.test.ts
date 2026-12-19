import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, chatKey } from '../src/index.ts'

const scheduleText = (id: string) => '[SCHEDULE REMINDER]\nschedule_id_json: "' + id + '"'

function host(t: { after(f: () => void): void }, config: Record<string, unknown>, tasks: any[] = [], beforeApply?: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-home-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  const handlers = new Map<string, (...a: any[]) => void>()
  const sent: { key: string; text: unknown; op?: string }[] = []
  const edits: any[] = []
  let dispose: (() => void) | undefined
  let chatExists = true
  const ctx: any = {
    im: {
      chat: (key: string) => (chatExists && key === 'stub|user:owner' ? { key } : undefined),
      send: async (key: string, content: unknown, options: any) => {
        sent.push({ key, text: content, op: options?.operationId })
        return { status: 'confirmed' }
      },
    },
    get: (n: string) => n === 'schedule' ? {
      list: async () => ({ items: tasks }),
      edit: async (r: any) => { edits.push(r); const ok = tasks.some((x) => x.id === r.id && x.target.create?.agentPreset === 'p'); return ok ? { ...r, status: 'paused' } : { id: r.id, code: 'schedule_not_found' } },
    } : undefined,
    on: (e: string, h: (...a: any[]) => void) => { handlers.set(e, h); return () => handlers.delete(e) },
    effect: (body: () => () => void) => { dispose = body(); return dispose },
    config: { bot: 'stub', ownerOpenId: 'owner', preset: 'p', timeZone: 'UTC', ...config },
  }
  beforeApply?.(home)
  apply(ctx, ctx.config)
  const emit = (e: string, ...a: any[]) => handlers.get(e)?.(...a)
  const log = () => readFileSync(join(home, 'logs', 'im-push.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const state = () => JSON.parse(readFileSync(join(home, 'im-push', 'state.json'), 'utf8'))
  const turn = (id: string, text: string, kind = 'completed', scheduleId?: string) => {
    const s = { id, header: { agentPreset: 'p' } }
    emit('session/event', s, { type: 'turn/start', data: { turn: 1 } })
    if (scheduleId) emit('session/event', s, { type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: scheduleText(scheduleId) }] } })
    emit('session/event', s, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] }, usage: { inputTokens: 500 } } })
    emit('session/event', s, { type: 'turn/end', data: { turn: 1, reason: { kind } } })
  }
  return { ctx, emit, sent, edits, log, state, turn, handlers, dispose: () => dispose?.(), noChat: () => (chatExists = false) }
}

test('effect body takes no argument and returns a disposer; nothing sends before the owner is bound', (t) => {
  const h = host(t, {})
  assert.equal(typeof h.dispose, 'function')
  assert.equal(h.log().at(-1)?.event, 'loaded')
  h.turn('s1', 'first')
  assert.equal(h.sent.length, 0, 'unbound: owner never wrote into the chat')
  assert.equal(h.log().at(-1)?.reason, 'unbound')
  assert.equal(h.state().day.turns, 1)
})

test('after an inbound owner message, a completed turn pushes the plain text with an idempotent operationId', (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: 'stub|user:owner', sender: { id: 'someone-else', self: false } })
  h.turn('s1', 'a')
  assert.equal(h.sent.length, 0)
  h.emit('im/stored', { chat: 'stub|user:owner', sender: { id: 'owner', self: false } })
  assert.equal(h.state().bound, true)
  h.turn('s1', 'HELLO')
  assert.deepEqual(h.sent, [{ key: chatKey('stub', 'owner'), text: 'HELLO', op: 'push:s1:1' }])
  assert.equal(h.state().day.count, 1)
})

test('a missing chat record skips even when bound; a non-completed turn only charges', (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: 'stub|user:owner', sender: { id: 'owner', self: false } })
  h.noChat()
  h.turn('s1', 'a')
  assert.equal(h.log().at(-1)?.reason, 'no-chat')
  h.turn('s2', 'b', 'aborted')
  assert.equal(h.sent.length, 0)
  assert.equal(h.state().day.inputTokens, 1000)
})

test('over budget pauses only schedules that target the preset and logs a miss honestly', async (t) => {
  const h = host(t, { maxTurnsPerDay: 1 }, [{ id: 'sched-1', target: { kind: 'new', create: { agentPreset: 'p' } } }, { id: 'sched-2', target: { kind: 'new', create: { agentPreset: 'other' } } }])
  h.turn('s1', 'a')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(h.edits.map((e) => e.id), ['sched-1'])
  assert.ok(h.log().some((l) => l.event === 'pause' && l.reason === 'paused:budget' && l.op === 'sched-1'))
  assert.ok(h.log().some((l) => l.event === 'budget' && l.reason === 'over'))
  h.dispose()
  assert.equal(h.handlers.size, 0)
})

test('a corrupt state file disables pushing and leaves a trace in the log', (t) => {
  const h2 = host(t, {}, [], (home) => {
    mkdirSync(join(home, 'im-push'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), '{broken')
  })
  assert.equal(h2.handlers.size, 0, 'no listeners registered')
  assert.match(String(h2.log().at(-1)?.reason), /unreadable/)
  assert.equal(h2.log().at(-1)?.level, 'error')
})

test('disposed instance never writes state again', (t) => {
  const h = host(t, {})
  h.dispose()
  const before = readFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), 'utf8')
  h.turn('s1', 'a')
  assert.equal(readFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), 'utf8'), before)
})
