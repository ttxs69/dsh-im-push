import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runDueChecks, startCheckTimer, type TimerDeps } from '../src/follow.ts'
import { apply, jobsFile } from '../src/index.ts'
import type { Job, JobsFile } from '../src/jobs.ts'

// A fake host for the follow tools: tools registered by name, a fake schedule that records creates, DSH_HOME in a temp dir.
function host(t: { after(f: () => void): void }, extra: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-follow-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  const handlers = new Map<string, (...a: any[]) => void>()
  const creates: any[] = []
  const tools = new Map<string, any>()
  let createFails = false
  const sent: { text: unknown; quote?: string; op?: string }[] = []
  const ctx: any = {
    im: {
      chat: (key: string) => (key === 'stub:1|user:owner' ? { key } : undefined),
      send: async (_key: string, content: unknown, options: any) => {
        sent.push({ text: content, quote: options?.quote, op: options?.operationId })
        return { status: 'confirmed' }
      },
    },
    get: (n: string) => n === 'schedule' ? {
      list: async () => ({ items: [], total: 0 }),
      create: async (r: any) => {
        creates.push(r)
        if (createFails) throw new Error('boom')
        return { id: 'sched-' + creates.length, title: r.title, prompt: r.prompt, timing: r.timing, target: { kind: 'new_once', sessionId: 'session-' + creates.length, create: r.target.create }, status: 'active' }
      },
      edit: async () => ({}),
    } : undefined,
    tools: { register: (d: any) => { tools.set(d.name, d); return () => tools.delete(d.name) } },
    on: (e: string, h: (...a: any[]) => void) => { handlers.set(e, h); return () => handlers.delete(e) },
    effect: (body: () => () => void) => body(),
    config: { bot: 'stub:1', ownerOpenId: 'owner', preset: 'p', timeZone: 'UTC', ...extra },
  }
  const seam = apply(ctx, ctx.config)!
  const emit = (e: string, ...a: any[]) => handlers.get(e)?.(...a)
  // The dispatch session's log as the caller check reads it: one user/message per stored owner message.
  const messages: any[] = []
  // Shape copied from the real host log (~/.dsh/sessions/.../im-*/session.v4.jsonl): a text part list wrapped in im-message.
  // The real host separates the two tags with a space, not a newline.
const relay = (header: string, text: string) => [{ type: 'text', text: header + ' <im-message seq="28" from="Sarace" time="10:05">' + text + '</im-message>' }]
  const userMessage = (content: unknown, source: unknown = { kind: 'im', form: 'relay' }) => ({ type: 'user/message', time: Date.now(), data: { id: 'u' + messages.length, role: 'user', content, source } })
  const owner = (text: string) => {
    const key = 'm-' + Math.random()
    messages.push(userMessage(relay('<im-chat key="stub:1|user:owner" source="im-connector:bot-x" type="direct" />', text)))
    emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key, text })
    return key
  }
  const jobs = () => JSON.parse(readFileSync(jobsFile(), 'utf8'))
  const sessionOf = (events: readonly any[]) => ({ id: 'dispatch', header: { cwd: '/tmp/wd' }, readEvents: async () => [...events] })
  const call = (name: string, args: any, exec: any = { agent: { session: sessionOf(messages) } }) => tools.get(name)!.execute(args, exec)
  // A turn on a session whose header carries no preset: only the job table can make it tracked.
  const turn = (id: string, text: string) => {
    const s = { id, header: {} }
    emit('session/event', s, { type: 'turn/start', data: { turn: 1 } })
    emit('session/event', s, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] }, usage: { inputTokens: 100 } } })
    emit('session/event', s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  }
  return { home, tools, creates, jobs, owner, call, emit, sent, turn, messages, userMessage, relay, sessionOf, failCreate: () => (createFails = true), wake: (n: number) => seam.wake(n), log: () => readFileSync(join(home, 'logs', 'im-push.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) }
}

test('follow_create allocates number 1, reserves a preset session through schedule.create and records it', async (t) => {
  const h = host(t)
  h.owner('盯着构建，有结果告诉我')
  const out = await h.call('follow_create', { watch: '构建有没有失败', check: { kind: 'model', question: '构建失败了吗' }, everyMinutes: 30 })
  assert.equal(out.ok, true)
  assert.equal(out.n, 1)
  assert.equal(h.creates.length, 1)
  const [c] = h.creates
  assert.deepEqual([c.target.kind, c.timing.kind], ['new_once', 'at'])
  assert.deepEqual(c.target.create, { agentPreset: 'p', cwd: '/tmp/wd' })
  assert.ok(c.prompt.includes('这是跟进任务 #1 的会话'))
  assert.ok(c.title.includes('#1'))
  const file = h.jobs()
  assert.equal(file.nextN, 2)
  const [job] = file.jobs
  assert.deepEqual([job.n, job.status, job.sessionId, job.scheduleId, job.end.kind, job.origin.text], [1, 'active', 'session-1', 'sched-1', 'result', '盯着构建，有结果告诉我'])
  assert.equal(job.nextCheckAt - Date.now() > 4 * 60_000, true, 'first check is one interval away')
})

test('a check script outside the checks directory, or a missing one, fails the creation and stores nothing', async (t) => {
  const h = host(t)
  h.owner('w')
  const outside = join(h.home, 'outside.sh')
  writeFileSync(outside, 'x')
  symlinkSync(outside, join(h.home, 'im-push', 'checks', 'escape.sh'))
  const bad = [
    { kind: 'script', path: '../outside.sh' },
    { kind: 'script', path: 'escape.sh' },
    { kind: 'script', path: 'nope.sh' },
    { kind: 'model' },
    { kind: 'bogus' },
  ]
  for (const check of bad) assert.equal((await h.call('follow_create', { watch: 'w', check, everyMinutes: 30 })).ok, false, JSON.stringify(check))
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 0 })).ok, false)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30, end: { kind: 'until', at: '2000-01-01T00:00:00Z' } })).ok, false)
  assert.equal((await h.call('follow_create', { watch: ' ', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })).ok, false)
  assert.equal(existsSync(jobsFile()), false, 'nothing was ever stored')
  assert.equal(h.creates.length, 0)
})

test('when schedule.create fails the job row is rolled back and the number is reusable', async (t) => {
  const h = host(t)
  h.owner('w')
  h.failCreate()
  const out = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  assert.equal(out.ok, false)
  assert.ok(out.text.includes('boom'))
  assert.deepEqual(h.jobs(), { version: 1, nextN: 1, jobs: [] })
})

test('no job without the owner message that asked for it', async (t) => {
  const h = host(t)
  const out = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  assert.equal(out.ok, false)
  assert.ok(out.text.includes('owner'))
})

test('follow_create refuses callers that are not the owner\'s IM dispatch session', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  const cases: [string, any[]][] = [
    ['web session', [h.userMessage('盯着构建', { kind: 'user' })]],
    ['other chat', [h.userMessage(h.relay('<im-chat key="stub:1|group:1" source="qq" type="group" />', '盯着构建'))]],
    ['no header', [h.userMessage('盯着构建')]],
    ['not the latest owner message', [h.userMessage(h.relay('<im-chat key="stub:1|user:owner" source="qq" type="private" />', '别的'))]],
    ['no user message', []],
  ]
  for (const [label, events] of cases) {
    const out = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 }, { agent: { session: h.sessionOf(events) } })
    assert.equal(out.ok, false, label)
    assert.ok(out.text.includes('owner'), label + ': ' + out.text)
  }
  const noLog = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 }, { agent: { session: { id: 'web', header: {} } } })
  assert.equal(noLog.ok, false)
  assert.equal(h.creates.length, 0)
  assert.equal(existsSync(jobsFile()), false)
})

test('skill catalog and clock messages after the IM turn do not hide the owner message; the result is the value, not the arguments', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  const events = [
    h.userMessage(h.relay('<im-chat key="stub:1|user:owner" source="qq" type="private" />', '盯着构建')),
    h.userMessage('<system-reminder>skill catalog</system-reminder>', { kind: 'skill-catalog' }),
    h.userMessage('Time sampled', { kind: 'time-context' }),
  ]
  const out = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 }, { agent: { session: h.sessionOf(events) } })
  assert.equal(out.ok, true, out.text)
  assert.equal(h.jobs().jobs[0]?.origin.text, '盯着构建')
  const rendered = h.tools.get('follow_list')!.output.render({ unexpected: 1 }, { ok: true, text: '正文' })
  assert.equal(JSON.stringify(rendered), JSON.stringify([{ type: 'text', text: JSON.stringify({ ok: true, text: '正文' }) }]))
})

test('at most 20 active follow jobs; everyMinutes has a lower bound per check kind; script args are bounded', async (t) => {
  const h = host(t)
  h.owner('w')
  for (let i = 0; i < 20; i++) assert.equal((await h.call('follow_create', { watch: 'w' + i, check: { kind: 'model', question: 'q' }, everyMinutes: 30 })).ok, true)
  const over = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  assert.equal(over.ok, false)
  assert.ok(over.text.includes('20'))
  assert.equal(h.jobs().jobs.length, 20)
  assert.equal((await h.call('follow_cancel', { n: 1 })).ok, true)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })).ok, true, 'a closed slot frees capacity')
  assert.equal((await h.call('follow_cancel', { n: 2 })).ok, true, 'room for the script checks below')
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 5 })).ok, false, 'model checks need at least 30 minutes')
  const script = join(h.home, 'im-push', 'checks', 'check.sh')
  writeFileSync(script, '#!/bin/sh\necho a\n')
  chmodSync(script, 0o755)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'script', path: 'check.sh' }, everyMinutes: 5 })).ok, true)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'script', path: 'check.sh' }, everyMinutes: 4 })).ok, false)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'script', path: 'check.sh', args: Array(17).fill('a') }, everyMinutes: 5 })).ok, false)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'script', path: 'check.sh', args: ['x'.repeat(201)] }, everyMinutes: 5 })).ok, false)
  chmodSync(script, 0o644)
  const noExec = await h.call('follow_create', { watch: 'w', check: { kind: 'script', path: 'check.sh' }, everyMinutes: 5 })
  assert.equal(noExec.ok, false)
  assert.ok(noExec.text.includes('executable'))
})

test('follow_list describes live jobs; follow_cancel closes by number and is idempotent', async (t) => {
  const h = host(t)
  h.owner('w')
  await h.call('follow_create', { watch: 'a', check: { kind: 'model', question: 'q' }, everyMinutes: 30, end: { kind: 'count', max: 3 } })
  await h.call('follow_create', { watch: 'b', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  const list = await h.call('follow_list', {})
  assert.ok(list.text.includes('#1 进行中 a（最多 3 次，已报 0）；下次检查 '))
  assert.ok(list.text.includes('#2 进行中 b（有结果即止）；下次检查 '))
  assert.ok(list.text.startsWith('检查计时器：在跑'), list.text)
  assert.equal(/\d{2}-\d{2} \d{2}:\d{2}/.test(list.text), true, 'local time, not ISO')
  assert.equal((await h.call('follow_cancel', { n: 9 })).ok, false)
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
  assert.equal(h.jobs().jobs[0].status, 'closed')
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '#1 已经关闭')
  assert.equal((await h.call('follow_list', {})).text.includes('已关闭 1 个'), true)
})
// ---- check timer ----

function timerHost(t: { after(f: () => void): void }, scriptOut: string[] = ['v1']) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-timer-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const checks = join(home, 'im-push', 'checks')
  mkdirSync(checks, { recursive: true })
  const script = join(checks, 'check.sh')
  let i = 0
  const write = () => writeFileSync(script, `#!/bin/sh\necho ${scriptOut[Math.min(i++, scriptOut.length - 1)]}\n`, { mode: 0o700 })
  write()
  let clock = 1_700_000_000_000
  const events: any[] = []
  const creates: any[] = []
  let failCreate = false
  const notified: [number, string][] = []
  const deps: TimerDeps = {
    jobs: { version: 1, nextN: 2, jobs: [] as Job[] } as JobsFile,
    checksDir: checks,
    now: () => clock,
    wakePending: new Set<number>(),
    save: () => {},
    emit: (r: any) => events.push(r),
    notify: (job: Job, reason: string) => notified.push([job.n, reason]),
    schedule: {
      create: async (r: any) => {
        creates.push(r)
        if (failCreate) throw new Error('target Session "s" does not exist.')
        return { id: 'w' + creates.length, status: 'active' }
      },
    },
  }
  const job = (over: Partial<Job> = {}): Job => ({
    n: 1, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯' }, watch: 'X', everyMinutes: 5,
    check: { kind: 'script', path: 'check.sh' }, end: { kind: 'count', max: 2, done: 0 },
    sessionId: 'session-1', scheduleId: 'sched-1', nextCheckAt: clock, ...over,
  } as Job)
  return { deps, events, creates, job, write, advance: (ms: number) => (clock += ms), fail: () => (failCreate = true), script, notified }
}

test('an unchanged script only moves nextCheckAt: no wake, no count, nothing told', async (t) => {
  const h = timerHost(t)
  const j = h.job()
  h.deps.jobs.jobs.push(j)
  await runDueChecks(h.deps) // first run: baseline only
  assert.equal(h.creates.length, 0, 'first observation wakes nobody')
  assert.equal(j.end.kind === 'count' && j.end.done, 0)
  assert.equal(j.baseline !== undefined && j.baseline.length, 16)
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 0, 'same digest: nothing new')
  assert.equal(j.nextCheckAt, h.deps.now() + 5 * 60_000)
  assert.equal(j.end.kind === 'count' && j.end.done, 0)
})

test('a changed script wakes the job session with the follow prompt and counts one report', async (t) => {
  const h = timerHost(t, ['v1', 'v2'])
  const j = h.job({ end: { kind: 'result' }, baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.write()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1)
  const [c] = h.creates
  assert.deepEqual(c.target, { kind: 'session', sessionId: 'session-1' })
  assert.equal(c.timing.kind, 'at')
  assert.ok(c.prompt.includes('这是跟进任务 #1：X'))
  assert.ok(c.prompt.includes('只输出一个句号'))
  assert.equal(h.deps.wakePending.has(1), true)
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-wake').map((e) => [e.outcome, e.reason]), [
    ['result', 'changed'],
  ])
})

test('a failed wake keeps the old baseline and counters so the next check tries again', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.deps.jobs.jobs[0] = { ...j, nextCheckAt: h.deps.now() }
  h.fail()
  await runDueChecks(h.deps)
  assert.equal(j.baseline, 'aaaaaaaaaaaaaaaa')
  assert.equal(j.end.kind === 'count' && j.end.done, 0)
  assert.equal(h.deps.wakePending.size, 0)
  assert.equal(h.events.at(-1).outcome, 'failed')
  assert.equal(h.events.at(-1).level, 'error')
  assert.equal(h.deps.jobs.jobs[0].failures, 1)
  assert.equal(h.deps.jobs.jobs[0].nextCheckAt, h.deps.now() + 5 * 60_000, 'next check one interval later')
})

test('consecutive script failures wake the model once, then back off without waking until a check succeeds', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  const wakes = () => h.creates.length
  const check = async (expectedFailures: number, expectedWaitMs: number, label: string) => {
    j.nextCheckAt = h.deps.now()
    const before = h.events.length
    await runDueChecks(h.deps)
    assert.equal(j.failures, expectedFailures, label)
    assert.equal(j.nextCheckAt, h.deps.now() + expectedWaitMs, label + ': wait')
    assert.equal(h.events.slice(before).filter((e) => e.event === 'follow-check').length, label === 'first failure' ? 0 : 1, label + ': one check event')
  }
  await check(1, 5 * 60_000, 'first failure')
  assert.equal(wakes(), 1, 'the first failure wakes the model once')
  h.deps.wakePending.clear()
  await check(2, 10 * 60_000, 'second failure: interval × 2')
  await check(3, 20 * 60_000, 'third failure: interval × 4')
  h.advance(5 * 3_600_000)
  for (const f of [4, 5, 6, 7]) await check(f, 5 * 60_000 * 2 ** (f - 1), `failure ${f}`)
  await check(8, 6 * 3_600_000, 'capped at six hours')
  assert.equal(wakes(), 1, 'no further wake while the script keeps failing')
  h.write()
  j.nextCheckAt = h.deps.now()
  await runDueChecks(h.deps)
  assert.equal(j.failures, 0, 'a successful check clears the run')
  assert.equal(wakes(), 2, 'and a change after success wakes again')
})

test('a job whose until passes while nothing changed closes without a wake; a reported job closes the same way', async (t) => {
  const h = timerHost(t)
  const j = h.job({ end: { kind: 'until', at: h.deps.now() + 1_000 } })
  h.deps.jobs.jobs.push(j)
  await runDueChecks(h.deps)
  assert.equal(j.status, 'active', 'not yet past until')
  h.advance(2_000)
  j.nextCheckAt = h.deps.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.status, j.nextCheckAt, h.creates.length], ['closed', undefined, 0])
  assert.deepEqual(h.notified, [[1, 'until']])
  const r = h.job({ n: 2, status: 'reported', sessionId: 'session-2', end: { kind: 'until', at: h.deps.now() + 60_000 }, nextCheckAt: undefined })
  h.deps.jobs.jobs.push(r)
  await runDueChecks(h.deps)
  assert.equal(r.status, 'reported', 'until not passed: stays reported')
  h.advance(120_000)
  await runDueChecks(h.deps)
  assert.equal(r.status, 'closed', 'reported job closed once until passed, with no check of its own')
  assert.equal(h.notified.at(-1)?.[0], 2)
})

test('a wake that is still pending is not stacked; a disposed plugin schedules nothing', async (t) => {
  const h = timerHost(t, ['a', 'b', 'c', 'd'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.write()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1)
  h.write()
  j.nextCheckAt = h.deps.now()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1, 'no second wake while the first has not run')
  assert.equal(h.events.at(-1).outcome, 'held')
  assert.equal(j.end.kind === 'count' && j.end.done, 1)
  h.deps.wakePending.clear()
  let disposed = true
  h.deps.disposed = () => disposed
  h.write()
  j.nextCheckAt = h.deps.now()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1, 'disposed: schedule.create is not called')
  assert.equal(h.events.at(-1).reason, 'disposed', JSON.stringify(h.events.slice(-2)))
  assert.equal(j.failures, 1)
  disposed = false
})

test('the tick skips checks while blocked and logs one line per change of state', async (t) => {
  const h = timerHost(t)
  let blocked: 'budget' | 'circuit' | 'limit' | undefined = 'budget'
  h.deps.blocked = () => blocked
  h.deps.schedule = undefined
  const j = h.job({ end: { kind: 'result' } })
  h.deps.jobs.jobs.push(j)
  const stop = startCheckTimer(h.deps)
  t.after(stop)
  await new Promise((r) => setTimeout(r, 30))
  j.nextCheckAt = h.deps.now()
  stop.poke()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(j.baseline, undefined, 'no script ran while blocked')
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-check').map((e) => e.reason), ['skipped:budget'])
  blocked = 'circuit'
  j.nextCheckAt = h.deps.now()
  stop.poke()
  await new Promise((r) => setTimeout(r, 350))
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-check').map((e) => e.reason), ['skipped:budget', 'skipped:circuit'])
  blocked = 'limit'
  j.nextCheckAt = h.deps.now()
  stop.poke()
  await new Promise((r) => setTimeout(r, 350))
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-check').map((e) => e.reason), ['skipped:budget', 'skipped:circuit', 'skipped:limit'], 'a spent push limit must not buy a model turn')
  blocked = undefined
  j.nextCheckAt = h.deps.now()
  stop.poke()
  const deadline = Date.now() + 3_000
  while (j.baseline === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  assert.notEqual(j.baseline, undefined, 'unblocked: the check runs')
})

test('a spent job closes on its next change without a model turn', async (t) => {
  const h = timerHost(t)
  const j = h.job({ end: { kind: 'count', max: 2, done: 2 }, baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  await runDueChecks(h.deps)
  assert.equal(j.status, 'closed')
  assert.equal(j.nextCheckAt, undefined)
  assert.equal(h.creates.length, 0)
  assert.equal(h.events.at(-1).event, 'follow-close')
  assert.deepEqual(h.notified, [[1, 'exhausted:changed']], 'the owner is told through notify, after the close event')
})

test('the timer fires at the earliest nextCheckAt and stops cleanly', async (t) => {
  const h = timerHost(t, ['a', 'b'])
  h.deps.now = () => Date.now()
  const start = Date.now()
  const j = h.job({ nextCheckAt: start + 40, baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  const stop = startCheckTimer(h.deps)
  t.after(stop)
  const deadline = Date.now() + 3_000
  while (h.creates.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  stop()
  assert.equal(h.creates.length, 1)
  assert.ok(j.nextCheckAt! - start >= 5 * 60_000 && j.nextCheckAt! - start < 5 * 60_000 + 1_000, `next check one interval after the tick: ${j.nextCheckAt! - start}`)
})

test('a job created after the timer started is checked at its own nextCheckAt, not on the minute grid', async (t) => {
  const h = timerHost(t, ['a', 'b'])
  h.deps.now = () => Date.now()
  const stop = startCheckTimer(h.deps)
  t.after(stop)
  await new Promise((r) => setTimeout(r, 30))
  const start = Date.now()
  h.deps.jobs.jobs.push(h.job({ nextCheckAt: start + 40, baseline: 'aaaaaaaaaaaaaaaa' }))
  stop.poke()
  const deadline = Date.now() + 3_000
  while (h.creates.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.creates.length, 1, 'the early timer fired for the late job')
  assert.ok(Date.now() - start < 2_000)
})
// ---- push ----

test('a job turn ends with "#n " in front of the text, marks the job reported and stores the result', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  await h.call('follow_create', { watch: '构建', check: { kind: 'model', question: '构建失败了吗' }, everyMinutes: 30 })
  await new Promise((r) => setTimeout(r, 10))
  h.turn('session-1', '。')
  assert.equal(h.sent.length, 0, 'the holder turn stays silent (full-width stop)')
  h.turn('session-1', '.')
  assert.equal(h.sent.length, 0)
  assert.equal(h.jobs().jobs[0].status, 'active')
  h.wake(1)
  h.turn('session-1', '。')
  assert.equal(h.sent.length, 0, 'a wake-up turn that says nothing is not pushed')
  assert.equal(h.jobs().jobs[0].status, 'active')
  h.wake(1)
  h.turn('session-1', '构建失败了，错误在 src/a.ts:12')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.sent.length, 1)
  assert.ok(String(h.sent[0].text).startsWith('#1 构建失败了'), String(h.sent[0].text))
  const [job] = h.jobs().jobs
  assert.deepEqual([job.status, job.result?.text.slice(0, 3)], ['reported', '#1 '])
})

test('a skipped push leaves the job active with its next check intact; a later wake can still report', async (t) => {
  const h = host(t, { dailyLimit: 1, cooldownMinutes: 0 })
  h.owner('盯着构建')
  await h.call('follow_create', { watch: '构建', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  await h.call('follow_create', { watch: '测试', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  h.wake(1)
  h.turn('session-1', '构建失败了')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.sent.length, 1, 'the first push of the day goes out')
  assert.equal(h.jobs().jobs[0].status, 'reported')
  const second = h.jobs().jobs[1].nextCheckAt
  h.wake(2)
  h.turn('session-2', '测试挂了')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.sent.length, 1, 'daily cap reached: nothing sent')
  const job = h.jobs().jobs[1]
  assert.deepEqual([job.status, job.result, job.nextCheckAt], ['active', undefined, second], 'still active, no result, next check unchanged')
  const skips = h.log().filter((e) => e.event === 'skip')
  assert.ok(skips.some((e) => e.reason === 'daily-limit' && e.job === 2), 'the skip is logged against the job: ' + JSON.stringify(skips))
})

test('a turn that is not the wake-up turn is dropped, also after the job closed', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  await h.call('follow_create', { watch: '构建', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  h.turn('session-1', '好的')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.sent.length, 0, 'a holder turn answering something else is not pushed')
  assert.equal(h.jobs().jobs[0].status, 'active')
  h.wake(1)
  assert.equal((await h.call('follow_cancel', { n: 1 })).ok, true)
  h.turn('session-1', '构建失败了')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.sent.length, 0, 'the late wake-up turn of a closed job pushes nothing')
  assert.equal(h.jobs().jobs[0].status, 'closed')
  const skip = h.log().filter((e) => e.event === 'skip').map((e) => e.reason)
  assert.deepEqual(skip, ['follow-not-wake', 'follow-closed'])
})

test('a turn on a session nobody tracks is not pushed', async (t) => {
  const h = host(t)
  h.owner('hi')
  h.turn('stranger', 'hello')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.sent.length, 0)
})

test('a silent wake-up turn on a job whose until has passed closes it and pushes "#n 已停止盯"', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  const out = await h.call('follow_create', { watch: '构建', check: { kind: 'model', question: 'q' }, everyMinutes: 30, end: { kind: 'until', at: new Date(Date.now() + 80).toISOString() } })
  assert.equal(out.ok, true, out.text)
  await new Promise((r) => setTimeout(r, 150))
  h.wake(1)
  h.turn('session-1', '。')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].text, '#1 已停止盯：构建')
  assert.equal(h.jobs().jobs[0].status, 'closed')
  assert.deepEqual(h.log().filter((e) => e.event === 'follow-close').map((e) => e.reason), ['exhausted:silent'])
})
// ---- feedback ----

test('"做了 1" closes the reported job, records the feedback and confirms through the gate with a quote', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  await h.call('follow_create', { watch: '构建', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  h.wake(1)
  h.turn('session-1', '构建失败了')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.jobs().jobs[0].status, 'reported')
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'fb-1', text: '做了 1' })
  await new Promise((r) => setTimeout(r, 30))
  const ack = h.sent.at(-1)!
  assert.equal(ack.quote, 'fb-1')
  assert.equal(ack.text, '已记下：跟进任务 #1 做完了')
  assert.match(ack.op!, /^feedback:1:\d+$/, 'one operation id per receipt')
  assert.equal(h.log().filter((e) => e.event === 'follow-feedback-ack').at(-1)!.outcome, 'confirmed')
  const [job] = h.jobs().jobs
  assert.deepEqual([job.status, job.feedback?.kind, job.feedback?.messageKey], ['closed', 'done', 'fb-1'])
})

test('"做了 n" closes an active job too; a late wake for it is dropped', async (t) => {
  const h = host(t)
  h.owner('盯着构建')
  await h.call('follow_create', { watch: '构建', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  h.wake(1)
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'fb-a', text: '做了 1' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.jobs().jobs[0].status, 'closed')
  assert.equal(h.sent.at(-1)!.text, '已记下：跟进任务 #1 做完了')
  h.turn('session-1', '构建失败了')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.sent.length, 1, 'closed job: the push is not sent')
  assert.equal(h.jobs().jobs[0].status, 'closed')
})

test('"没用 1" records useless; an unknown number gets a quoted 「没有 #n」; no message key sends nothing', async (t) => {
  const h = host(t)
  h.owner('盯着')
  await h.call('follow_create', { watch: 'a', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  await h.call('follow_create', { watch: 'b', check: { kind: 'model', question: 'q' }, everyMinutes: 30 })
  h.wake(2)
  h.turn('session-2', '结果')
  await new Promise((r) => setTimeout(r, 30))
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'x', text: '做了 9' })
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual([h.sent.at(-1)!.text, h.sent.at(-1)!.quote], ['没有 #9', 'x'])
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, text: '没用 2' })
  assert.equal(h.jobs().jobs[1].status, 'reported', 'no message key: no feedback')
  assert.equal(h.sent.length, 2, 'push + 没有 #9 only')
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'fb-2', text: '没用 2' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.sent.at(-1)!.text, '已记下：跟进任务 #2 的结果没用')
  assert.deepEqual([h.jobs().jobs[1].status, h.jobs().jobs[1].feedback?.kind], ['closed', 'useless'])
  assert.equal(h.jobs().jobs[0].status, 'active')
  h.emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'fb-again', text: '做了 2' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.sent.at(-1)!.text, '#2 已经关闭了')
})
