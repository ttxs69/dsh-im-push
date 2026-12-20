import assert from 'node:assert/strict'
import { chmodSync, linkSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { allocateJob, assertInsideChecks, checkJob, describeJob, dueJobs, exhausted, fmtLocal, jobForSession, loadJobs, nextCheckAt, parseFeedback, resolveCheckPath, runScript, saveJobs, wakePrompt, type Job, type JobsFile } from '../src/jobs.ts'

function home(t: { after(f: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'im-push-jobs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const checks = join(dir, 'checks')
  mkdirSync(checks)
  const script = (name: string, body: string, mode = 0o700) => {
    const file = join(checks, name)
    writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode })
    return file
  }
  return { dir, checks, script, file: join(dir, 'jobs.json') }
}

const job = (extra: Partial<Job> = {}): Job => ({
  n: 1, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯着' }, watch: 'X', everyMinutes: 30,
  check: { kind: 'model', question: '?' }, end: { kind: 'result' }, ...extra,
})

test('a missing jobs file is an empty list; numbers count from 1 and are never reused', (t) => {
  const h = home(t)
  const jobs = loadJobs(h.file)
  assert.deepEqual(jobs, { version: 1, nextN: 1, jobs: [] })
  const a = allocateJob(jobs, job())
  const firstRow = jobs.jobs[0] as Job
  firstRow.status = 'closed'
  const b = allocateJob(jobs, job())
  assert.deepEqual([a.n, b.n, jobs.nextN], [1, 2, 3])
  saveJobs(h.file, jobs)
  assert.equal(statSync(h.file).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).jobs[1].n, 2)
  assert.deepEqual(loadJobs(h.file).jobs.map((j) => j.n), [1, 2])
})

test('an unreadable or malformed jobs file is an error, not an empty list', (t) => {
  const h = home(t)
  writeFileSync(h.file, '{not json')
  assert.throws(() => loadJobs(h.file))
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: 1, jobs: [] }))
  assert.throws(() => loadJobs(h.file))
  writeFileSync(h.file, JSON.stringify({ version: 1, nextN: 1, jobs: [job()] }))
  assert.throws(() => loadJobs(h.file), 'a job number at or past nextN would collide')
  chmodSync(h.file, 0o000)
  assert.throws(() => loadJobs(h.file), 'unreadable')
})

test('job rows that break the field rules are dropped one by one and reported', (t) => {
  const h = home(t)
  const bad: [Partial<Job>, string][] = [
    [{ everyMinutes: 29 }, 'bad everyMinutes'],
    [{ check: { kind: 'script', path: '../../escape.sh' } }, 'path outside'],
    [{ check: { kind: 'script', path: 'check.sh', args: ['x'.repeat(201)] } }, 'args out of bounds'],
    [{ check: { kind: 'script', path: 'check.sh', args: Array(17).fill('x') } }, 'args out of bounds'],
    [{ status: 'paused' as any }, 'bad status'],
    [{ origin: { chat: 'c' } as any }, 'bad origin'],
    [{ end: { kind: 'count', max: 0, done: 0 } }, 'bad end'],
    [{ end: { kind: 'until', at: 'soon' } as any }, 'bad end'],
    [{ failures: -1 }, 'bad failures'],
  ]
  const rows = bad.map(([over], i) => job({ n: i + 1, ...over }))
  rows.push(job({ n: bad.length + 1, status: 'reported', check: { kind: 'script', path: 'check.sh' } }))
  writeFileSync(h.file, JSON.stringify({ version: 1, nextN: rows.length + 1, jobs: rows }))
  const dropped: [number, string][] = []
  const loaded = loadJobs(h.file, { checksDir: h.checks, onDrop: (j, reason) => dropped.push([(j as Job).n, reason]) })
  assert.deepEqual(loaded.jobs.map((j) => j.n), [rows.length])
  assert.equal(dropped.length, bad.length)
  for (const [i, [, why]] of bad.entries()) assert.ok(dropped[i]![1].startsWith(why), JSON.stringify(dropped[i]) + ' expected ' + why)
})

test('the check path must stay inside the checks directory, also once symlinks are followed', (t) => {
  const h = home(t)
  const outside = join(h.dir, 'outside.sh')
  writeFileSync(outside, 'x')
  const ok = h.script('ok.sh', 'echo hi')
  assert.equal(resolveCheckPath('ok.sh', h.checks), ok)
  assert.equal(resolveCheckPath(ok, h.checks), ok)
  assert.throws(() => resolveCheckPath('../outside.sh', h.checks))
  assert.throws(() => resolveCheckPath(outside, h.checks))
  symlinkSync(outside, join(h.checks, 'escape.sh'))
  assert.throws(() => assertInsideChecks(join(h.checks, 'escape.sh'), h.checks), 'symlink leaving the checks dir')
  linkSync(outside, join(h.checks, 'hard.sh'))
  assert.equal(assertInsideChecks(join(h.checks, 'hard.sh'), h.checks), join(realpathSync(h.checks), 'hard.sh'), 'a hard link is a file inside the dir')
})

test('a check script sees only PATH, HOME and LANG, never the host\'s other variables', async (t) => {
  const h = home(t)
  process.env.DSH_PUSH_TEST_SECRET = 's3cret-token'
  t.after(() => delete process.env.DSH_PUSH_TEST_SECRET)
  const out = await runScript(h.script('env.sh', 'echo "secret=[$DSH_PUSH_TEST_SECRET]"; env | cut -d= -f1 | sort'), [], 5_000)
  assert.equal(out.ok, true, out.error)
  assert.ok(out.output.includes('secret=[]'), out.output)
  const keys = out.output.split('\n').filter((l) => l !== '' && l !== 'secret=[]' && !['PWD', 'SHLVL', '_'].includes(l))
  assert.deepEqual(keys, ['HOME', 'LANG', 'PATH'])
})

test('first run records a baseline; an unchanged output is not a change; a changed or failing one is', async (t) => {
  const h = home(t)
  const out = join(h.dir, 'out.txt')
  writeFileSync(out, 'v1')
  const file = h.script('check.sh', 'cat ' + JSON.stringify(out) + '; echo err >&2')
  const j = job({ check: { kind: 'script', path: 'check.sh' } })
  const first = await checkJob(j, h.checks, 0)
  assert.equal(first.changed, true, 'no baseline yet')
  assert.equal(first.reason, 'baseline')
  j.baseline = first.digest
  assert.equal((await checkJob(j, h.checks, 0)).reason, 'same')
  writeFileSync(out, 'v2')
  const changed = await checkJob(j, h.checks, 0)
  assert.equal(changed.changed, true)
  assert.notEqual(changed.digest, j.baseline)
  const failing = job({ check: { kind: 'script', path: 'missing.sh' } })
  const fail = await checkJob(failing, h.checks, 0)
  assert.equal(fail.reason, 'script-failed')
  assert.ok(fail.error)
})

test('a model check is always a change; end conditions are derived, never stored as a flag', async (t) => {
  const h = home(t)
  assert.equal((await checkJob(job(), h.checks, 0)).reason, 'model')
  assert.equal(exhausted(job({ end: { kind: 'count', max: 2, done: 1 } }), 0), false)
  assert.equal(exhausted(job({ end: { kind: 'count', max: 2, done: 2 } }), 0), true)
  assert.equal(exhausted(job({ end: { kind: 'until', at: 10 } }), 9), false)
  assert.equal(exhausted(job({ end: { kind: 'until', at: 10 } }), 10), true)
  assert.equal(exhausted(job({ end: { kind: 'result' } }), 1e12), false)
})


test('prompts name the job and tell the model to stay quiet when nothing is worth saying', () => {
  const m = wakePrompt(job(), { changed: true, reason: 'model' })
  assert.ok(m.includes('这是跟进任务 #1：X'))
  assert.ok(m.includes('?'))
  const s = wakePrompt(job({ check: { kind: 'script', path: 'c.sh', args: ['a b'] } }), { changed: true, reason: 'same' })
  assert.ok(s.includes('脚本输出变了') && s.includes('判断是否值得告诉用户，值得就给出结论，不值得只输出一个句号'))
  assert.ok(s.includes('c.sh "a b"'))
  assert.ok(!s.includes('<check-output>'), 'an unchanged script hands over nothing')
  const c = wakePrompt(job({ check: { kind: 'script', path: 'c.sh' } }), { changed: true, reason: 'changed', output: 'r1 未提交 2\n' })
  assert.ok(c.includes('<check-output>\nr1 未提交 2\n</check-output>'))
  assert.ok(c.includes('不要自己再运行脚本'), 'the job session may be sandboxed away from what the script reads')
  const big = wakePrompt(job({ check: { kind: 'script', path: 'c.sh' } }), { changed: true, reason: 'changed', output: 'x'.repeat(1_600) })
  assert.ok(big.includes('…（已截断）') && !big.includes('x'.repeat(1_600)))
  const f = wakePrompt(job({ check: { kind: 'script', path: 'c.sh' } }), { changed: true, reason: 'script-failed', error: 'exit 1' })
  assert.ok(f.includes('检查脚本运行失败：exit 1'))
  assert.equal(describeJob(job({ end: { kind: 'count', max: 3, done: 1 } })), '#1 进行中 X（最多 3 次，已报 1）；下次检查 待定')
  const until = job({ end: { kind: 'until', at: Date.UTC(2026, 11, 21, 16, 5) }, nextCheckAt: Date.UTC(2026, 11, 21, 8, 0), failures: 2 })
  assert.equal(describeJob(until, { timeZone: 'Asia/Shanghai' }), '#1 进行中 X（到 12-22 00:05）；下次检查 12-21 16:00；连续失败 2 次')
  assert.equal(describeJob({ ...until, status: 'reported' }, { timeZone: 'Asia/Shanghai' }), '#1 已汇报 X（到 12-22 00:05）；连续失败 2 次')
  assert.equal(fmtLocal(Date.UTC(2026, 0, 2, 3, 4), 'Not/AZone'), '2026-01-02T03:04:00.000Z')
})

test('feedback is only the exact 「做了 n」 or 「没用 n」', () => {
  assert.deepEqual(parseFeedback('做了 3'), { kind: 'done', n: 3 })
  assert.deepEqual(parseFeedback(' 没用12 '), { kind: 'useless', n: 12 })
  for (const bad of ['做了', '做了 a', '做了 3 谢谢', '', undefined, '做了 -1', '做了3。']) assert.equal(parseFeedback(bad), undefined, String(bad))
})

test('due and next lookups cover only active jobs; the session lookup knows every job', () => {
  const jobs: JobsFile = { version: 1, nextN: 4, jobs: [
    job({ n: 1, nextCheckAt: 20 }),
    job({ n: 2, nextCheckAt: 10 }),
    job({ n: 3, status: 'reported', nextCheckAt: 0 }),
  ] }
  assert.deepEqual(dueJobs(jobs, 15).map((j) => j.n), [2])
  assert.equal(nextCheckAt(jobs), 10)
  assert.equal(jobForSession(jobs, 'nope'), undefined)
  jobs.jobs[2].sessionId = 's3'
  assert.equal(jobForSession(jobs, 's3')?.n, 3, 'a reported job is still recognised by its session, so its late turns are dropped')
})
