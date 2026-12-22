import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { apply, chatKey } from '../src/index.ts'
import { HELD_MAX } from '../src/state.ts'

const scheduleText = (id: string) => '[SCHEDULE REMINDER]\nschedule_id_json: "' + id + '"'

function host(t: { after(f: () => void): void }, config: Record<string, unknown>, tasks: any[] = [], beforeApply?: (home: string) => void, services: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-home-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  const handlers = new Map<string, (...a: any[]) => void>()
  const sent: { key: string; text: unknown; op?: string; quote?: string }[] = []
  let missAll = false
  let editThrows = false
  const edits: any[] = []
  const creates: any[] = []
  const tools = new Map<string, any>()
  let createFails = false
  let dispose: (() => void) | undefined
  let chatExists = true
  let sendStatus = 'confirmed'
  let sendError: string | undefined
  const ctx: any = {
    im: {
      chat: (key: string) => (chatExists && key === 'stub:1|user:owner' ? { key } : undefined),
      send: async (key: string, content: unknown, options: any) => {
        sent.push({ key, text: content, op: options?.operationId, quote: options?.quote })
        return sendStatus === 'confirmed' ? { status: 'confirmed' } : { status: sendStatus, error: sendError ?? (sendStatus === 'failed' ? 'this chat does not allow active messages' : undefined) }
      },
    },
    get: (n: string) => (services)[n] ?? (n === 'schedule' ? {
      list: async () => ({ items: tasks }),
      create: async (r: any) => {
        creates.push(r)
        if (createFails) throw new Error('boom')
        return { id: 'sched-' + creates.length, title: r.title, prompt: r.prompt, timing: r.timing, target: { kind: 'new_once', sessionId: 'session-' + creates.length, create: r.target.create }, status: 'active' }
      },
      edit: async (r: any) => { edits.push(r); if (editThrows) throw new Error('target Session "x" does not exist'); if (missAll) return { id: r.id, code: 'schedule_not_found' }; const ok = tasks.some((x) => x.id === r.id && ['p', 'im-push-task'].includes(x.target.create?.agentPreset ?? '')); return ok ? { ...r, status: 'paused' } : { id: r.id, code: 'schedule_not_found' } },
    } : undefined),
    tools: { register: (d: any) => { tools.set(d.name, d); return () => tools.delete(d.name) } },
    on: (e: string, h: (...a: any[]) => void) => { handlers.set(e, h); return () => handlers.delete(e) },
    effect: (body: () => () => void) => { dispose = body(); return dispose },
    config: { bot: 'stub:1', ownerOpenId: 'owner', preset: 'p', taskPreset: 'im-push-task', timeZone: 'UTC', ...config },
  }
  beforeApply?.(home)
  const seam = apply(ctx, ctx.config)!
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
  return { ctx, emit, sent, edits, creates, tools, log, state, turn, handlers, seam, dispose: () => dispose?.(), noChat: () => (chatExists = false), sendFails: (s = 'failed') => (sendStatus = s), sendFailsWith: (error: string) => (sendError = error), missEdits: () => (missAll = true), throwEdits: () => (editThrows = true), failCreate: () => (createFails = true) }
}

test('effect body takes no argument and returns a disposer; nothing sends before the owner is bound', (t) => {
  const h = host(t, {})
  assert.equal(typeof h.dispose, 'function')
  assert.equal(h.log().at(-1)?.event, 'loaded')
  h.turn('s1', 'first')
  assert.equal(h.sent.length, 0, 'unbound: owner never wrote into the chat')
  assert.equal(h.log().at(-2)?.reason, 'unbound')
  assert.equal(h.log().at(-1)?.event, 'hint', 'one hint, no openid in it')
  assert.equal(JSON.stringify(h.log()).includes('user:owner'), false, 'the chat key never reaches the log')
  assert.equal(h.state().day.turns, 1)
})

test('after an inbound owner message, a completed turn pushes the plain text with an idempotent operationId', (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'someone-else', self: false } })
  h.turn('s1', 'a')
  assert.equal(h.sent.length, 0)
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  assert.equal(h.state().boundTo, 'stub:1|user:owner')
  h.turn('s1', 'HELLO')
  assert.deepEqual(h.sent.map((s: any) => [s.key, s.text, s.op]), [[chatKey('stub:1', 'owner'), 'HELLO', 'push:s1:1']])
  assert.equal(typeof h.sent[0]?.quote, 'string', 'sent as a passive reply to the owner message')
  assert.equal(h.state().day.count, 1)
})

test('binding is to the configured recipient: a second push inside cooldown is held', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  h.turn('s1', 'a')
  assert.equal(h.sent.length, 1)
  await new Promise((r) => setTimeout(r, 10))
  h.turn('s2', 'b')
  assert.equal(h.sent.length, 1, 'cooldown holds the second one')
  assert.deepEqual([h.log().at(-1)?.event, h.log().at(-1)?.reason], ['hold', 'cooldown'])
  assert.equal(h.sent.length, 1)
})

test('a turn the owner\'s own message opened is sent inside the cooldown; a later turn of the same session without a new message is still held', async (t) => {
  const h = host(t, {})
  ownerOpens(h, 's1', '盯着 CI')
  endTurn(h, 's1', 'first push')
  await new Promise((r) => setTimeout(r, 10))
  ownerOpens(h, 's1', '都取消吧')
  endTurn(h, 's1', '都关了')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual([h.sent.length, h.sent.at(-1)?.text], [2, '都关了'], 'the answer to the owner goes out although the first push is seconds old')
  assert.equal(h.log().some((l: any) => l.event === 'hold' && l.reason === 'cooldown'), false)
  // The same session, a new turn nobody asked for: back under the cooldown.
  h.turn('s1', 'still here')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual([h.sent.length, h.log().at(-1)?.event, h.log().at(-1)?.reason], [2, 'hold', 'cooldown'])
})

/** The owner's message opens a turn on the session: the IM message is remembered inside that turn, so its end text is the answer they asked for. */
const ownerOpens = (h: ReturnType<typeof host>, sessionId: string, text: string) => {
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random(), text })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'turn/start', data: { turn: 1 } })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'user/message', data: { source: { kind: 'im' }, content: [{ type: 'text', text: '<im-chat key="stub:1|user:owner" source="stub" type="direct" />\n<im-message>' + text + '</im-message>' }] } })
}
/** The turn's end text, as a completed turn with a usage block. */
const endTurn = (h: ReturnType<typeof host>, sessionId: string, text: string) => {
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] }, usage: { inputTokens: 500 } } })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
}
test('circuit close resumes the tasks the circuit paused', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [{ id: 'sched-1', target: { kind: 'new_once', create: { agentPreset: 'p' } } }, { id: 'sched-2', target: { kind: 'session', sessionId: 'nope' } }])
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  h.sent.length = 0
  h.dispose()
  const h2 = host(t, { cooldownMinutes: 0 }, [{ id: 'sched-1', target: { kind: 'new_once', create: { agentPreset: 'p' } } }], (home) => {
    mkdirSync(join(home, 'im-push'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: '2026-12-20', count: 0, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 }, held: [], circuitOpenAt: Date.now(), paused: { budget: [], circuit: ['sched-1'] }, sessions: [] }))
  })
  h2.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(h2.edits, [{ id: 'sched-1', action: 'update', patch: { active: true } }])
  assert.ok(h2.log().some((l) => l.event === 'resume' && l.reason === 'resumed:circuit'))
  assert.equal(h2.state().paused.circuit.length, 0)
})

test('over budget pauses new_once and known session targets of the preset', async (t) => {
  const h = host(t, { maxTurnsPerDay: 1 }, [
    { id: 'a', target: { kind: 'new', create: { agentPreset: 'p' } } },
    { id: 'b', target: { kind: 'new_once', create: { agentPreset: 'p' } } },
    { id: 'c', target: { kind: 'session', sessionId: 's1' } },
    { id: 'e', target: { kind: 'new_once', create: { agentPreset: 'im-push-task' } } },
    { id: 'd', target: { kind: 'session', sessionId: 'stranger' } },
  ])
  h.turn('s1', 'the paid turn goes out even though it hits the cap', 'completed', 'schedule-x')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(h.edits.map((e) => e.id).sort(), ['a', 'b', 'c', 'e'], 'the task preset (job sessions) is paused with the dispatch preset')
  assert.equal(h.sent.length, 0, 'unbound')
  assert.ok(h.log().some((l) => l.event === 'skip' && l.reason === 'unbound'))
})

test('a missing chat record skips even when bound; a non-completed turn only charges', (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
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
  assert.equal(h.sent.length, 0, 'unbound: nothing is sent')
  assert.ok(h.log().some((l) => l.event === 'budget' && l.reason === 'over'))
  h.turn('s2', 'b')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.edits.length, 2, 'every over-budget turn scans again: a schedule created while paused is caught too')
  assert.deepEqual(h.state().paused.budget, ['sched-1'], 'the same task is not recorded twice')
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

test('a state file held by another live process is refused', (t) => {
  const h = host(t, {})
  h.dispose()
  // Same pid does not count as another holder; fake one with the parent process.
  const s = h.state()
  s.holder = { pid: process.ppid, startedAt: 0 }
  writeFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), JSON.stringify(s))
  const handlers = new Map<string, (...a: any[]) => void>()
  const ctx: any = { ...h.ctx, on: (e: string, f: (...a: any[]) => void) => { handlers.set(e, f); return () => {} }, effect: (body: () => () => void) => body() }
  apply(ctx, ctx.config)
  assert.equal(handlers.size, 0, 'nothing registered')
  const last = h.log().at(-1)!
  assert.equal(last.event, 'error')
  assert.match(String(last.reason), /another im-push instance/)
})

test('a corrupt state file is refused without echoing its content', (t) => {
  const h = host(t, {})
  h.dispose()
  const before = h.log().length
  // A corrupt file whose body looks like a secret must not echo it.
  writeFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), '{"BODYSECRET_7788": 1}')
  const handlers = new Map<string, (...a: any[]) => void>()
  const ctx: any = { ...h.ctx, on: (e: string, f: (...a: any[]) => void) => { handlers.set(e, f); return () => handlers.delete(e) }, effect: (body: () => () => void) => body() }
  apply(ctx, ctx.config)
  assert.equal(handlers.size, 0, 'nothing registered')
  const last = h.log().at(-1)!
  assert.equal(last.event, 'error')
  assert.ok(String(last.reason).startsWith('state file unreadable'))
  assert.equal(JSON.stringify(h.log()).includes('BODYSECRET'), false)
  assert.ok(h.log().length > before)
})

test('a turn that started before a reload is reported, not dropped silently', (t) => {
  const h = host(t, {})
  h.emit('session/event', { id: 's9', header: { agentPreset: 'p' } }, { type: 'assistant/message', data: { step: 1, message: { content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 10 } } })
  h.emit('session/event', { id: 's9', header: { agentPreset: 'p' } }, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  const last = h.log().at(-1)!
  assert.equal(last.event, 'skip')
  assert.equal(last.reason, 'untracked-turn')
  assert.equal(last.turn, 4)
})

test('a stale 0644 tmp file does not leak into the state file mode', (t) => {
  const h = host(t, {})
  h.dispose()
  const file = join(process.env.DSH_HOME!, 'im-push', 'state.json')
  writeFileSync(file + '.' + process.pid + '.tmp', '{}', { mode: 0o644 })
  const ctx: any = { ...h.ctx, on: () => () => {}, effect: (body: () => () => void) => body() }
  apply(ctx, ctx.config)
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('held content survives a failed digest; an owner message releases it as a passive reply', async (t) => {
  const h = host(t, { quietHours: '00:00-23:59' })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  h.turn('s1', 'held one', 'completed', 'sched-1')
  assert.equal(h.sent.length, 0, 'quiet: held')
  assert.equal(h.state().held.length, 1)
  h.sendFails('failed')
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.sent.length, 1, 'inbound inside the passive window forces the digest out')
  assert.equal(h.state().held.length, 1, 'a failed digest puts the items back')
  assert.ok(h.log().some((l: any) => l.event === 'digest-dropped'))
  h.sendFails('uncertain')
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.state().held.length, 1, 'uncertain is not retried either')
})

test('a spent push limit blocks the check timer itself: no script run, no wake', async (t) => {
  const h = host(t, { dailyLimit: 1, quietHours: '00:00-00:01' }, [], (home) => {
    mkdirSync(join(home, 'im-push', 'checks'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: '2026-12-20', count: 1, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 }, held: [], paused: { budget: [], circuit: [] }, sessions: [], scanned: { budget: '', circuit: '' } }))
    writeFileSync(join(home, 'im-push', 'jobs.json'), JSON.stringify({ version: 1, nextN: 4, jobs: [{ n: 3, status: 'active', origin: { chat: 'stub:1|user:owner', messageKey: 'm-3', text: 'x', at: 0 }, watch: 'w', check: { kind: 'script', path: 'never-runs.sh' }, everyMinutes: 5, end: { kind: 'result' }, createdAt: 0, sessionId: 's3', nextCheckAt: Date.now() - 1_000 }] }))
    writeFileSync(join(home, 'im-push', 'checks', 'never-runs.sh'), '#!/bin/sh\necho ran\n', { mode: 0o755 })
  })
  const dir = join(process.env.DSH_HOME!, 'im-push')
  await new Promise((r) => setTimeout(r, 300))
  const jobs = JSON.parse(readFileSync(join(dir, 'jobs.json'), 'utf8')).jobs
  assert.equal(jobs[0].baseline, undefined, 'the script never ran while the push limit was spent')
  assert.ok(h.log().some((l: any) => l.event === 'follow-check' && l.reason === 'skipped:limit'), 'skipped:limit is logged: ' + JSON.stringify(h.log().map((l: any) => l.event + (l.reason ? ':' + String(l.reason).slice(0, 60) : ''))))
  assert.equal(h.log().filter((l: any) => l.event === 'follow-check').length, 1, 'one line, not one per spin')
})
test('when held is full the oldest item is dropped and the newest kept', (t) => {
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 0 })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  for (let i = 1; i <= HELD_MAX + 1; i++) h.turn('s' + i, 'held ' + i, 'completed', 'sched-' + i)
  const held = h.state().held
  assert.equal(held.length, HELD_MAX)
  assert.equal(held.at(-1).text, 'held ' + (HELD_MAX + 1))
  assert.ok(h.log().some((l: any) => l.event === 'skip' && l.reason === 'held-dropped'))
})

test('a resume the host does not apply keeps the id for the next attempt', async (t) => {
  const h = host(t, {})
  h.dispose()
  writeFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: '2026-12-20', count: 0, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 }, held: [], circuitOpenAt: Date.now(), paused: { budget: [], circuit: ['sched-gone'] }, sessions: [], scanned: { budget: '', circuit: '' } }))
  const handlers = new Map<string, (...a: any[]) => void>()
  const edits: any[] = []
  const ctx: any = { ...h.ctx, on: (e: string, f: (...a: any[]) => void) => { handlers.set(e, f); return () => {} }, effect: (body: () => () => void) => body(), get: () => ({ edit: async (r: any) => { edits.push(r); return { id: r.id, code: 'schedule_not_found' } }, list: async () => ({ items: [] }) }) }
  apply(ctx, ctx.config)
  handlers.get('im/stored')!({ chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(edits[0]?.patch?.active, true)
  const st = JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), 'utf8'))
  assert.deepEqual(st.paused.circuit, ['sched-gone'], 'a missed resume is not forgotten')
  assert.ok(h.log().some((l: any) => l.event === 'loaded' && /circuit=open/.test(l.reason)))
})

test('a digest in flight at dispose is written back to the state file', async (t) => {
  const h = host(t, { quietHours: '00:00-23:59' })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  h.turn('s1', 'held one', 'completed', 'sched-1')
  h.ctx.im.send = () => new Promise(() => {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  await new Promise((r) => setTimeout(r, 10))
  h.dispose()
  assert.equal(h.state().held.length, 1, 'the disposer writes the in-flight items back')
})

test('a send inside the passive window quotes the owner message; later it is an active message', async (t) => {
  const h = host(t, { cooldownMinutes: 0 })
  h.emit('im/stored', { key: 'm-1', chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false } })
  h.turn('s1', 'one', 'completed', 'sched-1')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.sent[0]?.quote, 'm-1')
  // Two hours later the window is gone
  const s = h.state()
  s.inbound!.at = Date.now() - 2 * 60 * 60_000
  writeFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), JSON.stringify(s))
  h.dispose()
  const ctx: any = { ...h.ctx, on: () => () => {}, effect: (body: () => () => void) => body() }
  apply(ctx, ctx.config)
  h.sent.length = 0
  h.turn('s2', 'two', 'completed', 'sched-2')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.sent[0]?.quote, undefined)
})

test('two refusals open the circuit and pause every schedule of the preset', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [{ id: 'sched-1', target: { kind: 'new', create: { agentPreset: 'p' } } }])
  h.emit('im/stored', { key: 'm-1', chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false } })
  h.sendFails('failed')
  h.turn('s1', 'one', 'completed', 'sched-1')
  await new Promise((r) => setTimeout(r, 50))
  h.turn('s2', 'two', 'completed', 'sched-2')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(h.sent.length, 2)
  assert.notEqual(h.state().circuitOpenAt, undefined)
  assert.deepEqual(h.edits.map((e) => [e.id, e.patch.active]), [['sched-1', false]])
  assert.deepEqual(h.state().paused.circuit, ['sched-1'])
  h.turn('s3', 'three', 'completed', 'sched-3')
  assert.equal(h.sent.length, 2, 'circuit open: nothing is tried')
  assert.equal(h.log().at(-1)?.reason, 'circuit')
})

test('an edit the host rejects or throws on is reported and does not crash; a missed resume keeps the id', async (t) => {
  const h = host(t, { maxTurnsPerDay: 1 }, [{ id: 'sched-1', target: { kind: 'new', create: { agentPreset: 'p' } } }])
  h.emit('im/stored', { key: 'm-1', chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false } })
  h.missEdits()
  h.turn('s1', 'a')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(h.edits.map((e) => e.id), ['sched-1'])
  assert.ok(h.log().some((l: any) => l.event === 'pause' && l.reason === 'edit-miss:schedule_not_found'))
  assert.deepEqual(h.state().paused.budget, [], 'a task the host did not pause is not ours to resume')
  // Resume path with a throwing edit (archived session): caught, logged, id kept.
  const s = h.state()
  s.paused.circuit = ['sched-9']
  s.circuitOpenAt = Date.now()
  h.dispose()
  writeFileSync(join(process.env.DSH_HOME!, 'im-push', 'state.json'), JSON.stringify(s))
  const handlers = new Map<string, (...a: any[]) => void>()
  const ctx: any = { ...h.ctx, on: (e: string, f: (...a: any[]) => void) => { handlers.set(e, f); return () => {} }, effect: (body: () => () => void) => body() }
  apply(ctx, ctx.config)
  h.throwEdits()
  handlers.get('im/stored')!({ key: 'm-2', chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false } })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(h.log().some((l: any) => l.event === 'resume' && String(l.reason).startsWith('edit-failed')))
  assert.deepEqual(h.state().paused.circuit, ['sched-9'])
})

const ownerSays = (h: ReturnType<typeof host>) => h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })

/** A v2 row of a model check with its session; extra overrides fields. */
const row = (n: number, extra: Record<string, unknown> = {}) => ({
  n, status: 'active', origin: { chat: 'stub:1|user:owner', messageKey: 'm-' + n, text: 'w', at: 1 }, watch: 'w', goal: 'g',
  check: { kind: 'model', question: 'q' }, notify: { rules: [{ text: 'CI 红了' }] }, firstReport: { status: 'delivered', attempts: 1 },
  pushes: { date: new Date().toISOString().slice(0, 10), count: 0 }, everyMinutes: 30, end: { kind: 'result' }, sessionId: 'job-' + n, nextCheckAt: Date.now() + 3_600_000, ...extra,
})
const writeJobs = (home: string, jobs: unknown[], nextN = jobs.length + 1) => {
  mkdirSync(join(home, 'im-push'), { recursive: true })
  writeFileSync(join(home, 'im-push', 'jobs.json'), JSON.stringify({ version: 2, nextN, jobs }))
}
const jobRow = (h: ReturnType<typeof host>, n: number) => JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'im-push', 'jobs.json'), 'utf8')).jobs.find((j: any) => j.n === n)
const scriptCheck = { kind: 'script', path: 'job-1.run', sha256: 'x', interpreter: '/bin/sh' }

test('a session-less active row is a job that has not been woken yet: it stays, script and all', (t) => {
  const h = host(t, {}, [], (home) => {
    writeJobs(home, [row(1, { sessionId: undefined, nextCheckAt: undefined }), row(2)], 3)
    mkdirSync(join(home, 'im-push', 'checks'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'checks', 'job-1.run'), '#!/bin/sh\n', { mode: 0o700 })
  })
  assert.deepEqual([jobRow(h, 1).status, jobRow(h, 1).sessionId, jobRow(h, 2).status], ['active', undefined, 'active'])
  assert.equal(h.log().some((l: any) => l.event === 'follow-drop'), false)
  assert.ok(statSync(join(process.env.DSH_HOME!, 'im-push', 'checks', 'job-1.run')))
})

test('a refused follow_report fails the wake: the baseline comes back and the job backs off', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { baseline: 'aaaa', check: scriptCheck, everyMinutes: 5 })]))
  ownerSays(h)
  h.seam.wake(1)
  const tool = h.tools.get('follow_report')!
  const refused = await tool.execute({ n: 1, rule: 0, text: 'x' }, { agent: { session: { id: 'job-1' } } })
  assert.equal(refused.ok, false, 'rule 0 is out of range before anything is sent')
  h.turn('job-1', 'CI is red, go look', 'completed', 'sched-wake')
  assert.equal(h.sent.length, 0, 'a refused report pushes nothing')
  const r1 = jobRow(h, 1)
  assert.equal(r1.pendingWake, undefined)
  assert.equal(r1.baseline, 'aaaa', 'the previous baseline is back so the change is seen again')
  assert.equal(r1.failures, 1)
  assert.equal(r1.status, 'active')
  assert.ok(r1.nextCheckAt > Date.now(), 'backed off')
  const wake = h.log().find((l: any) => l.event === 'follow-wake' && l.outcome === 'failed')
  assert.deepEqual([wake.reason, wake.job, wake.session], ['tool-rejected:rule-range', 1, 'job-1'])
})

test('invariant 1: job session text never reaches the owner without follow_report', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { baseline: 'aaaa', check: scriptCheck, everyMinutes: 5 })]))
  ownerSays(h)
  h.seam.wake(1)
  h.turn('job-1', 'CI is red, go look', 'completed', 'sched-wake')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.sent.length, 0)
})

test('非句号文本的沉默轮消费唤醒且不重复唤醒', (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { baseline: 'aaaa', check: scriptCheck, everyMinutes: 5 })]))
  ownerSays(h)
  h.seam.wake(1)
  h.turn('job-1', '看过了，构建日志里的报错是 flaky，不用报。' + 'x'.repeat(100), 'completed', 'sched-wake')
  const j = jobRow(h, 1)
  assert.equal(j.pendingWake, undefined, 'the wake is consumed')
  assert.equal(j.failures, undefined, 'silence is not a failure')
  assert.equal(j.baseline, 'aaaa', 'the wake seam leaves the baseline alone; a silent wake does not touch it either (a failed one would restore prevBaseline)')
  const silent = h.log().find((l: any) => l.event === 'follow-wake' && l.outcome === 'silent')
  assert.deepEqual([silent.job, silent.text.length, h.sent.length], [1, 60, 0])
  assert.equal(h.log().filter((l: any) => l.event === 'follow-wake' && l.outcome === 'failed').length, 0)
})

test('a bare full stop is silence too, and reportCalled stays false', (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { baseline: 'aaaa', check: scriptCheck, everyMinutes: 5 })]))
  ownerSays(h)
  h.seam.wake(1)
  h.turn('job-1', '.', 'completed', 'sched-wake')
  assert.equal(jobRow(h, 1).failures, undefined, 'silence is not a failure')
  assert.equal(h.log().filter((l: any) => l.event === 'follow-wake' && l.outcome === 'silent').length, 1)
  assert.notEqual(jobRow(h, 1).reportCalled, true)
})

test('空轮仍失败退避', (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { baseline: 'aaaa', check: scriptCheck, everyMinutes: 5 })]))
  ownerSays(h)
  h.seam.wake(1)
  h.turn('job-1', '', 'completed', 'sched-wake')
  const j = jobRow(h, 1)
  assert.deepEqual([j.pendingWake, j.baseline, j.failures, j.status], [undefined, 'aaaa', 1, 'active'])
  assert.ok(j.nextCheckAt > Date.now(), 'backed off')
  assert.equal(h.log().find((l: any) => l.event === 'follow-wake' && l.outcome === 'failed')?.reason, 'no-output')
  assert.equal(h.log().filter((l: any) => l.event === 'follow-wake' && l.outcome === 'silent').length, 0)
})


test('a model check backs off at most 2 × its interval after a failed wake', (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1, { failures: 9 })]))
  ownerSays(h)
  h.seam.wake(1)
  const before = Date.now()
  h.turn('job-1', 'not quiet', 'completed', 'sched-wake')
  assert.ok(Math.abs(jobRow(h, 1).nextCheckAt - (before + 2 * 30 * 60_000)) < 1_000, 'two intervals, not the doubled backoff of ten failures')
})

test('a wake turn that ends in a full stop clears the wake and pushes nothing; a later job turn is follow-not-wake', (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1)]))
  ownerSays(h)
  h.seam.wake(1)
  h.turn('job-1', '.', 'completed', 'sched-wake')
  assert.equal(jobRow(h, 1).pendingWake, undefined)
  assert.equal(jobRow(h, 1).failures, undefined, 'silence is not a failure')
  h.turn('job-1', 'text with no wake owed', 'completed', 'sched-x')
  assert.equal(h.sent.length, 0)
  assert.deepEqual([h.log().at(-1)?.event, h.log().at(-1)?.reason, h.log().at(-1)?.job], ['skip', 'follow-not-wake', 1])
})

/** w2-tools lands follow_report and the first-report tick; until then these two sit out. */
/** t.skip does not stop the test: callers return when this is undefined. */
const needsW2 = (h: ReturnType<typeof host>, t: { skip(reason: string): void }) => {
  if (!h.tools.has('follow_report')) {
    t.skip('TODO(w2-tools): follow_report not registered yet')
    return undefined
  }
  return h.tools.get('follow_report')
}

test('follow_report on a failed send retries once under the same op and a report arrives at most once', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { end: { kind: 'count', max: 5, done: 0 }, pendingWake: { at: Date.now(), reason: 'changed' } })]))
  const tool = h.tools.get('follow_report')!
  ownerSays(h)
  h.sendFails('failed')
  h.sendFailsWith('network down')
  const pending = tool.execute({ n: 1, rule: 1, text: 'CI 红了' }, { agent: { session: { id: 'job-1' } } })
  await sleep(50)
  assert.equal(h.sent.length, 1, 'one attempt, then the 60s wait')
  const retry = h.log().find((l: any) => l.event === 'retry')
  assert.deepEqual([retry.reason, retry.op], ['failed', h.sent[0].op], 'the retry is announced for the same op')
  assert.equal(jobRow(h, 1).pushes.count, 0, 'nothing is counted while the chain is open')
  h.sendFails('confirmed')
  h.seam.skipWaits()
  assert.equal((await pending).ok, true)
  assert.deepEqual(h.sent.map((s: any) => s.text), ['#1 CI 红了', '#1 CI 红了'], 'a second attempt only after the first failed, with the same body')
  assert.equal(h.sent[1].op, h.sent[0].op + ':r1', 'the retry carries its own id, derived from the first')
  assert.equal(jobRow(h, 1).pushes.count, 1, 'counted once')
  // Both attempts fail: two sends in all, then the chain gives up and nothing is counted.
  h.sendFails('failed')
  h.sendFailsWith('network down')
  const row1 = jobRow(h, 1)
  row1.pendingWake = { at: 1, reason: 'changed' }
  writeJobs(process.env.DSH_HOME!, [row1], 2)
  h.seam.wake(1)
  const again = tool.execute({ n: 1, rule: 1, text: 'CI 还是红的' }, { agent: { session: { id: 'job-1' } } })
  await sleep(50)
  h.seam.skipWaits()
  assert.equal((await again).ok, true)
  assert.equal(h.sent.length, 4, 'one report, at most two attempts')
  assert.deepEqual([jobRow(h, 1).pushes.count, jobRow(h, 1).status], [1, 'active'])
})

test('a rule report is committed only once the send settled; nothing is counted or closed before', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => writeJobs(home, [row(1, { end: { kind: 'count', max: 5, done: 0 }, pendingWake: { at: Date.now(), reason: 'changed' } })]))
  const tool = needsW2(h, t)
  if (!tool) return
  ownerSays(h)
  const call = () => tool.execute({ n: 1, rule: 1, text: 'CI 连续红了 3 次' }, { agent: { session: { id: 'job-1' } } })
  h.sendFails('failed')
  const firstCall = await call()
  assert.equal(firstCall.ok, true, 'handed to the send chain: ' + JSON.stringify(firstCall))
  await new Promise((r) => setTimeout(r, 700))
  let r1 = jobRow(h, 1)
  assert.deepEqual([r1.status, r1.pushes.count], ['active', 0], 'a send that did not reach the chat commits nothing')
  assert.ok(h.log().some((l: any) => l.event === 'follow-report' && l.outcome === 'failed' && l.job === 1))
  assert.ok(h.sent.every((s: any) => String(s.op).startsWith('follow-report:1:')), 'op is unique per report')
  const twice = await call()
  assert.equal(twice.ok, false, 'the same wake reports once: ' + JSON.stringify(twice))
  h.seam.wake(1)
  h.sendFails('confirmed')
  assert.equal((await call()).ok, true)
  await new Promise((r) => setTimeout(r, 50))
  r1 = jobRow(h, 1)
  assert.deepEqual([r1.status, r1.pushes.count, r1.end.done], ['active', 1, 1])
  assert.equal(h.sent.at(-1)?.text, '#1 CI 连续红了 3 次', 'no rule suffix (§2.2)')
  assert.ok(h.log().some((l: any) => l.event === 'follow-report' && l.op === 'rule=1'), 'the rule is in the event log')
  h.turn('job-1', 'and here is my long final answer', 'completed', 'sched-wake')
  assert.equal(h.sent.length, 2)
  assert.ok(h.log().some((l: any) => l.event === 'skip' && l.reason === 'follow-tool-reported' && l.job === 1))
  assert.equal(jobRow(h, 1).pendingWake, undefined)
  const row1 = jobRow(h, 1)
  row1.pendingWake = { at: 1, reason: 'changed', prevBaseline: 'bbbb' }
  writeJobs(process.env.DSH_HOME!, [row1], 2)
  h.seam.wake(1)
  h.seam.wake(1)
  assert.equal((await tool.execute({ n: 1, rule: 0, text: 'x' }, { agent: { session: { id: 'job-1' } } })).ok, false, 'rule 0 is out of range: rules are 1-based')
  h.turn('job-1', 'ok then', 'completed', 'sched-wake')
  const failed = h.log().filter((l: any) => l.event === 'follow-wake' && l.outcome === 'failed').at(-1)
  assert.match(String(failed.reason), /^tool-rejected:rule-range/)
  assert.equal(jobRow(h, 1).pendingWake, undefined)
})

// ---- review fixes ----

test('a model wake turn that answers keeps its text as lastAnswer for the next prompt; a quiet turn writes nothing', (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2)]))
  ownerSays(h)
  h.seam.wake(1)
  h.seam.wake(2)
  h.turn('job-1', 'CI 还是红的，main 上两个用例挂了', 'completed', 'sched-wake')
  const a = jobRow(h, 1).lastAnswer
  assert.deepEqual([typeof a?.at, a?.text], ['number', 'CI 还是红的，main 上两个用例挂了'])
  h.turn('job-2', '.', 'completed', 'sched-wake')
  assert.equal(jobRow(h, 2).lastAnswer, undefined)
})

test('a new day logs one follow-check line per job with what yesterday cost, then forgets the day', async (t) => {
  const h = host(t, {}, [], (home) => {
    mkdirSync(join(home, 'im-push'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: '2000-01-01' }, held: [], paused: { budget: [], circuit: [] }, sessions: [] }))
    writeJobs(home, [row(1, { day: { date: '2000-01-01', checks: 3, changed: 1, failed: 2 } }), row(2), row(3, { status: 'closed', day: { date: '2000-01-01', checks: 9, changed: 0, failed: 0 } })], 4)
  })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-x', text: '早' })
  await new Promise((r) => setTimeout(r, 20))
  const days = h.log().filter((l: any) => l.event === 'follow-check')
  assert.deepEqual(days.map((l: any) => [l.job, l.reason]), [[1, 'day checks=3 changed=1 failed=2']])
  assert.ok(h.log().some((l: any) => l.event === 'rollover'))
  assert.equal(jobRow(h, 1).day, undefined)
})

test('follow_create tells the owner itself in one message: what is watched, what the first check said, how to stop; no session, no turn', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  const readEvents = async () => [{ type: 'user/message', data: { source: { kind: 'im' }, content: [{ type: 'text', text: '<im-chat key="stub:1|user:owner" source="stub" type="direct" />\n<im-message>盯一下 CI</im-message>' }] } }]
  const out = await h.tools.get('follow_create')!.execute({ watch: 'CI', goal: 'CI 绿', check: { kind: 'model', question: 'CI 红了吗' }, everyMinutes: 30, notify: { rules: [{ text: 'CI 连续红了 3 次' }] }, end: { kind: 'result' } }, { agent: { session: { id: 's1', header: { cwd: '/tmp/wd' }, readEvents } } })
  assert.equal(out.text, '已告知用户，不要再复述')
  const c = h.sent.at(-1)!
  assert.equal(h.log().find((l: any) => l.event === 'follow-create' && l.outcome === 'ok')?.proof, 'log', 'no live record: the session log proved the owner, and the event says so')
  assert.ok(String(c.op).startsWith('follow-create:1:'), 'its own operation id, not a push of the first report')
  assert.deepEqual([c.key, c.quote], ['stub:1|user:owner', 'm-1'], 'a passive reply to the request')
  assert.deepEqual(String(c.text).split('\n'), ['在盯：CI，每 30 分钟看一次', '现在：还没有可报的', '有动静会以「#1」开头发你。不想盯了发 /follow stop 1'], '§2.1 read-back')
  assert.equal(h.creates.length, 0, 'no session is made at create time: the first wake makes it')
  assert.equal(jobRow(h, 1).sessionId, undefined)
})

const endsByItself = async (t: Parameters<typeof host>[0], extra: Record<string, unknown>, waitMs = 0) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1, { pendingWake: { at: Date.now(), reason: 'changed' }, ...extra })]))
  ownerSays(h)
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs))
  } else {
    h.turn('job-1', '。')
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(jobRow(h, 1).status, 'closed', JSON.stringify(h.log().slice(-2)))
  return [h.sent.at(-1)?.text, h.log().filter((l: any) => l.event === 'follow-close').map((l: any) => l.reason)] as const
}
test('a job that ends by itself names the reason: pushed N times, reached the date, or never produced a result', { timeout: 5_000 }, async (t) => {
  assert.deepEqual(await endsByItself(t, { end: { kind: 'count', max: 3, done: 3 } }), ['#1 已推满 3 次，停止盯：w', ['exhausted:silent']])
})
test('reaching the until time ends the job at the next tick; the message carries the time', { timeout: 5_000 }, async (t) => {
  const untilAt = new Date(Date.now() + 800)
  const stamp = `${Number(untilAt.toISOString().slice(5, 7))}/${Number(untilAt.toISOString().slice(8, 10))} ${untilAt.toISOString().slice(11, 16)}`
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1, { end: { kind: 'until', at: untilAt.getTime() }, nextCheckAt: Date.now() + 1_200 })]))
  ownerSays(h)
  await new Promise((r) => setTimeout(r, 2_500))
  assert.equal(jobRow(h, 1).status, 'closed', JSON.stringify(h.log().slice(-3)))
  assert.deepEqual([h.sent.at(-1)?.text, [...new Set(h.log().filter((l: any) => l.event === 'follow-close').map((l: any) => l.reason))]], [`#1 到了 ${stamp}，停止盯：w`, ['until']], JSON.stringify(h.log().slice(-6)))
})
test('a result job ends with the report itself; the push carries no rule suffix', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1, { pendingWake: { at: Date.now(), reason: 'changed' } })]))
  ownerSays(h)
  const out = await h.tools.get('follow_report')!.execute({ n: 1, rule: 1, text: 'CI 连续红了 3 次' }, { agent: { session: { id: 'job-1' } } })
  assert.equal(out.ok, true, JSON.stringify(out))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(jobRow(h, 1).status, 'reported')
  assert.equal(h.sent.at(-1)?.text, '#1 CI 连续红了 3 次', 'the rule is the event log\'s, not the message\'s')
})

test("a self-ended job notice waits for the digest when the day quota is gone", async (t) => {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format(new Date())
  const h = host(t, {}, [], (home) => {
    writeJobs(home, [row(1, { pendingWake: { at: Date.now(), reason: 'changed' }, end: { kind: 'count', max: 3, done: 3 } })])
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date, count: 6, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 }, held: [], paused: { budget: [], circuit: [] }, sessions: [], scanned: { budget: '', circuit: '' } }))
  })
  ownerSays(h)
  h.turn('job-1', '。')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(jobRow(h, 1).status, 'closed')
  assert.equal(h.sent.filter((s: any) => s.text.startsWith('#1')).length, 0, 'nothing sent past the limit')
  assert.ok(h.state().held.some((item: any) => item.text.startsWith('#1')), 'the notice is held for the digest')
})

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Polls until the condition holds; asserts it did within the budget. */
const until = async (what: string, cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await sleep(25)
  assert.ok(cond(), what)
}

test('an unknown taskPreset is detected at load through the preset registry and the job session is created with the dispatch preset', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], (home) => {
    writeJobs(home, [row(1, { baseline: 'aaaa', sessionId: undefined, scheduleId: undefined, check: { ...scriptCheck, sha256: sha256('#!/bin/sh\necho hi\n') }, everyMinutes: 5, nextCheckAt: Date.now() - 1 })])
    mkdirSync(join(home, 'im-push', 'checks'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'checks', 'job-1.run'), '#!/bin/sh\necho hi\n', { mode: 0o700 })
  }, { agentPresets: { resolve: async () => { throw Object.assign(new Error('Unknown agent preset: im-push-task'), { code: 'agent-preset/not-found' }) } } })
  await sleep(20)
  assert.ok(h.log().some((l: any) => l.event === 'error' && String(l.reason).startsWith('task-preset-missing: im-push-task')), 'logged at apply: ' + JSON.stringify(h.log().map((l: any) => l.event)))
  ownerSays(h)
  await until('the check ran and the wake session was created', () => h.creates.length > 0)
  assert.deepEqual(h.creates.map((c: any) => c.target.create.agentPreset), ['p'], JSON.stringify(h.log().map((l: any) => l.event + ':' + String(l.reason ?? l.outcome ?? ''))) + JSON.stringify(jobRow(h, 1)) + JSON.stringify(h.state().boundTo) + 'the wake session is created with preset, not with the missing taskPreset')
  assert.equal(jobRow(h, 1).sessionId, 'session-1')
  assert.equal(h.log().filter((l: any) => l.reason?.startsWith('task-preset-missing')).length, 1, 'not logged again')
})

test('a known taskPreset is used as is; a registry that fails otherwise is an error, not a fallback', async (t) => {
  const ok = host(t, {}, [], undefined, { agentPresets: { resolve: async () => ({ id: 'im-push-task' }) } })
  await sleep(10)
  assert.deepEqual([ok.log().some((l: any) => l.event === 'task-preset' && l.outcome === 'ok'), ok.log().some((l: any) => l.reason?.startsWith('task-preset-missing'))], [true, false])
  const broken = host(t, {}, [], undefined, { agentPresets: { resolve: async () => { throw new Error('registry offline') } } })
  await sleep(10)
  assert.deepEqual([broken.log().some((l: any) => l.event === 'error' && String(l.reason).startsWith('task-preset-check: registry offline')), broken.log().some((l: any) => l.reason?.startsWith('task-preset-missing'))], [true, false])
})

const spentState = (home: string, turns: number) => {
  mkdirSync(join(home, 'im-push', 'checks'), { recursive: true })
  writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: new Date().toISOString().slice(0, 10), count: 0, recent: [], inputTokens: 0, turns, refusedStreak: 0 }, held: [], paused: { budget: [], circuit: [] }, sessions: [], scanned: { budget: '', circuit: '' } }))
}

test('entering budget exhaustion with active jobs tells the owner once per role per day, through the requested path', async (t) => {
  const h = host(t, { cooldownMinutes: 0, maxTurnsPerDay: 1 }, [], (home) => { writeJobs(home, [row(2, { nextCheckAt: Date.now() + 3_600_000 }), row(3), { ...row(4), status: 'closed' }], 5); spentState(home, 0) })
  ownerSays(h)
  await sleep(100)
  assert.equal(h.sent.length, 0, 'budget not spent yet: no notice')
  h.turn('s1', 'the last turn the budget pays for', 'completed', 'schedule-x')
  await sleep(1_200)
  const told = h.sent.filter((s: any) => s.text === '今天额度用完了，#2 #3 零点接着盯')
  assert.equal(told.length, 1, JSON.stringify(h.sent.map((s: any) => s.text)) + JSON.stringify(h.log().map((l: any) => l.event + ':' + String(l.reason ?? '') + (l.skipped ? '!' + l.skipped : ''))) + JSON.stringify(h.state().boundTo) + JSON.stringify(h.state().inbound))
  assert.deepEqual([typeof told[0]?.op, String(told[0]?.op).startsWith('follow-exhausted:budget:')], ['string', true])
  assert.ok(h.log().some((l: any) => l.event === 'follow-exhausted' && l.reason === 'budget' && l.items === 2), 'closed jobs are not listed')
  assert.equal(h.state().day.count, 2, 'the notice is a real push: it counts like any other, it is only exempt from the gate')
  assert.equal(h.log().filter((l: any) => l.event === 'follow-exhausted').length, 1, 'one line while the timer keeps spinning')
})

test('the exhausted notice is held, not lost, when the owner is in quiet hours', async (t) => {
  const h = host(t, { cooldownMinutes: 0, maxTurnsPerDay: 1, quietHours: '00:00-23:59' }, [], (home) => { writeJobs(home, [row(2)], 3); spentState(home, 0) })
  ownerSays(h)
  await sleep(100)
  h.turn('s1', 'x', 'completed', 'schedule-x')
  await sleep(1_200)
  assert.equal(h.sent.length, 0)
  assert.ok(h.state().held.some((item: any) => item.text === '今天额度用完了，#2 零点接着盯'), JSON.stringify(h.state().held))
})

test('the caller proof takes the IM message this instance saw live: the session log may still lack it', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  h.emit('session/event', { id: 's1' }, { type: 'turn/start', data: { turn: 1 } })
  h.emit('session/event', { id: 's1' }, { type: 'user/message', data: { source: { kind: 'im' }, content: [{ type: 'text', text: '<im-chat key="stub:1|user:owner" source="stub" type="direct" />\n<im-message>盯一下 CI</im-message>' }] } })
  const readEvents = async () => []
  const out = await h.tools.get('follow_create')!.execute({ watch: 'CI', goal: 'CI 绿', check: { kind: 'model', question: 'CI 红了吗' }, everyMinutes: 30, notify: { rules: [{ text: 'CI 连续红了 3 次' }] }, end: { kind: 'result' } }, { agent: { session: { id: 's1', header: { cwd: '/tmp/wd' }, readEvents } } })
  assert.equal(out.text, '已告知用户，不要再复述')
  assert.equal(jobRow(h, 1).origin?.messageKey, 'm-1')
  assert.equal(h.log().find((l: any) => l.event === 'follow-create' && l.outcome === 'ok')?.proof, 'live', 'the event names the live proof')
})

test('the dispatch session\'s bare turn text (a dot or nothing) is dropped before it reaches the owner; a managed session\'s turn text is dropped because the plugin sends it; anything else, and every own send, goes on', async (t) => {
  const h = host(t, {})
  const hook = h.handlers.get('im/before-send')!
  let next = 0
  for (const content of ['.', '。 ', '', [{ type: 'text', text: '.' }]]) {
    const outgoing: any = { chat: 'stub:1|user:owner', options: { session: 's-dispatch' }, content }
    await hook(outgoing, async () => { next++ })
    assert.equal(outgoing.drop, 'im-push: empty turn text')
  }
  assert.equal(next, 0)
  const real: any = { chat: 'stub:1|user:owner', options: { session: 's-dispatch' }, content: '建好了' }
  await hook(real, async () => { next++ })
 const own: any = { chat: 'stub:1|user:owner', options: { operationId: 'follow-create:1:1' }, content: '.' }
 await hook(own, async () => { next++ })
  // The dispatch model answered a told turn with im_reply('.'): that call carries an operationId of its own.
  const modelDot: any = { chat: 'stub:1|user:owner', options: { operationId: 'im-reply:abc', session: 's-dispatch' }, content: [{ type: 'message', children: [{ type: 'markdown', attrs: { content: '.' } }] }] }
  await hook(modelDot, async () => { next++ })
  const ownText: any = { chat: 'stub:1|user:owner', options: { operationId: 'follow-create:1:1' }, content: '在盯：x' }
  await hook(ownText, async () => { next++ })
 const otherChat: any = { chat: 'stub:1|group:1', options: {}, content: '.' }
 await hook(otherChat, async () => { next++ })
  assert.equal(modelDot.drop, 'im-push: empty turn text')
  assert.deepEqual([real.drop, own.drop, ownText.drop, otherChat.drop, next], [undefined, 'im-push: empty turn text', undefined, undefined, 3])
  assert.equal(h.log().filter((l) => l.event === 'send' && l.op === 'turn-text' && l.outcome === 'dropped').length, 6)
  // The e2e host runs the dispatch session on the plugin's own preset with a renderer: without this the owner got the reply twice.
  h.emit('session/event', { id: 's-managed', header: { agentPreset: 'p' } }, { type: 'turn/start', data: { turn: 1 } })
  const managed: any = { chat: 'stub:1|user:owner', options: { session: 's-managed' }, content: '已取消，#1 已关闭' }
  await hook(managed, async () => { next++ })
  assert.deepEqual([managed.drop, next], ['im-push: turn text sent by the plugin', 3])
})

const CREATE_ARGS = { watch: 'CI', goal: 'CI 绿', check: { kind: 'model', question: 'CI 红了吗' }, everyMinutes: 30, notify: { rules: [{ text: 'CI 连续红了 3 次' }] }, end: { kind: 'result' } }
const IM_TEXT = '<im-chat key="stub:1|user:owner" source="stub" type="direct" />\n<im-message>盯一下 CI</im-message>'
/** The owner's IM message as the session event this instance remembers; the session has a current turn when turnStarted is true. */
const imTurn = (h: ReturnType<typeof host>, sessionId: string, turnStarted: boolean) => {
  if (turnStarted) h.emit('session/event', { id: sessionId }, { type: 'turn/start', data: { turn: 1 } })
  h.emit('session/event', { id: sessionId }, { type: 'user/message', data: { source: { kind: 'im' }, content: [{ type: 'text', text: IM_TEXT }] } })
}
const createFrom = (h: ReturnType<typeof host>, sessionId: string, logHasMessage = false) =>
  h.tools.get('follow_create')!.execute(CREATE_ARGS, { agent: { session: { id: sessionId, header: { cwd: '/tmp/wd' }, readEvents: async () => (logHasMessage ? [{ type: 'user/message', data: { source: { kind: 'im' }, content: [{ type: 'text', text: IM_TEXT }] } }] : []) } } })

test('the live caller proof needs the owner\'s message inside the session\'s current turn: a later steer or scheduled turn cannot prove as it', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  imTurn(h, 's1', true)
  assert.equal((await createFrom(h, 's1')).text, '已告知用户，不要再复述', 'the turn the owner\'s message opened proves live')
  assert.equal(h.log().find((l: any) => l.event === 'follow-create' && l.outcome === 'ok')?.proof, 'live')
  // The same session, a new turn nobody opened from IM (a steer, a schedule): the message is the owner's but not this turn's.
  // turn/start is stamped with Date.now(): wait a few ms so the stamp cannot equal the message's.
  await new Promise((r) => setTimeout(r, 5))
  h.emit('session/event', { id: 's1' }, { type: 'turn/start', data: { turn: 2 } })
  const stale = await createFrom(h, 's1')
  assert.equal(stale.ok, false, 'the remembered message is not this turn\'s: no live proof')
  assert.equal(h.log().filter((l: any) => l.event === 'follow-create' && l.proof === 'live').length, 1, 'no second live proof')
  assert.equal(jobRow(h, 2), undefined, 'no job came out of the stale turn')
})

test('follow_create stops at three jobs per session per turn; a new turn starts the count over', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  // No live record here: the session log proves the owner on every turn.
  for (let i = 0; i < 3; i++) assert.equal((await createFrom(h, 's1', true)).ok, true)
  const fourth = await createFrom(h, 's1', true)
  assert.deepEqual([fourth.ok, fourth.text], [false, '本轮建的跟进任务已到上限（3 个），下一轮再建'])
  assert.equal(jobRow(h, 4), undefined)
  assert.equal(h.sent.length, 3, 'nothing was told to the owner about the refused one')
  assert.ok(h.log().some((l: any) => l.event === 'follow-create' && l.outcome === 'failed' && l.reason === 'per-turn-ceiling' && l.cause === 'limit'), 'the per-turn cap is recorded as a limit, not a plugin fault')
  h.emit('session/event', { id: 's1' }, { type: 'turn/start', data: { turn: 2 } })
  assert.equal((await createFrom(h, 's1', true)).ok, true, 'the next turn may create again')
})

test('a disposed session forgets its turn start and its managed mark', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  imTurn(h, 's1', true)
  h.emit('session/event', { id: 's-managed', header: { agentPreset: 'p' } }, { type: 'turn/start', data: { turn: 1 } })
  h.emit('session/disposed', { id: 's1', header: { agentPreset: 'p' } })
  h.emit('session/disposed', { id: 's-managed', header: { agentPreset: 'p' } })
  // Without its turn start the remembered message is not this turn's: the live proof is gone.
  assert.equal((await createFrom(h, 's1')).ok, false)
  const hook = h.handlers.get('im/before-send')!
  const text: any = { chat: 'stub:1|user:owner', options: { session: 's-managed' }, content: '已取消' }
  let next = 0
  await hook(text, async () => { next++ })
  assert.deepEqual([text.drop, next], [undefined, 1], 'a disposed session is no longer managed: its text is not dropped')
})

// ---- `/follow` commands: answered by the plugin, no model turn ----

import { FOLLOW_USAGE } from '../src/command.ts'
import { bodyHash } from '../src/deliver.ts'

/** One `/follow …` message through the im/message waterfall hook; `next` is what the dispatcher (the model) would be. */
const slash = (h: ReturnType<typeof host>, text: string, who: { id: string; self?: boolean; chat?: string; command?: false; nodes?: any[] } = { id: 'owner' }) => {
  let next = 0
  const m = /^\/([^\s]+)([\s\S]*)$/.exec(text)!
  const event = { message: { key: 'm-cmd', chat: { key: who.chat ?? 'stub:1|user:owner' }, sender: { self: who.self ?? false, id: who.id }, text, content: { type: 'message', children: who.nodes ?? [{ type: 'text', attrs: { content: text } }] }, ...(who.command === false ? {} : { command: { name: m[1], rawInput: m[2] } }) } }
  const p = (h.handlers.get('im/message') as (e: any, n: () => Promise<any>) => Promise<any>)(event, async () => {
    next++
    return { kind: 'ignored' }
  })
  return { p, next: () => next, event }
}
const settle = () => new Promise((r) => setTimeout(r, 25))
const cancels = (h: ReturnType<typeof host>) => h.log().filter((l: any) => l.event === 'follow-cancel').map((l: any) => [l.job, l.reason])

test('/follow stop all from the owner closes every job, answers once, and the message never reaches the model', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2), row(3, { status: 'closed' })]))
  ownerSays(h)
  const { p, next } = slash(h, '/follow stop all')
  assert.deepEqual(await p, { kind: 'handled', by: 'im-push' }, 'the handled outcome the waterfall settles on')
  assert.equal(next(), 0, 'no next(): the dispatcher is never asked')
  await settle()
  assert.deepEqual(h.sent.map((s: any) => s.text), ['已关闭 #1 #2'])
  assert.match(String(h.sent[0]?.quote), /^m-/, 'a reply to the command message')
  assert.match(String(h.sent[0]?.op), /^follow-command:m-cmd:/)
  assert.deepEqual([jobRow(h, 1).status, jobRow(h, 2).status], ['closed', 'closed'])
  assert.deepEqual(cancels(h), [[1, 'by-command'], [2, 'by-command']])
  assert.deepEqual([h.state().day.count, h.state().day.turns], [0, 0], 'one send, charged to no turn and to no push quota')
})

test('a bare /follow stop names the only job; with none or several it answers the numbers', async (t) => {
  const one = host(t, {}, [], (home) => writeJobs(home, [row(1)]))
  ownerSays(one)
  assert.deepEqual(await slash(one, '/follow stop').p, { kind: 'handled', by: 'im-push' })
  await settle()
  assert.deepEqual([one.sent.map((s: any) => s.text), jobRow(one, 1).status, cancels(one)], [['跟进任务 #1 已关闭'], 'closed', [[1, 'by-command']]])

  const none = host(t, {}, [], (home) => writeJobs(home, []))
  ownerSays(none)
  const r0 = slash(none, '/follow stop')
  assert.equal(r0.next(), 0)
  await settle()
  assert.equal(none.sent.length, 1)
  assert.ok(String(none.sent[0]?.text).startsWith('现在没有在盯的任务'), String(none.sent[0]?.text))
  assert.ok(String(none.sent[0]?.text).includes('/follow stop n'))

  const two = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2)]))
  ownerSays(two)
  const r2 = slash(two, '/FOLLOW STOP')
  assert.equal(r2.next(), 0)
  await settle()
  assert.ok(String(two.sent[0]?.text).endsWith('在盯的任务：#1 #2'), String(two.sent[0]?.text))
  assert.deepEqual(cancels(two), [], 'nothing closed: the owner has to say which')
})

test('/follow list, done, useless and a mistyped sub-command: one answer each, no turn', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2)]))
  ownerSays(h)
  for (const text of ['/follow list', '/follow list']) {
    const r = slash(h, text)
    assert.equal(r.next(), 0, text)
    await r.p
  }
  await settle()
  assert.equal(h.sent.length, 2, 'the same list twice in a minute is two answers, not a duplicate push')
  assert.ok(h.sent.every((s: any) => String(s.text).includes('#1') && String(s.text).includes('盯着：')), String(h.sent[0]?.text))

  assert.equal(slash(h, '/follow done 1').next(), 0)
  await settle()
  assert.equal(h.sent.at(-1)?.text, '跟进任务 #1 已关闭')
  assert.deepEqual([jobRow(h, 1).status, jobRow(h, 1).feedback], ['closed', { kind: 'done', at: jobRow(h, 1).feedback.at, messageKey: 'm-cmd' }])

  assert.equal(slash(h, '/follow useless 2').next(), 0)
  await settle()
  assert.equal(h.sent.at(-1)?.text, '跟进任务 #2 已关闭')
  assert.deepEqual(cancels(h), [[1, 'by-command:done'], [2, 'by-command:useless']])

  assert.equal(slash(h, '/follow done 9').next(), 0)
  await settle()
  assert.equal(h.sent.at(-1)?.text, '没有 #9')

  const typo = slash(h, '/follow stopp')
  assert.equal(typo.next(), 0, 'a mistyped command is answered, not forwarded')
  await typo.p
  await settle()
  assert.equal(h.sent.at(-1)?.text, `没看懂：stopp\n${FOLLOW_USAGE}`)
  assert.equal(h.state().day.turns, 0)

  // The intake's parse may leave no `command` on the message: the leading slash in the text is then the only trace.
  const bare = slash(h, '/follow list', { id: 'owner', command: false })
  assert.equal(bare.next(), 0, 'a /follow without a parsed command is still consumed')
  await bare.p
  await settle()
  assert.equal(h.sent.at(-1)?.text, '没有在盯的任务')
  const plain = slash(h, 'hello there', { id: 'owner', command: false })
  assert.equal(plain.next(), 1)
})

test('the answer to a command passes quiet hours, cooldown, the daily limit, the budget and the duplicate check; the circuit holds it', async (t) => {
  const today = new Date().toISOString().slice(0, 10)
  const day = { date: today, count: 1, recent: [{ ts: Date.now(), hash: bodyHash('跟进任务 #1 已关闭') }], inputTokens: 999_999, turns: 999, refusedStreak: 0 }
  const writeState = (home: string, extra: Record<string, unknown> = {}) => {
    mkdirSync(join(home, 'im-push'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day, held: [], paused: { budget: [], circuit: [] }, sessions: [], boundTo: 'stub:1|user:owner', ...extra }))
  }
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 30, dailyLimit: 1 }, [], (home) => { writeJobs(home, [row(1)]); writeState(home) })
  assert.equal(slash(h, '/follow stop 1').next(), 0)
  await settle()
  assert.deepEqual([h.sent.length, h.log().filter((l: any) => l.event === 'skip' && l.session === 'follow-command').length, h.log().filter((l: any) => l.event === 'hold' && l.session === 'follow-command').length], [1, 0, 0], 'sent now: nothing of the push gate holds or drops it')
  assert.ok(h.state().held.every((x: any) => x.text !== '跟进任务 #1 已关闭'), 'the answer is not among the held items (the budget notice is)')

  const open = host(t, {}, [], (home) => { writeJobs(home, [row(1)]); writeState(home, { circuitOpenAt: Date.now() }) })
  assert.deepEqual(await slash(open, '/follow stop 1').p, { kind: 'handled', by: 'im-push' })
  await settle()
  assert.deepEqual([open.sent.length, open.state().held.length, jobRow(open, 1).status], [0, 1, 'closed'], 'the job is closed, the answer waits for the circuit')
  assert.ok(open.log().some((l: any) => l.event === 'hold' && l.reason === 'circuit'))
})

test('anyone else, another chat, the bot itself, or a message that is not a /follow command goes on to the model untouched', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1)]))
  ownerSays(h)
  const others = [
    slash(h, '/follow stop all', { id: 'someone-else' }),
    slash(h, '/follow stop all', { id: 'owner', chat: 'stub:1|group:1' }),
    slash(h, '/follow stop all', { id: 'owner', self: true }),
  ]
  for (const o of others) {
    assert.deepEqual(await o.p, { kind: 'ignored' }, "next()'s outcome is passed through")
  }
  // Not a parsed command: the slash only in the text is not enough (the model decides, as before).
  let next = 0
  const plain = (h.handlers.get('im/message') as (e: any, n: () => Promise<any>) => Promise<any>)({ message: { key: 'm-plain', chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, text: '都取消吧' } }, async () => {
    next++
    return { kind: 'handled', by: 'dispatcher' }
  })
  assert.deepEqual(await plain, { kind: 'handled', by: 'dispatcher' })
  const other = slash(h, '/stop')
  assert.equal((await other.p).kind, 'ignored')
  await settle()
  assert.equal([next, others[0]!.next(), others[1]!.next(), others[2]!.next(), other.next()].join(), '1,1,1,1,1')
  assert.deepEqual([h.sent.length, jobRow(h, 1).status, cancels(h)], [0, 'active', []], 'nothing sent, nothing closed')
})


const textNode = (content: string) => ({ type: 'text', text: content, attrs: { content } })
const events = (h: ReturnType<typeof host>, name: string) => h.log().filter((l: any) => l.event === name)
/** The owner writes, the dispatch session's turn answers: the plugin decides on that turn's end text. */
const ownerTurn = (h: ReturnType<typeof host>, sessionId: string, text: string) => {
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-owner', text })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'turn/start', data: { turn: 1 } })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'user/message', data: { source: { kind: 'im' }, content: [textNode('<im-chat key="stub:1|user:owner" source="stub" type="direct" />\n<im-message>' + text + '</im-message>')] } })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'assistant/message', data: { message: { content: [textNode(text + '，好的')] }, usage: { inputTokens: 500 } } })
  h.emit('session/event', { id: sessionId, header: { agentPreset: 'p' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
}

test('a job hit is not a reply to the owner: quiet hours hold it and the daily limit drops it; an owner reply goes out in both cases', async (t) => {
  const day = { date: new Date().toISOString().slice(0, 10), count: 0, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 }
  const writeState = (home: string, count: number) => {
    mkdirSync(join(home, 'im-push'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { ...day, count }, held: [], paused: { budget: [], circuit: [] }, sessions: [], boundTo: 'stub:1|user:owner' }))
  }
  const jobs = (home: string) => writeJobs(home, [row(1, { pendingWake: { at: Date.now(), reason: 'changed' } })])
  const night = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 30 }, [], (home) => { jobs(home); writeState(home, 0) })
  ownerSays(night)
  const held = await night.tools.get('follow_report')!.execute({ n: 1, rule: 1, text: 'CI 红了' }, { agent: { session: { id: 'job-1' } } })
  await settle()
  assert.deepEqual([held.text, night.sent.length, night.state().held.map((x: any) => x.text)], ['已暂存，静默期结束后合并发出', 0, ['#1 CI 红了']], 'inside quiet hours the hit waits for the digest')
  assert.ok(events(night, 'hold').some((l: any) => l.reason === 'quiet' && l.job === 1))

  const full = host(t, { cooldownMinutes: 0, dailyLimit: 1 }, [], (home) => { jobs(home); writeState(home, 1) })
  ownerSays(full)
  const dropped = await full.tools.get('follow_report')!.execute({ n: 1, rule: 1, text: 'CI 红了' }, { agent: { session: { id: 'job-1' } } })
  await settle()
  assert.deepEqual([dropped.ok, dropped.text, full.sent.filter((x: any) => String(x.text).startsWith('#1')).length], [false, '没推出去：daily-limit', 0], 'the hit is dropped; the budget notice is not a hit')
  assert.ok(events(full, 'follow-report').some((l: any) => l.outcome === 'skip' && l.reason === 'daily-limit' && l.job === 1), 'the report event says why, and for which job')

  // The owner's own message opened the turn: its text is the answer, whatever the clock and the quota say.
  ownerTurn(night, 's-dispatch', '在吗')
  await settle()
  // (the owner's message released the held hit as a passive digest first: that is the gate working, not a leak)
  ownerTurn(full, 's-dispatch', '在吗')
  await settle()
  assert.deepEqual([night.sent.some((x: any) => x.text === '在吗，好的'), full.sent.some((x: any) => x.text === '在吗，好的')], [true, true], JSON.stringify([night.sent.map((x: any) => x.text), full.sent.map((x: any) => x.text), night.log().slice(-3)]))
})

test('the text fallback is taken only for one plain text node: a forward goes to the model, a second node or a second line gets the usage', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1)]))
  ownerSays(h)
  const path = (kind: string) => events(h, 'follow-command').filter((l: any) => l.outcome === kind).map((l: any) => l.path)
  // A forward or a quote whose first entry reads as a command: not a command, the model reads it like any message.
  assert.equal(jobRow(h, 1).status, 'active', 'nothing was closed')
  // Text plus an image, with and without dsh-im's own parse; a second line after the command name.
  for (const who of [{ id: 'owner' }, { id: 'owner', command: false }] as { id: string; command?: false }[]) {
    const r = slash(h, '/follow stop 1', { ...who, nodes: [textNode('/follow stop 1'), { type: 'image', attrs: { url: 'x' } }] })
    assert.equal(r.next(), 0, JSON.stringify(who))
    await r.p
    await settle()
    assert.equal(h.sent.at(-1)?.text, `没看懂：stop 1\n${FOLLOW_USAGE}`)
  }
  const second = slash(h, '/follow stop 1\n再停 2')
  assert.equal(second.next(), 0)
  await second.p
  await settle()
  assert.equal(h.sent.at(-1)?.text, `没看懂：stop 1 / 再停 2\n${FOLLOW_USAGE}`)
  assert.deepEqual([path('usage'), jobRow(h, 1).status, h.state().day.turns], [['command', 'text', 'command'], 'active', 0], 'each answer says which path found it; nothing was closed or charged')
  // One plain text node, found by dsh-im's parse and by the text: a command either way.
  const parsed = slash(h, '/follow list')
  const bare = slash(h, '/follow list', { id: 'owner', command: false })
  assert.equal([parsed.next(), bare.next()].join(), '0,0')
  await Promise.all([parsed.p, bare.p])
  await settle()
  assert.deepEqual(path('list'), ['command', 'text'])
  assert.equal(events(h, 'follow-command').some((l: any) => JSON.stringify(l).includes('/follow')), false, 'the diagnostic carries no text of the message')
})

test('a command answer spends no push quota, and its result line names the job', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2, { status: 'closed' }), row(3, { status: 'reported' })]))
  ownerSays(h)
  await Promise.all([slash(h, '/follow stop 1').p, slash(h, '/follow stop 1').p])
  await settle()
  assert.deepEqual([h.sent.length, h.sent.at(-1)?.text, h.state().day.count, h.state().day.lastConfirmedAt, h.state().day.recent.length], [2, '#1 已经关闭', 0, undefined, 2], 'sent twice (no duplicate merge), not counted, no cooldown anchor; the dedupe list still has it')
  assert.deepEqual(events(h, 'result').map((l: any) => [l.outcome, l.job]), [['confirmed', 1], ['confirmed', 1]])
  // /follow done n on a closed job still records the feedback and says so; the result line names that job.
  await slash(h, '/follow done 2').p
  await settle()
  assert.equal(h.sent.at(-1)?.text, '已记下：跟进任务 #2 做完了（#2 已经关闭）')
  assert.equal(jobRow(h, 2).feedback.kind, 'done')
  assert.deepEqual(events(h, 'result').at(-1), { ts: events(h, 'result').at(-1).ts, session: 'follow-command', turn: 0, job: 2, event: 'result', op: h.sent.at(-1)?.op, outcome: 'confirmed', level: 'info' })
  // A reported job: the feedback is recorded as before, and the text says it had a result.
  await slash(h, '/follow useless 3').p
  await settle()
  assert.deepEqual([h.sent.at(-1)?.text, jobRow(h, 3).feedback.kind], ['已记下：跟进任务 #3 的结果没用', 'useless'])
})

test('a /follow command does not become the owner\'s last message text', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  imTurn(h, 's1', true)
  // Parsed by dsh-im, then found in the text only: neither replaces the message the proof has to match.
  await slash(h, '/follow list').p
  await slash(h, '/follow list', { id: 'owner', command: false }).p
  assert.equal((await createFrom(h, 's1')).ok, true, 'the proof still matches the message that asked for the job')
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-3', text: '在吗' })
  imTurn(h, 's1', true)
  assert.equal((await createFrom(h, 's1')).ok, false, 'another message does replace it: the proof is live, not a constant')
})

test('a turn that already sent the read-back drops its end text; a turn with no plugin message still sends its text', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  // The dispatch session's turn: turn/start (tracked: the session carries the preset), then the owner's IM message.
  h.emit('session/event', { id: 's-dispatch', header: { agentPreset: 'p' } }, { type: 'turn/start', data: { turn: 1 } })
  imTurn(h, 's-dispatch', false)
  const out = await h.tools.get('follow_create')!.execute(CREATE_ARGS, { agent: { session: { id: 's-dispatch', header: { cwd: '/tmp/wd' }, readEvents: async () => [] } } })
  assert.equal(out.text, '已告知用户，不要再复述')
  // The turn that called the tool ends (no new turn/start): its text is a second word on the read-back.
  h.emit('session/event', { id: 's-dispatch', header: { agentPreset: 'p' } }, { type: 'assistant/message', data: { message: { content: [textNode('好的。')] }, usage: { inputTokens: 500 } } })
  h.emit('session/event', { id: 's-dispatch', header: { agentPreset: 'p' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await settle()
  assert.deepEqual([h.sent.length, events(h, 'skip').filter((l: any) => l.reason === 'plugin-sent-this-turn').length], [1, 1], 'one message: the read-back; the model\'s own last word is dropped and logged')
  // The next turn of the same session starts clean: its end text goes out.
  // One turn/start per turn, as the host emits it (ownerOpens + endTurn, not h.turn): a second turn/start after the IM message
  // re-stamps the turn start, the owner's message is then no longer inside the turn and the text is held for the cooldown whenever the
  // clock ticked between the two lines. The sends below land synchronously, so no fixed wait is needed.
  ownerOpens(h, 's-dispatch', '再看一下 CI')
  endTurn(h, 's-dispatch', '在盯 CI。')
  assert.deepEqual([h.sent.length, h.sent.at(-1)?.text], [2, '在盯 CI。'])
})

test('/follow is registered as a dsh command so /help can list it, and the registry path answers a list with no model turn', (t) => {
  let def: any
  let unregistered = false
  const registry = { register: (d: any) => { def = d; return () => { unregistered = true } } }
  const h = host(t, {}, [], undefined, { commands: registry })
  assert.equal(def?.name, 'follow')
  assert.match(def.description, /\/follow list/)
  const out = def.handler({ rawInput: ' list' })
  assert.equal(out.kind, 'success')
  assert.match(out.text, /没有在盯的任务/)
  assert.equal(h.sent.length, 0, 'the registry path sends nothing through IM')
  assert.match(def.handler({ rawInput: ' nonsense' }).text, /\/follow list/)
  h.dispose()
  assert.equal(unregistered, true, 'the command registration is disposed with the plugin')
})

// --- DESIGN-v4 §4.7: a failed check streak notifies the owner through the push gate ---

const landedScript = (home: string, n: number, body: string) => {
  mkdirSync(join(home, 'im-push', 'checks'), { recursive: true })
  writeFileSync(join(home, 'im-push', 'checks', `job-${n}.run`), body, { mode: 0o700 })
  return { kind: 'script', path: `job-${n}.run`, sha256: sha256(body), interpreter: '/bin/sh' }
}
const failingScript = (home: string, body = '#!/bin/sh\nexit 3\n') => landedScript(home, 1, body)
const oneFailedCheck = (home: string, extra: Record<string, unknown> = {}) =>
  writeJobs(home, [row(1, { baseline: 'aaaa', check: failingScript(home), everyMinutes: 5, nextCheckAt: Date.now() + 400, failures: 1, checkFailures: 1, failureStreak: 1, lastFailure: { at: Date.now() - 60_000, kind: '退出码非零' }, ...extra })])
const noticeAfterTwo = '#1 的检查连续 2 次没跑成（脚本报错（退出码非零）），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 1。'
const patchJson = (home: string, name: 'jobs' | 'state', edit: (doc: any) => void) => {
  const file = join(home, 'im-push', name + '.json')
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  edit(doc)
  writeFileSync(file, JSON.stringify(doc))
}

test('a failed check streak tells the owner through the gate without counting a push or pausing the job', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], oneFailedCheck)
  ownerSays(h)
  await until('the second failed check sends the notice', () => h.sent.some((s: any) => String(s.op).startsWith('follow-failed:1:')))
  const sent = h.sent.find((s: any) => String(s.op).startsWith('follow-failed:1:'))!
  assert.equal(sent.text, noticeAfterTwo)
  assert.match(String(sent.op), /^follow-failed:1:\d+$/)
  assert.equal(sent.key, 'stub:1|user:owner')
  const j = jobRow(h, 1)
  assert.deepEqual([j.pushes.count, j.status, j.checkFailures, j.failureNotified], [0, 'active', 2, true])
  assert.equal(j.end.done, undefined, 'the notice is not a report: end.done stays empty')
  assert.deepEqual([h.state().paused.budget.length, h.state().paused.circuit.length], [0, 0])
  assert.equal(h.log().some((l: any) => l.event === 'pause'), false)
  assert.ok(h.log().some((l: any) => l.event === 'follow-notice' && l.job === 1 && l.outcome === 'send' && l.failures === 2))
  await until('the send is booked', () => h.state().day.count === 1)
  h.dispose()
})

test('a failure notice does not wait for the cooldown: a push confirmed shortly before it does not hold it', async (t) => {
  // cooldownMinutes stays at its default of 30, so the gate compares lastConfirmedAt with a 30 minute window however recent it is.
  const h = host(t, {}, [], oneFailedCheck)
  ownerSays(h)
  h.turn('s1', '刚推过一条')
  await until('the turn text is confirmed and anchors the cooldown', () => h.state().day.lastConfirmedAt !== undefined)
  await until('the second failed check sends the notice', () => h.sent.some((s: any) => String(s.op).startsWith('follow-failed:1:')))
  assert.equal(h.sent.at(-1)?.text, noticeAfterTwo)
  assert.ok(h.log().some((l: any) => l.event === 'follow-notice' && l.job === 1 && l.outcome === 'send'), 'no hold: the notice is not subject to the cooldown')
  assert.equal(h.log().some((l: any) => l.event === 'hold' && l.job === 1), false)
  assert.equal(h.state().held.some((x: any) => x.failureNotice === true), false)
  assert.deepEqual([h.state().day.count, h.state().day.lastConfirmedAt !== undefined], [2, true], 'the notice takes a daily slot like any push and moves the cooldown anchor')
  h.dispose()
})

test('a notice inside quiet hours is held; once the window ends the digest carries it', async (t) => {
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 0 }, [], oneFailedCheck)
  ownerSays(h)
  await until('the notice is held for the digest', () => h.state().held.some((x: any) => x.failureNotice === true))
  const held = h.state().held.find((x: any) => x.failureNotice === true)
  assert.deepEqual([held.job, held.failureNotice, held.streak], [1, true, 1])
  assert.equal(held.text, noticeAfterTwo)
  assert.equal(h.sent.length, 0)
  assert.equal(jobRow(h, 1).failureNotified, true)
  assert.ok(h.log().some((l: any) => l.event === 'follow-notice' && l.outcome === 'hold'))
  ownerSays(h)
  await until('the held notice goes out with a digest', () => h.sent.length === 1)
  assert.match(String(h.sent[0]?.text), /期间积累 1 条/)
  assert.ok(String(h.sent[0]?.text).includes(noticeAfterTwo))
  await until('the digest leaves the held list', () => h.state().held.length === 0)
  h.dispose()
})

test('a held failure notice is dropped, not sent, if the check succeeds before the window ends', async (t) => {
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 0 }, [], oneFailedCheck)
  ownerSays(h)
  await until('the notice is held for the digest', () => h.state().held.some((x: any) => x.failureNotice === true))
  const home = process.env.DSH_HOME!
  h.dispose()
  patchJson(home, 'jobs', (doc) => {
    const j = doc.jobs[0]
    j.failures = 0
    j.checkFailures = 0
    j.failureNotified = false
    j.nextCheckAt = Date.now() + 3_600_000
  })
  assert.ok(apply(h.ctx, h.ctx.config))
  ownerSays(h)
  await settle()
  assert.equal(h.sent.length, 0)
  assert.equal(h.state().held.length, 0)
  assert.ok(h.log().some((l: any) => l.event === 'skip' && l.reason === 'notice-stale' && l.job === 1))
  assert.equal(h.log().some((l: any) => l.event === 'digest'), false)
  h.dispose()
})

test('a notice from an earlier failure streak is dropped while the streak that is still failing stays for the digest', async (t) => {
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 0 }, [], oneFailedCheck)
  ownerSays(h)
  await until('the notice is held for the digest', () => h.state().held.some((x: any) => x.failureNotice === true))
  const home = process.env.DSH_HOME!
  h.dispose()
  patchJson(home, 'jobs', (doc) => {
    const j = doc.jobs[0]
    j.failures = 2
    j.checkFailures = 2
    j.failureStreak = 2
    j.failureNotified = true
    j.nextCheckAt = Date.now() + 3_600_000
  })
  patchJson(home, 'state', (doc) => {
    const old = doc.held.find((x: any) => x.failureNotice === true)
    doc.held = [old, { ...old, ts: Date.now(), streak: 2 }]
  })
  assert.ok(apply(h.ctx, h.ctx.config))
  ownerSays(h)
  await until('the digest carries only the current streak', () => h.sent.length === 1)
  const text = String(h.sent[0]?.text)
  assert.match(text, /期间积累 1 条/)
  assert.equal((text.match(/#1 的检查连续 2 次没跑成/g) ?? []).length, 1)
  assert.equal(h.log().filter((l: any) => l.event === 'digest')[0]?.items, 1)
  assert.equal(h.log().filter((l: any) => l.event === 'skip' && l.reason === 'notice-stale' && l.job === 1).length, 1)
  await until('the digest leaves the held list', () => h.state().held.length === 0)
  h.dispose()
})

test('a duplicate skip clears failureNotified so the next failed check tries again', async (t) => {
  const today = new Date().toISOString().slice(0, 10)
  const h = host(t, { cooldownMinutes: 0, dailyLimit: 20 }, [], (home) => {
    oneFailedCheck(home)
    mkdirSync(join(home, 'im-push'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: today, count: 0, recent: [{ ts: Date.now(), hash: bodyHash(noticeAfterTwo) }], inputTokens: 0, turns: 0, refusedStreak: 0 }, held: [], paused: { budget: [], circuit: [] }, sessions: [], boundTo: 'stub:1|user:owner', scanned: { budget: '', circuit: '' } }))
  })
  await until('the duplicate notice is skipped', () => h.log().some((l: any) => l.event === 'follow-notice' && l.outcome === 'skip' && l.reason === 'duplicate'))
  assert.equal(h.sent.length, 0)
  assert.equal(jobRow(h, 1).failureNotified, false)
  const home = process.env.DSH_HOME!
  h.dispose()
  patchJson(home, 'state', (doc) => { doc.day.recent = [] })
  patchJson(home, 'jobs', (doc) => { doc.jobs[0].nextCheckAt = Date.now() + 400 })
  assert.ok(apply(h.ctx, h.ctx.config))
  ownerSays(h)
  await until('the next failed check sends its notice', () => h.sent.some((s: any) => String(s.op).startsWith('follow-failed:1:')))
  assert.match(String(h.sent.at(-1)?.text), /连续 3 次/)
  assert.equal(jobRow(h, 1).failureNotified, true)
  h.dispose()
})

test('an unbound skip clears failureNotified so the next failed check tries again after binding', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], oneFailedCheck)
  await until('the unbound notice is skipped', () => h.log().some((l: any) => l.event === 'follow-notice' && l.outcome === 'skip' && l.reason === 'unbound'))
  assert.equal(h.sent.length, 0)
  assert.equal(jobRow(h, 1).failureNotified, false)
  const home = process.env.DSH_HOME!
  h.dispose()
  patchJson(home, 'jobs', (doc) => { doc.jobs[0].nextCheckAt = Date.now() + 400 })
  assert.ok(apply(h.ctx, h.ctx.config))
  ownerSays(h)
  await until('the next failed check sends its notice', () => h.sent.some((s: any) => String(s.op).startsWith('follow-failed:1:')))
  assert.match(String(h.sent.at(-1)?.text), /连续 3 次/)
  assert.equal(jobRow(h, 1).failureNotified, true)
  h.dispose()
})

test('a throwing notifyFailure clears the flag so the next failure tries again', async (t) => {
  const h = host(t, { cooldownMinutes: 0 }, [], oneFailedCheck)
  ownerSays(h)
  const chat = h.ctx.im.chat
  h.ctx.im.chat = () => {
    throw new Error('chat exploded')
  }
  await until('the failure notice error is logged', () => h.log().some((l: any) => l.event === 'error' && String(l.reason).startsWith('follow-failure-notice: chat exploded')))
  assert.equal(jobRow(h, 1).failureNotified, false)
  assert.equal(h.sent.length, 0)
  h.ctx.im.chat = chat
  const home = process.env.DSH_HOME!
  h.dispose()
  patchJson(home, 'jobs', (doc) => { doc.jobs[0].nextCheckAt = Date.now() + 400 })
  assert.ok(apply(h.ctx, h.ctx.config))
  ownerSays(h)
  await until('the next failed check sends its notice', () => h.sent.some((s: any) => String(s.op).startsWith('follow-failed:1:')))
  assert.match(String(h.sent.at(-1)?.text), /连续 3 次/)
  assert.equal(jobRow(h, 1).failureNotified, true)
  h.dispose()
})

test('a notice pushed out of a full hold queue is owed again: the next failed check notifies once more', async (t) => {
  // 25 turns fill the queue; without the turn budget they would also spend it and block the next check.
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 0, maxTurnsPerDay: 100 }, [], oneFailedCheck)
  ownerSays(h)
  await until('the notice is held for the digest', () => h.state().held.some((x: any) => x.failureNotice === true))
  for (let i = 1; i <= HELD_MAX; i++) h.turn('s' + i, 'held ' + i, 'completed', 'sched-' + i)
  // The notice is the oldest item, so the last of these turns pushes it out.
  assert.deepEqual(h.log().filter((l: any) => l.event === 'skip' && l.reason === 'held-dropped').map((l: any) => l.job), [1], 'held-dropped names the dropped item, not the incoming turn')
  assert.deepEqual([h.state().held.length, h.state().held.some((x: any) => x.failureNotice === true)], [HELD_MAX, false])
  assert.equal(jobRow(h, 1).failureNotified, false, 'the owner never got this notice: the streak owes it again')
  const home = process.env.DSH_HOME!
  h.dispose()
  patchJson(home, 'jobs', (doc) => { doc.jobs[0].nextCheckAt = Date.now() + 400 })
  assert.ok(apply(h.ctx, h.ctx.config))
  await until('the next failed check hands the notice to the gate again', () => h.log().filter((l: any) => l.event === 'follow-notice' && l.job === 1).length === 2)
  const held = h.state().held.filter((x: any) => x.failureNotice === true)
  assert.deepEqual(held.map((x: any) => [x.job, x.streak]), [[1, 1]])
  assert.match(String(held[0]?.text), /连续 3 次/)
  assert.equal(jobRow(h, 1).failureNotified, true)
  assert.equal(h.sent.length, 0, 'still quiet hours: the notice waits for the digest again')
  h.dispose()
})

test('a notice re-queued behind a failed digest and pushed out by the cap is owed again', async (t) => {
  const h = host(t, { quietHours: '00:00-23:59', cooldownMinutes: 0, maxTurnsPerDay: 100 }, [], (home) => oneFailedCheck(home, { nextCheckAt: Date.now() + 1_500 }))
  ownerSays(h)
  for (let i = 1; i <= HELD_MAX; i++) h.turn('s' + i, 'held ' + i, 'completed', 'sched-' + i)
  const send = h.ctx.im.send
  let finish: (r: { status: string }) => void = () => {}
  h.ctx.im.send = () => new Promise((r) => { finish = r })
  ownerSays(h)
  await until('the digest is in flight', () => h.log().some((l: any) => l.event === 'digest'))
  await until('the failed check holds its notice while the digest is away', () => h.state().held.some((x: any) => x.failureNotice === true))
  finish({ status: 'failed' })
  h.ctx.im.send = send
  await until('the digest items are back', () => h.log().some((l: any) => l.event === 'digest-dropped'))
  assert.deepEqual(h.log().filter((l: any) => l.event === 'skip' && l.reason === 'held-dropped').map((l: any) => l.job), [1])
  assert.deepEqual([h.state().held.length, h.state().held.some((x: any) => x.failureNotice === true)], [HELD_MAX, false])
  assert.equal(jobRow(h, 1).failureNotified, false)
  h.dispose()
})

for (const [limit, config] of [['daily-limit', { dailyLimit: 1 }], ['budget', { dailyInputTokens: 100 }]] as const) {
  test(`a notice the gate skips for the ${limit} limit waits for the digest and counts as told`, async (t) => {
    // The limit is spent while job 1's slow check runs: the tick's blocked() check has already passed, so job 2's
    // notice is the first thing to meet the spent limit.
    const h = host(t, { cooldownMinutes: 0, ...config }, [], (home) => {
      const slow = landedScript(home, 1, `#!/bin/sh\ntouch ${home}/started-1\nsleep 0.7\n`)
      writeJobs(home, [
        row(1, { baseline: 'aaaa', check: slow, everyMinutes: 5, nextCheckAt: Date.now() + 300 }),
        row(2, { baseline: 'aaaa', check: landedScript(home, 2, '#!/bin/sh\nexit 3\n'), everyMinutes: 5, nextCheckAt: Date.now() + 300, failures: 1, checkFailures: 1, failureStreak: 1, lastFailure: { at: Date.now() - 60_000, kind: '退出码非零' } }),
      ], 3)
    })
    ownerSays(h)
    const started = join(process.env.DSH_HOME!, 'started-1')
    await until('job 1 starts its slow check', () => statSync(started, { throwIfNoEntry: false }) !== undefined)
    h.turn('s1', 'spends it', 'completed', 'sched-1')
    await until('the notice for job 2 is held', () => h.state().held.some((x: any) => x.failureNotice === true && x.job === 2))
    const notice = h.log().find((l: any) => l.event === 'follow-notice' && l.job === 2)
    assert.deepEqual([notice?.outcome, notice?.reason], ['hold', undefined], 'a spent limit holds the notice as quiet; it does not skip it')
    assert.equal(h.state().held.find((x: any) => x.failureNotice === true)?.reason, 'quiet')
    assert.equal(jobRow(h, 2).failureNotified, true, 'the notice is not lost, so the streak counts as told')
    assert.deepEqual([h.sent.length, h.sent[0]?.text], [1, 'spends it'], 'only the turn text went out')
    h.dispose()
  })
}

test('a held failure notice survives the midnight rollover and goes out when quiet hours end', async (t) => {
  // 23:59:58.500 UTC: the notice is held in the last quiet minute. Only Date is mocked; the timers still run in real
  // time, and the quiet end and the midnight are 1.5 s away on both clocks.
  const real = new Date()
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), real.getUTCDate(), 23, 59, 58, 500) })
  const today = new Date().toISOString().slice(0, 10)
  const h = host(t, { quietHours: '23:59-00:00', timeZone: 'UTC', cooldownMinutes: 0 }, [], (home) => {
    oneFailedCheck(home)
    writeFileSync(join(home, 'im-push', 'state.json'), JSON.stringify({ version: 1, day: { date: today, count: 0, recent: [], inputTokens: 0, turns: 0, refusedStreak: 0 }, held: [], paused: { budget: [], circuit: [] }, sessions: [], boundTo: 'stub:1|user:owner', scanned: { budget: '', circuit: '' } }))
  })
  // The clock is frozen, so a job never falls due unless the clock moves: 23:59:59.500 is past nextCheckAt and still inside the quiet minute.
  t.mock.timers.tick(1_000)
  // `until` measures its deadline with Date.now(), which is frozen here: count rounds instead.
  const rounds = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 400 && !cond(); i++) await sleep(25)
    assert.ok(cond(), what)
  }
  await rounds(() => h.state().held.some((x: any) => x.failureNotice === true), 'the notice is held in the quiet minute')
  assert.deepEqual([h.sent.length, jobRow(h, 1).day?.failed], [0, 1])
  t.mock.timers.tick(3_000)
  await rounds(() => h.sent.length === 1, 'the digest goes out once the day rolled over and quiet hours ended')
  assert.match(String(h.sent[0].text), /期间积累 1 条/)
  assert.ok(String(h.sent[0].text).includes(noticeAfterTwo), String(h.sent[0].text))
  const log = h.log()
  const rollover = log.findIndex((l: any) => l.event === 'rollover')
  const digest = log.findIndex((l: any) => l.event === 'digest')
  assert.ok(rollover >= 0 && rollover < digest, `the rollover (${rollover}) runs before the digest (${digest})`)
  assert.equal(jobRow(h, 1).day, undefined, 'the rollover reset the job day counters')
  h.dispose()
})

test('a first check that fails at follow_create is kept across a reload; the next failed check notifies', async (t) => {
  const h = host(t, { cooldownMinutes: 0 })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  h.emit('session/event', { id: 's-dispatch', header: { agentPreset: 'p' } }, { type: 'turn/start', data: { turn: 1 } })
  imTurn(h, 's-dispatch', false)
  const args = { ...CREATE_ARGS, check: { kind: 'script', source: '#!/bin/sh\nexit 3\n' }, everyMinutes: 5 }
  const out = await h.tools.get('follow_create')!.execute(args, { agent: { session: { id: 's-dispatch', header: { cwd: '/tmp/wd' }, readEvents: async () => [] } } })
  assert.equal(out.ok, true, out.text)
  const shape = (j: any) => [j.failures, j.checkFailures, j.failureStreak, j.lastFailure?.kind, j.failureNotified]
  const kept = [1, 1, 1, '退出码非零', false]
  assert.deepEqual(shape(jobRow(h, 1)), kept, 'the failed first check is written with the job')
  assert.match(String(h.sent[0]?.text), /第一次检查没跑成/)
  const home = process.env.DSH_HOME!
  h.dispose()
  assert.ok(apply(h.ctx, h.ctx.config))
  assert.deepEqual(shape(jobRow(h, 1)), kept, 'the reload keeps the first failure: the next one is the second of the streak')
  h.dispose()
  patchJson(home, 'jobs', (doc) => { doc.jobs[0].nextCheckAt = Date.now() + 400 })
  assert.ok(apply(h.ctx, h.ctx.config))
  await until('the next failed check sends the notice', () => h.sent.some((s: any) => String(s.op).startsWith('follow-failed:1:')))
  assert.match(String(h.sent.at(-1)?.text), /连续 2 次/)
  h.dispose()
})

// The daily limit is for unsolicited pushes: the answer to the owner, the read-back of a new job and a /follow answer spend none of it.
test('the read-back of a created job spends no push quota and still anchors the cooldown', async (t) => {
  const h = host(t, {})
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-1', text: '盯一下 CI' })
  imTurn(h, 's1', true)
  assert.equal((await createFrom(h, 's1')).text, '已告知用户，不要再复述')
  await until('the read-back is confirmed', () => h.state().day.lastConfirmedAt !== undefined)
  assert.deepEqual([h.sent.length, String(h.sent[0]?.op).startsWith('follow-create:1:'), h.state().day.count], [1, true, 0])
})

test('answers to the owner spend none of the daily limit: six of them leave the day to the pushes', async (t) => {
  // dailyLimit stays at its default of 6: six answers used to fill it, and the e2e run then saw follow-check skipped:limit and no failure notice until midnight.
  const h = host(t, { cooldownMinutes: 0 })
  for (let i = 1; i <= 6; i++) {
    ownerOpens(h, 's1', `第 ${i} 句`)
    endTurn(h, 's1', `回 ${i}`)
  }
  await settle()
  assert.deepEqual([h.sent.length, h.state().day.count], [6, 0], 'six answers sent, none counted')
  // turn/start is stamped with Date.now(): wait a few ms so the next turn starts after the owner's last message and is nobody's answer.
  await sleep(10)
  h.turn('s1', 'a push nobody asked for')
  await settle()
  assert.deepEqual([h.sent.length, h.sent.at(-1)?.text, h.state().day.count], [7, 'a push nobody asked for', 1], 'the seventh send is the day\'s first push')
  assert.equal(h.log().some((l: any) => l.event === 'skip' && l.reason === 'daily-limit'), false)
})

test('with dailyLimit 1 a requested answer goes out first, then the one push of the day, then the next push is skipped: daily-limit', async (t) => {
  const h = host(t, { cooldownMinutes: 0, dailyLimit: 1 })
  ownerOpens(h, 's1', '在吗')
  endTurn(h, 's1', '在')
  await settle()
  await sleep(10)
  h.turn('s1', 'the one push of the day')
  await settle()
  h.turn('s1', 'one more')
  await settle()
  assert.deepEqual(h.sent.map((s: any) => s.text), ['在', 'the one push of the day'])
  assert.deepEqual([h.state().day.count, h.log().filter((l: any) => l.event === 'skip' && l.reason === 'daily-limit').length], [1, 1])
})

test('a /follow answer spends no push quota either: with dailyLimit 1 the push after it still goes out', async (t) => {
  const h = host(t, { cooldownMinutes: 0, dailyLimit: 1 }, [], (home) => writeJobs(home, [row(1)]))
  ownerSays(h)
  await slash(h, '/follow list').p
  await settle()
  assert.deepEqual([h.sent.length, h.state().day.count], [1, 0])
  h.turn('s1', 'the one push of the day')
  await settle()
  assert.deepEqual([h.sent.length, h.sent.at(-1)?.text, h.state().day.count], [2, 'the one push of the day', 1])
})
