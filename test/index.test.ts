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
  assert.equal(refused.ok, false, 'rule 0 on a script check is refused before anything is sent')
  h.turn('job-1', 'CI is red, go look', 'completed', 'sched-wake')
  assert.equal(h.sent.length, 0, 'a refused report pushes nothing')
  const r1 = jobRow(h, 1)
  assert.equal(r1.pendingWake, undefined)
  assert.equal(r1.baseline, 'aaaa', 'the previous baseline is back so the change is seen again')
  assert.equal(r1.failures, 1)
  assert.equal(r1.status, 'active')
  assert.ok(r1.nextCheckAt > Date.now(), 'backed off')
  const wake = h.log().find((l: any) => l.event === 'follow-wake' && l.outcome === 'failed')
  assert.deepEqual([wake.reason, wake.job, wake.session], ['tool-rejected:rule-zero-not-failed', 1, 'job-1'])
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

test('a cancel feedback closes the job, drops the wake and answers 「已停 #n」', async (t) => {
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1, { pendingWake: { at: Date.now(), reason: 'changed' } })]))
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-stop', text: '别盯了 1' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(jobRow(h, 1).status, 'closed')
  assert.equal(jobRow(h, 1).pendingWake, undefined)
  assert.equal(h.sent.at(-1)?.text, '已停 #1')
})

test('a stop without a number closes the only watched job; with several watched it asks which; with none it says so', async (t) => {
  const one = host(t, {}, [], (home) => writeJobs(home, [row(1)]))
  one.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-a', text: '停' })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual([jobRow(one, 1).status, one.sent.at(-1)?.text], ['closed', '已停 #1'])
  const h = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2)]))
  const owner = (key: string, text: string) => ({ chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key, text })
  const waterfall = h.handlers.get('im/message')!
  const through = () => Promise.resolve({ kind: 'ignored' })
  h.emit('im/stored', owner('m-b', '别盯了'))
  assert.deepEqual(await waterfall({ message: owner('m-b', '别盯了') }, through), { kind: 'handled', by: 'im-push' })
  assert.deepEqual([h.sent.at(-1)?.text, jobRow(h, 1).status, jobRow(h, 2).status], ['在盯的有 #1 #2，回「停 1」', 'active', 'active'], 'two watched: nothing closes')
  for (const [text, receipt] of [['停 2', '已停 #2'], ['不盯了 1', '已停 #1'], ['不要盯了 1', '#1 已经关闭了'], ['停 1', '#1 已经关闭了'], ['别盯了 2', '#2 已经关闭了']] as [string, string][]) {
    h.emit('im/stored', owner('m-' + text, text))
    assert.deepEqual(await waterfall({ message: owner('m-' + text, text) }, through), { kind: 'handled', by: 'im-push' }, text)
    assert.equal(h.sent.at(-1)?.text, receipt, text)
  }
  assert.deepEqual([jobRow(h, 1).status, jobRow(h, 2).status], ['closed', 'closed'])
  const live = host(t, {}, [], (home) => writeJobs(home, [row(1), row(2)]))
  for (const [text, receipt] of [['做了 1', '已记下：跟进任务 #1 做完了'], ['没用 2', '已记下：跟进任务 #2 的结果没用']] as [string, string][]) {
    live.emit('im/stored', owner('m-' + text, text))
    assert.equal(live.sent.at(-1)?.text, receipt, text)
  }
  const gone = host(t, {}, [], (home) => writeJobs(home, [row(1, { status: 'closed' })]))
  gone.emit('im/stored', owner('m-c', '停 1'))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(gone.sent.at(-1)?.text, '#1 已经关闭了')
  gone.emit('im/stored', owner('m-d', '停'))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(gone.sent.at(-1)?.text, '现在没有在盯的任务')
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
  assert.equal((await tool.execute({ n: 1, rule: 0, text: 'x' }, { agent: { session: { id: 'job-1' } } })).ok, false, 'rule 0 needs a script failure')
  h.turn('job-1', 'ok then', 'completed', 'sched-wake')
  const failed = h.log().filter((l: any) => l.event === 'follow-wake' && l.outcome === 'failed').at(-1)
  assert.match(String(failed.reason), /^tool-rejected:rule-zero-not-failed/)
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

test('closing a job by feedback removes its check script; a directory under the script name is left alone and the close still happens', async (t) => {
  const script = { kind: 'script', path: 'job-1.run', sha256: '', interpreter: '/bin/sh' }
  const h = host(t, {}, [], (home) => {
    writeJobs(home, [row(1, { check: script }), row(2, { check: { ...script, path: 'job-2.run' } })], 3)
    mkdirSync(join(home, 'im-push', 'checks'), { recursive: true })
    writeFileSync(join(home, 'im-push', 'checks', 'job-1.run'), '#!/bin/sh\n', { mode: 0o700 })
    // A directory where the script should be: not a script, so it is not removed and the close does not fail.
    mkdirSync(join(home, 'im-push', 'checks', 'job-2.run'))
  })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-done', text: '做了 1' })
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-stop', text: '别盯了 2' })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual([jobRow(h, 1).status, jobRow(h, 2).status], ['closed', 'closed'])
  assert.throws(() => statSync(join(process.env.DSH_HOME!, 'im-push', 'checks', 'job-1.run')))
  assert.ok(statSync(join(process.env.DSH_HOME!, 'im-push', 'checks', 'job-2.run')).isDirectory(), 'the directory is not ours to remove')
  assert.equal(h.log().some((l: any) => l.event === 'error' && l.job === 2), false, 'nothing to log')
  assert.ok(h.log().some((l: any) => l.event === 'follow-feedback' && l.job === 2 && l.outcome === 'cancel'), 'the close itself is not disturbed')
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
  assert.deepEqual(String(c.text).split('\n'), ['在盯：CI，每 30 分钟看一次', '现在：还没有可报的', '有动静会以「#1」开头发你。回「停」结束。'], '§2.1 read-back')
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
  h.emit('session/event', { id: 's1' }, { type: 'user/message', data: { source: { kind: 'im' }, content: [{ type: 'text', text: '<im-chat key="stub:1|user:owner" source="stub" type="direct" />\n<im-message>盯一下 CI</im-message>' }] } })
  const readEvents = async () => []
  const out = await h.tools.get('follow_create')!.execute({ watch: 'CI', goal: 'CI 绿', check: { kind: 'model', question: 'CI 红了吗' }, everyMinutes: 30, notify: { rules: [{ text: 'CI 连续红了 3 次' }] }, end: { kind: 'result' } }, { agent: { session: { id: 's1', header: { cwd: '/tmp/wd' }, readEvents } } })
  assert.equal(out.text, '已告知用户，不要再复述')
  assert.equal(jobRow(h, 1).origin?.messageKey, 'm-1')
  assert.equal(h.log().find((l: any) => l.event === 'follow-create' && l.outcome === 'ok')?.proof, 'live', 'the event names the live proof')
})

test('the dispatch session\'s bare turn text (a dot or nothing) is dropped before it reaches the owner; anything else, and every own send, goes on', async (t) => {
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
  const otherChat: any = { chat: 'stub:1|group:1', options: {}, content: '.' }
  await hook(otherChat, async () => { next++ })
  assert.deepEqual([real.drop, own.drop, otherChat.drop, next], [undefined, undefined, undefined, 3])
  assert.equal(h.log().filter((l) => l.event === 'send' && l.op === 'turn-text' && l.outcome === 'dropped').length, 4)
})
