import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const ctx: any = {
    im: {
      chat: (key: string) => (chatExists && key === 'stub:1|user:owner' ? { key } : undefined),
      send: async (key: string, content: unknown, options: any) => {
        sent.push({ key, text: content, op: options?.operationId, quote: options?.quote })
        return sendStatus === 'confirmed' ? { status: 'confirmed' } : { status: sendStatus, error: sendStatus === 'failed' ? 'this chat does not allow active messages' : undefined }
      },
    },
    get: (n: string) => n === 'schedule' ? {
      list: async () => ({ items: tasks }),
      create: async (r: any) => {
        creates.push(r)
        if (createFails) throw new Error('boom')
        return { id: 'sched-' + creates.length, title: r.title, prompt: r.prompt, timing: r.timing, target: { kind: 'new_once', sessionId: 'session-' + creates.length, create: r.target.create }, status: 'active' }
      },
      edit: async (r: any) => { edits.push(r); if (editThrows) throw new Error('target Session "x" does not exist'); if (missAll) return { id: r.id, code: 'schedule_not_found' }; const ok = tasks.some((x) => x.id === r.id && x.target.create?.agentPreset === 'p'); return ok ? { ...r, status: 'paused' } : { id: r.id, code: 'schedule_not_found' } },
    } : undefined,
    tools: { register: (d: any) => { tools.set(d.name, d); return () => tools.delete(d.name) } },
    on: (e: string, h: (...a: any[]) => void) => { handlers.set(e, h); return () => handlers.delete(e) },
    effect: (body: () => () => void) => { dispose = body(); return dispose },
    config: { bot: 'stub:1', ownerOpenId: 'owner', preset: 'p', timeZone: 'UTC', ...config },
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
  return { ctx, emit, sent, edits, creates, tools, log, state, turn, handlers, dispose: () => dispose?.(), noChat: () => (chatExists = false), sendFails: (s = 'failed') => (sendStatus = s), missEdits: () => (missAll = true), throwEdits: () => (editThrows = true), failCreate: () => (createFails = true) }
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
    { id: 'd', target: { kind: 'session', sessionId: 'stranger' } },
  ])
  h.turn('s1', 'the paid turn goes out even though it hits the cap', 'completed', 'schedule-x')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(h.edits.map((e) => e.id).sort(), ['a', 'b', 'c'])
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

test('「做了 n」 settles in the im/message waterfall; other messages fall through to the dispatcher', async (t) => {
  const h = host(t, {})
  const owner = (key: string, text: string) => ({ chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key, text })
  h.emit('im/stored', owner('m-fb', '做了 7'))
  const waterfall = h.handlers.get('im/message')!
  let next = 0
  const through = () => { next++; return Promise.resolve({ kind: 'ignored' }) }
  assert.deepEqual(await waterfall({ message: owner('m-fb', '做了 7') }, through), { kind: 'handled', by: 'im-push' }, 'the feedback message is answered once, by im/stored')
  assert.equal(next, 0)
  assert.deepEqual(await waterfall({ message: owner('m-other', '帮我看下这个') }, through), { kind: 'ignored' }, 'everything else reaches the dispatch session')
  assert.equal(next, 1)
  assert.deepEqual(await waterfall({ message: owner('m-fb', '做了 7') }, through), { kind: 'ignored' }, 'an unknown number is not intercepted twice')
  assert.equal(next, 2)
  // No receipt (the gate held or refused it): the message goes on to the session.
  h.sendFails('failed')
  h.emit('im/stored', owner('m-fb3', '做了 7'))
  assert.deepEqual(await waterfall({ message: owner('m-fb3', '做了 7') }, through), { kind: 'ignored' }, 'nothing was answered, so the session answers')
  assert.equal(next, 3)
})

test('a feedback message pumped again after a reload is recognised by the job it closed', async (t) => {
  const h = host(t, {}, [], (home) => { mkdirSync(join(home, 'im-push'), { recursive: true }); writeFileSync(join(home, 'im-push', 'jobs.json'), JSON.stringify({ version: 1, nextN: 2, jobs: [{ n: 1, status: 'closed', origin: { chat: 'stub:1|user:owner', messageKey: 'm-0', text: 'w', at: 1 }, watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30, end: { kind: 'result' }, createdAt: 1, feedback: { kind: 'done', at: 2, messageKey: 'm-red' } }] })) })
  const waterfall = h.handlers.get('im/message')!
  let next = 0
  const through = () => { next++; return Promise.resolve({ kind: 'ignored' }) }
  assert.deepEqual(await waterfall({ message: { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-red', text: '做了 1' } }, through), { kind: 'handled', by: 'im-push' })
  assert.deepEqual(await waterfall({ message: { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-other', text: '做了 1' } }, through), { kind: 'ignored' }, 'a new message with the same words is not the closed one')
  assert.equal(next, 1)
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
  const h = host(t, { quietHours: '00:00-23:59' })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random() })
  for (let i = 1; i <= 6; i++) h.turn('s' + i, 'held ' + i, 'completed', 'sched-' + i)
  const held = h.state().held
  assert.equal(held.length, 5)
  assert.equal(held.at(-1).text, 'held 6')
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
