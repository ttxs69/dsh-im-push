import assert from 'node:assert/strict'
import { chmodSync, linkSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { allocateJob, assertInsideChecks, checkJob, exhausted, fmtLocal, jobForSession, loadJobs, nextCheckAt, resolveCheckPath, saveJobs, type Check, type Job, type JobsFile } from '../src/jobs.ts'
import { describeJob, wakePrompt } from '../src/follow.ts'
import { describeSource, GIT_PINNED, runScript, sha256Of, writeScript } from '../src/script.ts'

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
  const landed = (name: string, body: string, extra: Partial<Extract<Check, { kind: 'script' }>> = {}): Extract<Check, { kind: 'script' }> => {
    writeFileSync(join(checks, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
    return { kind: 'script', path: name, ...describeSource(readFileSync(join(checks, name), 'utf8')), ...extra }
  }
  return { dir, checks, script, landed, file: join(dir, 'jobs.json') }
}

const job = (extra: Partial<Job> = {}): Job => ({
  n: 1, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯着' }, watch: 'X', goal: '盯 X', everyMinutes: 30,
  check: { kind: 'model', question: '?' }, end: { kind: 'result' }, notify: { rules: [{ text: 'CI 红了' }] }, pushes: { date: '2026-12-20', count: 0 }, ...extra,
})

/** A script check row whose identity fields are whatever the named file currently holds. */
const sh = (extra: Record<string, unknown> = {}): Check => ({ kind: 'script', path: 'check.sh', sha256: 'x', interpreter: '/bin/sh', ...extra }) as Check

test('a missing jobs file is an empty list; numbers count from 1 and are never reused', (t) => {
  const h = home(t)
  const jobs = loadJobs(h.file)
  assert.deepEqual(jobs, { version: 2, nextN: 1, jobs: [] })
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
  writeFileSync(h.file, JSON.stringify({ version: 3, nextN: 1, jobs: [] }))
  assert.throws(() => loadJobs(h.file))
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: 1, jobs: [job()] }))
  // One bad row goes and is reported; the other rows still load.
  const dropped: string[] = []
  assert.deepEqual(loadJobs(h.file, { onDrop: (_j, why) => dropped.push(why) }).jobs, [])
  assert.deepEqual(dropped, ['bad number'])
  chmodSync(h.file, 0o000)
  assert.throws(() => loadJobs(h.file), 'unreadable')
})

test('job rows that break the field rules are dropped one by one and reported', (t) => {
  const h = home(t)
  const bad: [Partial<Job>, string][] = [
    [{ everyMinutes: 29 }, 'bad everyMinutes'],
    [{ check: sh({ path: '../../escape.sh' }) }, 'path outside'],
    [{ check: sh({ args: ['x'.repeat(201)] }) }, 'args out of bounds'],
    [{ check: sh({ args: Array(17).fill('x') }) }, 'args out of bounds'],
    [{ goal: '' }, 'bad goal'],
    [{ notify: { rules: [] } }, 'bad notify'],
    [{ notify: { rules: Array(6).fill({ text: 'CI 红了' }) } }, 'bad notify'],
    [{ notify: { rules: [{ text: 'x'.repeat(121) }] } }, 'bad notify rule'],
    [{ pushes: { date: 1, count: 0 } } as any, 'bad pushes'],
    [{ pushes: { date: 'd', count: -1 } }, 'bad pushes'],
    [{ pendingWake: { at: Date.now(), reason: 'whenever' } } as any, 'bad pendingWake'],
    [{ lastCheckAt: 'now' } as any, 'bad lastCheckAt'],
    [{ lastCheckReason: 'nap' } as any, 'bad lastCheckReason'],
    [{ status: 'paused' as any }, 'bad status'],
    [{ origin: { chat: 'c' } as any }, 'bad origin'],
    [{ end: { kind: 'count', max: 0, done: 0 } }, 'bad end'],
    [{ end: { kind: 'until', at: 'soon' } as any }, 'bad end'],
   [{ failures: -1 }, 'bad failures'],
    [{ checkFailures: -1 }, 'bad checkFailures'],
    [{ checkFailures: 1.5 }, 'bad checkFailures'],
    [{ failureNotified: 'yes' } as any, 'bad failureNotified'],
    [{ lastFailure: null } as any, 'bad lastFailure'],
    [{ lastFailure: { at: 'now', kind: '退出码非零' } } as any, 'bad lastFailure'],
    [{ lastFailure: { at: 1, kind: '' } }, 'bad lastFailure'],
    [{ failureStreak: -1 }, 'bad failureStreak'],
    [{ failureStreak: 1.5 }, 'bad failureStreak'],
  ]
  const rows = bad.map(([over], i) => job({ n: i + 1, ...over }))
  rows.push(job({ n: bad.length + 1, status: 'reported', check: sh() }))
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: rows.length + 1, jobs: rows }))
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
  const out = await runScript(h.script('env.sh', 'echo "secret=[$DSH_PUSH_TEST_SECRET]"; env | cut -d= -f1 | sort'), [], { timeoutMs: 5_000 })
  assert.equal(out.ok, true, out.error)
  assert.ok(out.output.includes('secret=[]'), out.output)
  const keys = out.output.split('\n').filter((l: string) => l !== '' && l !== 'secret=[]' && !['PWD', 'SHLVL', '_'].includes(l))
  assert.deepEqual(keys, [...Array.from({ length: GIT_PINNED.length }, (_, i) => 'GIT_CONFIG_KEY_' + i), ...Array.from({ length: GIT_PINNED.length }, (_, i) => 'GIT_CONFIG_VALUE_' + i), 'GIT_ALLOW_PROTOCOL', 'GIT_ASKPASS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'PATH', 'PYTHONNOUSERSITE', 'PYTHONSAFEPATH'].sort())
  assert.equal(out.output.includes('DSH_PUSH_TEST_SECRET'), false)
})

test('first run records a baseline; an unchanged output is not a change; a changed or failing one is', async (t) => {
  const h = home(t)
  const out = join(h.dir, 'out.txt')
  writeFileSync(out, 'v1')
  const body = 'cat ' + JSON.stringify(out) + '; echo err >&2'
  const j = job({ check: h.landed('check.sh', body) })
  const first = await checkJob(j, h.checks, 0)
  assert.equal(first.changed, true, 'no baseline yet')
  assert.equal(first.reason, 'baseline')
  j.baseline = first.digest
  assert.equal((await checkJob(j, h.checks, 0)).reason, 'same')
  writeFileSync(out, 'v2')
  const changed = await checkJob(j, h.checks, 0)
  assert.equal(changed.changed, true)
  assert.notEqual(changed.digest, j.baseline)
  const failing = job({ check: sh({ path: 'missing.sh' }) })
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


test('prompts name the job, carry the output and the rules, and leave every instruction to the follow_report definition', () => {
  const m = wakePrompt(job(), { changed: true, reason: 'model' })
  assert.ok(m.includes('这是跟进任务 #1：X'))
  assert.ok(m.includes('?'))
  const s = wakePrompt(job({ check: sh({ path: 'c.sh', args: ['a b'] }) }), { changed: true, reason: 'same' })
  assert.ok(s.includes('脚本输出没有变化') && !s.includes('只回复一个句号'), s)
  assert.ok(!s.includes('<check-output>\n'), 'a same output hands over nothing')
  const c = wakePrompt(job({ check: sh({ path: 'c.sh' }) }), { changed: true, reason: 'changed', output: 'r1 未提交 2\n' })
  assert.ok(c.includes('<check-output>r1 未提交 2</check-output>'))
  assert.ok(c.includes('判断：这次的内容命中哪条规则？') && !c.includes('不要自己再运行脚本'), 'how to decide is said once, in the definition')
  const big = wakePrompt(job({ check: sh({ path: 'c.sh' }) }), { changed: true, reason: 'changed', output: 'x'.repeat(1_600) })
  assert.ok(big.includes('…（已截断）') && !big.includes('x'.repeat(1_600)))
  const f = wakePrompt(job({ check: sh({ path: 'c.sh' }) }), { changed: true, reason: 'script-failed', error: 'exit 1' })
  assert.ok(f.includes('脚本输出没有变化。') && !f.includes('检查脚本失败') && !f.includes('检查本身坏了'), f)
  const head = (j: ReturnType<typeof job>, deps?: Parameters<typeof describeJob>[1]) => describeJob(j, deps).split('\n')
  assert.equal(head(job({ end: { kind: 'count', max: 3, done: 1 } }))[0], '#1 盯着：X')
  assert.equal(head(job({ end: { kind: 'count', max: 3, done: 1 } }))[1], '每 30 分钟看一次（最多推 3 次）。会推：CI 红了')
  const until = job({ end: { kind: 'until', at: Date.UTC(2026, 11, 21, 16, 5) }, nextCheckAt: Date.UTC(2026, 11, 21, 8, 0), failures: 2 })
  const u = head(until, { timeZone: 'Asia/Shanghai' })
  assert.equal(u[0], '#1 盯着：X')
  assert.equal(u[1], '每 30 分钟看一次（盯到 12-22 00:05），下次 12-21 16:00，已连续失败 2 次。会推：CI 红了')
  assert.equal(u.length, 3, u.join(' / '))
  assert.ok(head({ ...until, status: 'reported' }, { timeZone: 'Asia/Shanghai' })[0].startsWith('#1 已出结果，已结束。盯着：X'))
 assert.equal(fmtLocal(Date.UTC(2026, 0, 2, 3, 4), 'Not/AZone'), '2026-01-02T03:04:00.000Z')
  const failed = job({ check: sh({ path: 'c.sh' }), checkFailures: 2, failures: 2, lastFailure: { at: Date.UTC(2026, 11, 22, 10, 18), kind: 'timeout' } })
  assert.ok(head(failed, { timeZone: 'Asia/Shanghai' })[1].includes('已连续失败 2 次检查（脚本超时，上次 12-22 18:18）'), head(failed, { timeZone: 'Asia/Shanghai' })[1])
  assert.ok(head({ ...failed, lastFailure: undefined })[1].includes('已连续失败 2 次检查。会推'), 'without lastFailure only the count is said')
  assert.ok(head({ ...failed, checkFailures: 0 })[1].includes('已连续失败 2 次。会推'), 'a wake failure keeps the old wording')
  const unknown = head({ ...failed, lastFailure: { at: Date.UTC(2026, 11, 22, 10, 18), kind: '/Users/x/.dsh token=abc' } }, { timeZone: 'Asia/Shanghai' })[1]
  assert.ok(unknown.includes('已连续失败 2 次检查（原因未知，上次 12-22 18:18）'), unknown)
  assert.equal(/Users\/x|token=abc/.test(unknown), false, 'a kind that is not a known one is never echoed')
})

test('next lookup covers only active jobs; the session lookup knows every job', () => {
  const jobs: JobsFile = { version: 2, nextN: 4, jobs: [
    job({ n: 1, nextCheckAt: 20 }),
    job({ n: 2, nextCheckAt: 10, sessionId: 's2' }),
    job({ n: 3, status: 'reported', nextCheckAt: 0 }),
  ] }
  assert.equal(nextCheckAt(jobs), 10)
  assert.equal(jobForSession(jobs, 'nope'), undefined)
  jobs.jobs[2].sessionId = 's3'
  assert.equal(jobForSession(jobs, 's3')?.n, 3, 'a reported job is still recognised by its session, so its late turns are dropped')
})
test('a script edited after landing is not run: the check fails with that one reason and no output', async (t) => {
  const h = home(t)
  const check = writeScript(h.checks, 3, '#!/bin/sh\necho original\n')
  const j = job({ check })
  assert.equal((await checkJob(j, h.checks, 0)).reason, 'baseline')
  writeFileSync(join(h.checks, 'job-3.run'), '#!/bin/sh\necho tampered\n')
  const out = await checkJob(j, h.checks, 0)
  assert.equal(out.reason, 'script-failed')
  assert.equal(out.error, 'script modified since creation')
  assert.equal(out.output, undefined)
})

test('an old shell row (path job-<n>.run, a real #!/bin/sh) still runs; a node row runs the file its row names', async (t) => {
  const h = home(t)
  const state = join(h.dir, 'state.txt')
  writeFileSync(state, 'v1')
  // The row as 0.3.3 wrote it: path job-1.run, identity filled in by upgradeJob at load.
  writeFileSync(join(h.checks, 'job-1.run'), '#!/bin/sh\ncat "$1"\n', { mode: 0o700 })
  const old = job({ check: h.landed('job-1.run', 'cat "$1"', { args: [state] }) })
  const first = await checkJob(old, h.checks, 0)
  assert.equal(first.reason, 'baseline')
  old.baseline = first.digest
  writeFileSync(state, 'v2')
  assert.equal((await checkJob(old, h.checks, 0)).reason, 'changed')
  const node = realpathSync(process.execPath)
  const check = writeScript(h.checks, 2, '#!' + node + '\nimport { readFileSync } from "node:fs"; process.stdout.write(readFileSync(process.argv[2], "utf8"))\n', { args: [state] })
  const j = job({ n: 2, check })
  j.baseline = (await checkJob(j, h.checks, 0)).digest
  writeFileSync(state, 'v3')
  const out = await checkJob(j, h.checks, 0)
  assert.deepEqual([out.reason, out.output, out.error], ['changed', 'v3', undefined], 'the run is the file the row names, by its shebang')
  // A node script edited after landing is refused before node sees it, the same as a shell script.
  writeFileSync(join(h.checks, 'job-2.mjs'), readFileSync(join(h.checks, 'job-2.mjs'), 'utf8') + '// edited\n')
  const edited = await checkJob(j, h.checks, 0)
  assert.deepEqual([edited.reason, edited.error, edited.output], ['script-failed', 'script modified since creation', undefined])
})

test('checkJob scrubs script output and error text before truncating and names the rules that hit', async (t) => {
  const h = home(t)
  const j = job({ check: h.landed('check.sh', 'echo see https://u:pw@github.com/o/r; echo home=' + JSON.stringify(process.env.HOME) + '/x') })
  const out = await checkJob(j, h.checks, 0)
  assert.ok(out.output)
  assert.ok(out.output.includes('github.com/o/r'), out.output)
  assert.ok(!out.output.includes('u:pw'), out.output)
  assert.ok(out.output.includes('~/x') && !out.output.includes((process.env.HOME ?? '') + '/x'), out.output)
  assert.deepEqual(out.scrubbed, ['url-credentials', 'home'])
  const failing = job({ check: h.landed('fail.sh', 'echo token=abcdefgh12345678 >&2; exit 3') })
  const err = await checkJob(failing, h.checks, 0)
  assert.equal(err.reason, 'script-failed')
  assert.equal(err.error, 'exit 3', 'the error is the runner\'s verdict, never stderr')
  assert.equal(err.scrubbed, undefined)
  // The tampered branch scrubs too: the message carries the home path.
  const tamperedJob = job({ check: h.landed('t.sh', 'echo one') })
  assert.equal((await checkJob(tamperedJob, h.checks, 0)).reason, 'baseline')
  writeFileSync(join(h.checks, 't.sh'), '#!/bin/sh\necho two')
  const tampered = await checkJob(tamperedJob, h.checks, 0)
  assert.equal(tampered.reason, 'script-failed')
  assert.ok(!String(tampered.error).includes(process.env.HOME ?? '/no/home'), tampered.error)
  assert.equal(tampered.scrubbed, undefined, 'a message without a secret has no hit')
  // The thrown branch (a path that cannot resolve) scrubs too: the message carries the path.
  const secretPath = job({ check: { ...tamperedJob.check, path: 'token=abcdefgh12345678' } as typeof tamperedJob.check })
  const thrown = await checkJob(secretPath, h.checks, 0)
  assert.equal(thrown.reason, 'script-failed')
  assert.ok(!String(thrown.error).includes('abcdefgh12345678'), thrown.error)
  assert.ok(thrown.scrubbed?.includes('assignment'), JSON.stringify(thrown.scrubbed))
  const big = job({ check: h.landed('big.sh', 'i=0; while [ $i -lt 40 ]; do i=$((i+1)); echo "commit $i is red on main, tests failed in ci"; done; echo https://a:b@x.io/') })
  const o = await checkJob(big, h.checks, 0)
  assert.ok(o.output?.endsWith('…（已截断）') && (o.output?.length ?? 0) < 1_520 && !o.output.includes('a:b@'), o.output)
})

test('a v1 row is upgraded in memory on every load, never rewritten; a disallowed interpreter drops it', (t) => {
  const h = home(t)
  h.script('check.sh', 'echo hi')
  const v1 = { n: 1, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯着' }, watch: 'W', check: { kind: 'script', path: 'check.sh' }, everyMinutes: 5, end: { kind: 'result' }, sessionId: 's', firstReport: { status: 'pending', attempts: 2, lastSkip: 'budget' }, pendingWake: { at: 5, reason: 'first' } }
  const venv = join(h.dir, 'venv', 'bin')
  mkdirSync(venv, { recursive: true })
  writeFileSync(join(venv, 'python'), '')
  const v2 = { ...v1, n: 2, check: { kind: 'script', path: 'repo.sh' } }
  writeFileSync(join(h.checks, 'repo.sh'), '#!' + join(venv, 'python') + '\nprint(1)\n')
  const raw = JSON.stringify({ version: 1, nextN: 3, jobs: [v1, v2] })
  writeFileSync(h.file, raw)
  const dropped: [number, string][] = []
  const loaded = loadJobs(h.file, { checksDir: h.checks, home: h.dir, timeZone: 'UTC', onDrop: (j, reason) => dropped.push([(j as Job).n, reason]) })
  assert.equal(readFileSync(h.file, 'utf8'), raw, 'not rewritten')
  assert.deepEqual(dropped, [[2, 'interpreter']])
  const j = loaded.jobs[0] as Job
  assert.equal(j.goal, 'W')
  assert.deepEqual(j.notify, { rules: [{ text: '脚本输出变了就报告' }] })
  assert.equal('firstReport' in j, false, 'the v1 firstReport field is dropped by the migration')
  assert.equal(j.pendingWake, undefined, 'a v1 first-report wake is no wake')
  assert.deepEqual(j.pushes, { date: new Date().toISOString().slice(0, 10), count: 0 })
  assert.equal(j.pendingWake, undefined)
  const c = j.check as Extract<Check, { kind: 'script' }>
  assert.equal(c.sha256, sha256Of(readFileSync(join(h.checks, 'check.sh'), 'utf8')))
  assert.equal(c.interpreter, realpathSync('/bin/sh'))
  // Bad v2 fields are still dropped like any other bad row.
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: 2, jobs: [{ ...v1, notify: { rules: [] } }] }))
  const again: string[] = []
  assert.equal(loadJobs(h.file, { checksDir: h.checks, onDrop: (_j, r) => again.push(r) }).jobs.length, 0)
  assert.deepEqual(again, ['bad notify'])
})

test('a row from before failure notices loads with one failed check counted, so its next failure notifies', (t) => {
  const h = home(t)
  h.script('check.sh', 'echo hi')
  // Written by 0.3.11: `failures` counts, `checkFailures` and `failureStreak` do not exist yet.
  const failing = { ...job({ n: 7 }), check: { kind: 'script', path: 'check.sh' }, failures: 3 }
  const healthy = { ...job({ n: 8 }), check: { kind: 'script', path: 'check.sh' } }
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: 9, jobs: [failing, healthy] }))
  const loaded = loadJobs(h.file, { checksDir: h.checks })
  const [a, b] = loaded.jobs as Job[]
  assert.deepEqual([a.checkFailures, a.failureStreak, a.failures], [1, 1, 3])
  assert.deepEqual([b.checkFailures, b.failureStreak], [undefined, undefined], 'a row without failures gets no streak')
})

test('jobForSession also recognises the session a pending wake reserved before the schedule entry exists', (t) => {
  const j: Job = { ...job(), n: 7, pendingWake: { at: 1, reason: 'changed', sessionId: 'reserved-7' } }
  const file: JobsFile = { version: 2, nextN: 8, jobs: [j] }
  assert.equal(jobForSession(file, 'reserved-7'), j)
  assert.equal(jobForSession(file, 'other'), undefined)
  const h = home(t)
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: 8, jobs: [{ ...j, turnsRan: '1' }] }))
  const dropped: string[] = []
  loadJobs(h.file, { onDrop: (_j, why) => dropped.push(why) })
  assert.deepEqual(dropped, ['bad turnsRan'])
  writeFileSync(h.file, JSON.stringify({ version: 2, nextN: 8, jobs: [{ ...j, pendingWake: { at: 1, reason: 'changed', sessionId: 5 } }] }))
  dropped.length = 0
  loadJobs(h.file, { onDrop: (_j, why) => dropped.push(why) })
  assert.deepEqual(dropped, ['bad pendingWake'])
})

test('a v1 file with a pending first-report wake loads as version 2 and the wake is gone', (t) => {
  const h = home(t)
  writeFileSync(h.file, JSON.stringify({ version: 1, nextN: 2, jobs: [{ ...job(), pendingWake: { at: 1, reason: 'first' } }] }))
  const loaded = loadJobs(h.file)
  assert.deepEqual([loaded.version, loaded.jobs.length, loaded.jobs[0].status, loaded.jobs[0].pendingWake], [2, 1, 'active', undefined])
  saveJobs(h.file, loaded)
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).version, 2, 'the next save writes the current version')
})

test('output that goes silent after the baseline is not a change: it becomes the baseline and the next words are', async (t) => {
  const h = home(t)
  const out = join(h.dir, 'out.txt')
  writeFileSync(out, 'first note')
  const j = job({ check: h.landed('check.sh', 'cat ' + JSON.stringify(out)) })
  const first = await checkJob(j, h.checks, 0)
  assert.equal(first.reason, 'baseline')
  j.baseline = first.digest
  writeFileSync(out, '')
  const silent = await checkJob(j, h.checks, 0)
  assert.deepEqual([silent.changed, silent.reason, silent.output], [false, 'same', undefined])
  j.baseline = silent.digest
  assert.equal((await checkJob(j, h.checks, 0)).reason, 'same')
  writeFileSync(out, 'changed for real')
  assert.equal((await checkJob(j, h.checks, 0)).reason, 'changed')
})
