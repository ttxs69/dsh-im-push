import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, jobsFile } from '../src/index.ts'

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
  const ctx: any = {
    im: { chat: (key: string) => (key === 'stub:1|user:owner' ? { key } : undefined), send: async () => ({ status: 'confirmed' }) },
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
  apply(ctx, ctx.config)
  const emit = (e: string, ...a: any[]) => handlers.get(e)?.(...a)
  const owner = (text: string) => emit('im/stored', { chat: { key: 'stub:1|user:owner' }, sender: { id: 'owner', self: false }, key: 'm-' + Math.random(), text })
  const jobs = () => JSON.parse(readFileSync(jobsFile(), 'utf8'))
  const call = (name: string, args: any, exec: any = { agent: { session: { id: 'dispatch', header: { cwd: '/tmp/wd' } } } }) => tools.get(name)!.execute(args, exec)
  return { home, tools, creates, jobs, owner, call, emit, failCreate: () => (createFails = true) }
}

test('follow_create allocates number 1, reserves a preset session through schedule.create and records it', async (t) => {
  const h = host(t)
  h.owner('盯着构建，有结果告诉我')
  const out = await h.call('follow_create', { watch: '构建有没有失败', check: { kind: 'model', question: '构建失败了吗' }, everyMinutes: 5 })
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
  for (const check of bad) assert.equal((await h.call('follow_create', { watch: 'w', check, everyMinutes: 5 })).ok, false, JSON.stringify(check))
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 0 })).ok, false)
  assert.equal((await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 5, end: { kind: 'until', at: '2000-01-01T00:00:00Z' } })).ok, false)
  assert.equal((await h.call('follow_create', { watch: ' ', check: { kind: 'model', question: 'q' }, everyMinutes: 5 })).ok, false)
  assert.equal(existsSync(jobsFile()), false, 'nothing was ever stored')
  assert.equal(h.creates.length, 0)
})

test('when schedule.create fails the job row is rolled back and the number is reusable', async (t) => {
  const h = host(t)
  h.owner('w')
  h.failCreate()
  const out = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 5 })
  assert.equal(out.ok, false)
  assert.ok(out.text.includes('boom'))
  assert.deepEqual(h.jobs(), { version: 1, nextN: 1, jobs: [] })
})

test('no job without the owner message that asked for it', async (t) => {
  const h = host(t)
  const out = await h.call('follow_create', { watch: 'w', check: { kind: 'model', question: 'q' }, everyMinutes: 5 })
  assert.equal(out.ok, false)
  assert.ok(out.text.includes('owner'))
})

test('follow_list describes live jobs; follow_cancel closes by number and is idempotent', async (t) => {
  const h = host(t)
  h.owner('w')
  await h.call('follow_create', { watch: 'a', check: { kind: 'model', question: 'q' }, everyMinutes: 5, end: { kind: 'count', max: 3 } })
  await h.call('follow_create', { watch: 'b', check: { kind: 'model', question: 'q' }, everyMinutes: 5 })
  const list = await h.call('follow_list', {})
  assert.ok(list.text.includes('#1 active a（最多 3 次，已报 0）'))
  assert.ok(list.text.includes('#2 active b（有结果即止）'))
  assert.equal((await h.call('follow_cancel', { n: 9 })).ok, false)
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
  assert.equal(h.jobs().jobs[0].status, 'closed')
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '#1 已经关闭')
  assert.equal((await h.call('follow_list', {})).text.includes('已关闭 1 个'), true)
})