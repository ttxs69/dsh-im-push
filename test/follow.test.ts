import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { ACTIVE_MAX, REPORT_TEXT_HARD_MAX, clipReport, type FollowDeps, type ReportPush, type ReportReject, registerFollowTools, runDueChecks, startCheckTimer, type TimerDeps, describeJob, wakePrompt, NOT_INSTRUCTION, readbackText, TOLD, failureText, type FailureKind } from '../src/follow.ts'
import { jobForSession } from '../src/jobs.ts'
import { type Check, JOB_PUSH_PER_DAY, type Job, type JobsFile, REPORT_TEXT_MAX, WAKE_TTL_MS } from '../src/jobs.ts'
import { emptyState } from '../src/state.ts'
import type { EventRecord, PushConfig, PushState } from '../src/types.ts'

const MODEL_CHECK = { kind: 'model', question: '构建失败了吗' } as const
/** A script check row as the loader validates it; the hash values do not matter here. */
const scriptCheck = (n: number) => ({ kind: 'script', path: `job-${n}.run`, sha256: '', interpreter: '/bin/sh' }) as const
const RULES = { rules: [{ text: '构建失败或测试挂了' }] }

// A fake host for the follow tools: registered tools by name, a fake schedule that records creates, a fixed clock.
function host(t: { after(f: () => void): void }, over: Partial<PushConfig> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-follow-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const checksDir = join(home, 'checks')
  mkdirSync(checksDir, { recursive: true })
  const tools = new Map<string, any>()
  const creates: any[] = []
  const events: EventRecord[] = []
  const pushes: { n: number; text: string }[] = []
  const rejected: [string | undefined, Job | undefined, ReportReject][] = []
  const jobs: JobsFile = { version: 2, nextN: 1, jobs: [] }
  /** How often the tool ended its own turn (exec.concludeTurn). */
  let concluded = 0
  let clock = 1_700_000_000_000
  /** A pinned turn start (newTurn); otherwise every call is its own turn. */
  let turnPinned: number | undefined
  let turnSeq = 0
  const config: PushConfig = { enabled: true, bot: 'b', ownerOpenId: 'o', preset: 'p', taskPreset: 'tp', timeZone: 'UTC', dailyLimit: 5, cooldownMinutes: 0, maxChars: 2000, dailyInputTokens: 1_000_000, maxTurnsPerDay: 50, ...over }
  const state: PushState = emptyState('2023-11-14')
  let failCreate: string | undefined
  let createReturn: unknown
  let quiet = false
  const pushResults: ReportPush[] = []
  /** What the plugin told the owner itself (deps.tellUser). */
  const told: { text: string; n: number }[] = []
  /** Failure notices handed to the host (deps.notifyFailure). */
  const failureNotices: [number, string][] = []
  let tellOk = true
  const deps: FollowDeps & Pick<TimerDeps, 'notifyFailure'> = {
    jobs, checksDir, now: () => clock, config, state, timeZone: 'UTC',
    schedule: {
      create: async (r: any) => {
        creates.push(r)
        if (failCreate) throw Object.assign(new Error('boom'), { code: failCreate })
        if (createReturn !== undefined) return createReturn
        return { id: 'sched-' + creates.length, target: { kind: 'new_once', sessionId: 'session-' + creates.length, create: r.target.create }, status: 'active' }
      },
    },
    caller: (exec) => (exec.agent?.session?.id === 'dispatch' || exec.agent?.session?.id === 'new-session' ? { ok: true, origin: { chat: 'c', messageKey: 'm', at: clock, text: '盯着构建' } } : { ok: false, reason: '跟进任务只能由 owner 在 IM 里发起：not owner' }),
    save: () => {},
    emit: (r) => events.push(r),
    pushReport: async (job, text) => {
      pushes.push({ n: job.n, text })
      return pushResults.shift() ?? { kind: 'send', reached: true }
    },
    reportRejected: (sessionId, job, code) => rejected.push([sessionId, job, code]),
    notifyFailure: (job, text) => failureNotices.push([job.n, text]),
    quiet: () => quiet,
    quietEnd: () => (quiet ? clock + 3_600_000 : undefined),
    turnInput: () => 0,
    turnStartedAt: () => (turnPinned ?? ++turnSeq),
    tellUser: async (text, n) => {
      told.push({ text, n })
      return tellOk
    },
  }
  registerFollowTools({ tools: { register: (d: any) => tools.set(d.name, d) } }, deps)
  /** follow_report is called from the job's session (woken() gives #1 'session-1'); everything else from the owner's. */
  const call = (name: string, args: any, session = name === 'follow_report' ? 'session-1' : 'dispatch') => tools.get(name)!.execute(args, { agent: { session: { id: session, header: { cwd: '/tmp/wd' } } }, concludeTurn: () => void concluded++ })
  const create = (args: Record<string, unknown> = {}, session?: string) => call('follow_create', { watch: '构建有没有失败', goal: '构建通过且测试全绿', check: MODEL_CHECK, everyMinutes: 30, notify: RULES, ...args }, session)
  const render = (name: string, args: unknown, value: unknown) => (tools.get(name)!.output.render(args, value) as { text: string }[]).map((p) => p.text).join('\n')
  /** A job woken by a check, as the tick leaves it. */
  const woken = (over: Partial<Job> = {}): Job => {
    const job: Job = {
      n: jobs.nextN, status: 'active', origin: { chat: 'c', messageKey: 'm', at: clock, text: '盯着' }, watch: 'X', goal: 'g', check: MODEL_CHECK, notify: { rules: [{ text: '构建失败了' }, { text: '测试挂了' }] },
      pushes: { date: '2023-11-14', count: 0 }, everyMinutes: 30, end: { kind: 'result' },
      sessionId: 'session-' + jobs.nextN, scheduleId: 's', nextCheckAt: clock + 1_800_000, pendingWake: { at: clock, reason: 'changed' }, ...over,
    }
    jobs.nextN += 1
    jobs.jobs.push(job)
    return job
  }
  return { tools, creates, events, pushes, rejected, told, failureNotices, jobs, config, state, call, create, render, woken, deps, checksDir, now: () => clock, advance: (ms: number) => (clock += ms), newTurn: () => (turnPinned = ++turnSeq), failCreate: (code = 'E') => (failCreate = code), clearFail: () => (failCreate = undefined), setCreateReturn: (v: unknown) => (createReturn = v), setQuiet: (q: boolean) => (quiet = q), concluded: () => concluded, setTell: (ok: boolean) => (tellOk = ok), pushNext: (r: ReportPush) => pushResults.push(r) }
}

const createArgs = { watch: '构建有没有失败', goal: '构建通过且测试全绿', check: MODEL_CHECK, everyMinutes: 30, notify: RULES }

test('the follow-create ok event carries the proof the caller verdict was built on, and nothing else does', async (t) => {
  const h = host(t)
  const ok = () => h.events.filter((e) => e.event === 'follow-create' && e.outcome === 'ok')
  assert.equal((await h.create()).ok, true)
  assert.equal(ok().length, 1)
  assert.equal('proof' in ok()[0]!, false, 'a caller verdict without proof adds no field')
  const live = h.deps.caller
  h.deps.caller = (exec) => ({ ...(live(exec) as { ok: true; origin: Job['origin'] }), proof: 'live' })
  assert.equal((await h.create()).ok, true)
  h.deps.caller = (exec) => ({ ...(live(exec) as { ok: true; origin: Job['origin'] }), proof: 'log' })
  assert.equal((await h.create()).ok, true)
  assert.deepEqual(ok().map((e) => e.proof), [undefined, 'live', 'log'])
})

test('follow_create runs the check once, tells the owner itself, creates no session and spends no turn', async (t) => {
  const h = host(t)
  const out = await h.create()
  assert.deepEqual([out.ok, out.n, out.text], [true, 1, TOLD], 'the model is told to stay silent; the plugin sent the read-back itself')
  assert.equal(h.creates.length, 0, 'no session: the first wake creates it')
  assert.equal(h.concluded(), 1, 'the plugin told the owner: the calling turn ends before the model can answer with a dot')
  const [job] = h.jobs.jobs
  assert.deepEqual([job.n, job.status, job.sessionId, job.goal, job.end.kind, job.notify.rules[0].text, job.pendingWake, job.pushes.count], [1, 'active', undefined, '构建通过且测试全绿', 'result', '构建失败或测试挂了', undefined, 0])
  assert.equal(job.nextCheckAt, h.now() + 30 * 60_000, 'the interval starts after the check')
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-create').map((e) => [e.outcome, e.job, e.reason]), [['ok', 1, 'every 30m empty']])
  assert.equal(h.events.filter((e) => e.event === 'follow-wake').length, 0)
  assert.equal(h.pushes.length, 0, 'nothing reaches the user without follow_report')
  assert.equal(h.render('follow_create', createArgs, out), TOLD, 'the read-back is not the model\'s to relay any more')
  assert.deepEqual(h.told, [{ n: 1, text: '在盯：构建有没有失败，每 30 分钟看一次\n现在：还没有可报的\n有动静会以「#1」开头发你。不想盯了发 /follow stop 1' }])
})

test('a script check is landed and run once; its output, its empty note, or its failure is the read-back', async (t) => {
  const h = host(t)
  const out = await h.create({ check: { kind: 'script', source: '#!/bin/sh\necho v1\n# empty: 没有新提交\n', args: ['-a'], cwd: '/tmp' }, everyMinutes: 5 })
  assert.equal(out.ok, true, out.text)
  assert.ok(existsSync(join(h.checksDir, 'job-1.run')), 'checks/job-1.run')
  const job = h.jobs.jobs[0]
  const sc = job.check as Extract<Check, { kind: 'script' }>
  assert.deepEqual([sc.kind, sc.args, sc.cwd, sc.emptyNote, job.failures, job.baseline?.length], ['script', ['-a'], '/tmp', '没有新提交', 0, 16])
  assert.equal(h.told[0].text, '在盯：构建有没有失败，每 5 分钟查一次\n现在：v1\n有动静会以「#1」开头发你。不想盯了发 /follow stop 1')
  await h.create({ watch: 'e', check: { kind: 'script', source: '#!/bin/sh\n# empty: 还没发布\n' }, everyMinutes: 5 })
  assert.ok(h.told[1].text.includes('现在：还没发布\n'), h.told[1].text)
  await h.create({ watch: 'f', check: { kind: 'script', source: '#!/bin/sh\nexit 3\n' }, everyMinutes: 5 })
  assert.equal(h.told[2].text, '在盯：f，每 5 分钟查一次\n现在：第一次检查没跑成：脚本报错（退出码非零），会按间隔重试\n有动静会以「#3」开头发你。不想盯了发 /follow stop 3')
  assert.deepEqual([h.jobs.jobs[2].failures, h.jobs.jobs[2].baseline, existsSync(join(h.checksDir, 'job-3.run'))], [1, undefined, true], 'a failed first run still gets its job')
  assert.equal(readbackText(4, { watch: 'w', replaces: 2, check: { kind: 'script' }, everyMinutes: 5 }, { status: 'output', output: 'x'.repeat(299) + '👍' }, true), '在盯：w（接替 #2），每 5 分钟查一次\n现在：' + 'x'.repeat(299) + '…（现在是静默期，命中也等静默期结束一起发）\n有动静会以「#4」开头发你。不想盯了发 /follow stop 4', 'first 299 characters on a character boundary, then an ellipsis because something was cut')
  assert.equal(readbackText(4, { watch: 'w', check: { kind: 'script' }, everyMinutes: 120 }, { status: 'output', output: 'x'.repeat(300) }, false).split('\n')[0], '在盯：w，每 2 小时查一次', 'exactly the limit: nothing cut, no ellipsis; hours when the interval divides the hour')
  assert.equal(readbackText(4, { watch: 'w', check: { kind: 'script' }, everyMinutes: 5 }, { status: 'output', output: 'a\nb' }, false).split('\n')[1], '现在：a / b')
})

test('a node script job is created, its first run is the baseline, and a later change wakes it', async (t) => {
  const h = host(t)
  const state = join(h.checksDir, '..', 'state.txt')
  writeFileSync(state, 'green')
  const source = '#!' + realpathSync(process.execPath) + '\nimport { readFileSync } from "node:fs"; process.stdout.write(readFileSync(process.argv[2], "utf8"))\n'
  const out = await h.create({ watch: 'CI', check: { kind: 'script', source, args: [state] }, everyMinutes: 5 })
  assert.equal(out.ok, true, out.text)
  const job = h.jobs.jobs[0]
  const sc = job.check as Extract<Check, { kind: 'script' }>
  assert.equal(sc.path, 'job-1.mjs')
  assert.ok(existsSync(join(h.checksDir, sc.path)))
  assert.equal(h.told[0].text.split('\n')[1], '现在：green', 'the read-back is the first run, which execd the .mjs file')
  assert.deepEqual([job.failures, job.baseline?.length, job.lastCheckReason], [0, 16, undefined])
  h.advance(5 * 60_000)
  await runDueChecks(h.deps)
  assert.equal(job.pendingWake?.reason, undefined, 'same output: still the baseline')
  writeFileSync(state, 'BUILD FAILED')
  job.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([job.pendingWake?.reason, job.lastCheckReason, job.failures], ['changed', 'changed', 0])
})

test('bad arguments fail the creation with the model-facing message and store nothing', async (t) => {
  const h = host(t)
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ goal: ' ' }, /goal/],
    [{ check: { kind: 'bogus' } }, /script or model/],
    [{ check: { kind: 'model' } }, /question/],
    [{ check: { kind: 'model', question: 'q', source: '#!/bin/sh' } }, /只接受 question/],
    [{ check: { kind: 'script' } }, /source/],
    [{ check: { kind: 'script', source: '#!/bin/sh\n', cwd: 'relative' } }, /absolute/],
    [{ notify: { rules: [] } }, /1 to 5/],
    [{ notify: { rules: Array(6).fill({ text: '构建失败了' }) } }, /1 to 5/],
    [{ notify: { rules: [{ text: '短' }] } }, /6 to 120/],
    [{ notify: { rules: [{ text: '有变化就推送给我' }] } }, /具体结果/],
    [{ notify: {} }, /notify.rules/],
    [{ everyMinutes: 5 }, /30 to 1440/],
    [{ everyMinutes: 1441 }, /30 to 1440/],
    [{ everyMinutes: 15.5 }, /30 to 1440/],
    [{ end: { kind: 'count', max: 0 } }, /positive integer/],
    [{ end: { kind: 'until', at: '2000-01-01T00:00:00Z' } }, /future/],
    [{ end: { kind: 'bogus' } }, /result, count or until/],
    [{ replaces: 7 }, /没有编号为 7/],
  ]
  for (const [over, re] of bad) {
    const out = await h.create(over)
    assert.equal(out.ok, false, JSON.stringify(over))
    assert.match(out.text, re, JSON.stringify(over))
    assert.equal(h.render('follow_create', {}, out), out.text, 'the failure text is what the model sees')
  }
  assert.deepEqual(h.jobs, { version: 2, nextN: 1, jobs: [] })
  assert.equal(h.creates.length, 0)
  assert.deepEqual(readdirSync(h.checksDir), [], 'no script landed under any extension')
  assert.equal(h.events.filter((e) => e.event === 'follow-create' && e.outcome === 'failed').length, bad.length, 'one event per failure')
  assert.ok(h.events.filter((e) => e.event === 'follow-create').every((e) => e.cause === 'input'), "every refusal of the model's arguments says so")
})

test('no schedule service, a caller that is not the owner IM, a spent budget, or 20 active jobs: refused, logged, nothing stored', async (t) => {
  const h = host(t)
  const good = h.deps.schedule
  h.deps.schedule = undefined
  const noSchedule = await h.create()
  assert.match(noSchedule.text, /schedule service/)
  assert.equal(h.events.at(-1)!.reason, 'the host has no schedule service; follow jobs need dsh-schedule')
  assert.equal(h.events.at(-1)!.cause, 'internal', "a missing service is the plugin's fault, not the model's")
  h.deps.schedule = { create: async () => ({}) }
  const other = await h.create({}, 'web-session')
  assert.match(other.text, /owner/)
  assert.equal(h.events.at(-1)!.outcome, 'failed')
  assert.equal(h.events.at(-1)!.cause, 'caller', "a refused caller proof is the plugin's to answer for")
  h.deps.schedule = good
  h.state.day.turns = 50
  const turns = await h.create()
  assert.match(turns.text, /^今天的额度不够再建任务（剩余 0 轮 \/ \d+ token），零点恢复/)
  assert.equal(h.events.at(-1)!.reason, 'budget')
  assert.equal(h.events.at(-1)!.cause, 'budget', 'the event says whose refusal: a configured cap')
  h.state.day.turns = 0
  h.state.day.inputTokens = 1_000_000 - 10_000
  assert.match((await h.create()).text, /剩余 50 轮 \/ 10000 token/)
  h.state.day.inputTokens = 0
  for (let i = 0; i < ACTIVE_MAX; i++) { const r = await h.create(); assert.equal(r.ok, true, `i=${i} ${r.text}`) }
  const over = await h.create()
  assert.equal(over.ok, false)
  assert.equal(h.events.at(-1)!.cause, 'limit', 'a full active list is a limit, not the model getting the arguments wrong')
  assert.match(over.text, /20 follow jobs are already active/)
  assert.equal(h.jobs.jobs.length, ACTIVE_MAX)
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
  assert.equal((await h.create()).ok, true, 'a closed slot frees capacity')
})

test('a landing script that cannot be written rolls the row and the number back', async (t) => {
  const h = host(t)
  const fileAsDir = join(tmpdir(), 'im-push-not-a-dir-' + process.pid)
  writeFileSync(fileAsDir, '')
  h.deps.checksDir = join(fileAsDir, 'x')
  const thrown = await h.create({ check: { kind: 'script', source: '#!/bin/sh\necho a\n' }, everyMinutes: 5 })
  assert.equal(thrown.ok, false, thrown.text)
  assert.deepEqual([h.jobs.jobs.length, h.jobs.nextN], [0, 1])
  assert.equal(h.events.at(-1)!.cause, 'internal', 'a checks directory the plugin cannot write is the plugin\'s environment, not the model\'s fault')
})

test('a plugin exception inside follow_create leaves an internal failure event before it propagates', async (t) => {
  const h = host(t)
  h.deps.caller = async () => {
    throw new Error('proof source exploded')
  }
  await assert.rejects(() => h.create(), /proof source exploded/)
  const last = h.events.at(-1)!
  assert.deepEqual([last.event, last.outcome, last.cause, last.level], ['follow-create', 'failed', 'internal', 'error'])
  assert.match(String(last.reason), /proof source exploded/)
})

test('a script that does not parse is refused at creation: no row, no file, no first run; a script under an interpreter without a syntax check is refused too', async (t) => {
  const h = host(t)
  // The e2e case (2026-12-21): one extra quote. bash -n rejects it; running it might not.
  const bad = await h.create({ check: { kind: 'script', source: '#!/bin/bash\necho "v1\n', everyMinutes: 5 } })
  assert.equal(bad.ok, false)
  assert.match(bad.text, /^没有建任务：脚本没有通过语法检查。\n[^\n]*unexpected EOF/m, bad.text)
  assert.match(bad.text, /\n修正脚本后重新 follow_create$/)
  assert.equal(h.render('follow_create', {}, bad), bad.text, 'the model sees the refusal as the tool result')
  assert.deepEqual(h.jobs, { version: 2, nextN: 1, jobs: [] }, 'no row, the number is handed back')
  assert.deepEqual(readdirSync(h.checksDir), [], 'no file left in the checks dir')
  assert.deepEqual(h.told, [], 'the owner is not told about a job that never stood')
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-create').map((e) => [e.outcome, e.reason, e.cause]), [['script-syntax', 'invalid ' + basename(realpathSync('/bin/bash')), 'input']])

  const unknown = await h.create({ check: { kind: 'script', source: '#!/bin/cat\nprintf v1\\n\n', everyMinutes: 5 } })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.text, '没有建任务：解释器 cat 不受支持，脚本无法在创建时做语法检查。换用 bash / sh / zsh / node / python3 的 shebang 后重新 follow_create')
  assert.equal(h.events.at(-1)!.reason, 'unknown cat')
  assert.equal(h.events.at(-1)!.cause, 'input')
  assert.deepEqual([h.jobs.jobs.length, readdirSync(h.checksDir).length], [0, 0])

  const good = await h.create({ check: { kind: 'script', source: '#!/bin/bash\necho "v1"\n', everyMinutes: 5 } })
  assert.equal(good.ok, true, good.text)
  assert.deepEqual([good.n, h.deps.jobs.jobs[0]?.baseline?.length, h.events.at(-1)!.outcome], [1, 16, 'ok'], 'a valid script passes the check, runs once, and takes number 1')
})

test('a refused script leaves no half-created row for a later save or a restart', async (t) => {
  const h = host(t)
  /** What each save would have written to jobs.json. */
  const saved: JobsFile[] = []
  h.deps.save = () => saved.push({ ...h.jobs, jobs: h.jobs.jobs.map((j) => ({ ...j })) })
  assert.equal((await h.create()).ok, true, 'an earlier job of its own')
  const bad = await h.create({ check: { kind: 'script', source: '#!/bin/sh\nif then\n', everyMinutes: 5 } })
  assert.equal(bad.ok, false, bad.text)
  assert.deepEqual(saved.at(-1), { version: 2, nextN: 2, jobs: [h.jobs.jobs[0]] }, 'the rollback is saved: the last state on disk holds the standing job only and hands the number back')
  assert.equal((await h.create({ check: { kind: 'script', source: '#!/bin/sh\necho v1\n', everyMinutes: 5 } })).n, 2, 'the number is free again')
  if (existsSync('/opt/homebrew/bin/python3')) {
    // 2026-12-21: Homebrew python3 resolves to python3.15 and was refused as unsupported.
    const py = await h.create({ watch: 'py', check: { kind: 'script', source: '#!/opt/homebrew/bin/python3\nprint("v1")\n', everyMinutes: 5 } })
    assert.equal(py.ok, true, py.text)
    assert.match(h.told.at(-1)!.text, /现在：v1/)
  }
})

test('a model job created in quiet hours is created the same way; the read-back says pushes wait for the quiet period; replaces closes the old job', async (t) => {
  const h = host(t)
  h.setQuiet(true)
  const out = await h.create()
  assert.equal(out.ok, true, out.text)
  assert.equal(h.creates.length, 0)
  assert.equal(h.jobs.jobs[0].sessionId, undefined)
  assert.equal(h.render('follow_create', createArgs, out), TOLD)
  assert.equal(h.told[0].text, '在盯：构建有没有失败，每 30 分钟看一次\n现在：还没有可报的（现在是静默期，命中也等静默期结束一起发）\n有动静会以「#1」开头发你。不想盯了发 /follow stop 1')
  h.setQuiet(false)
  const second = await h.create({ watch: 'b', replaces: 1 })
  assert.ok(h.told[1].text.startsWith('在盯：b（接替 #1），'), h.told[1].text)
  assert.equal(h.jobs.jobs[0].status, 'closed')
  assert.equal(second.n, 2)
})

test('follow_list reads as owner-facing Chinese: three lines per active job, the timer only when stopped, no ended jobs; follow_cancel closes by number and is idempotent', async (t) => {
  const h = host(t)
  await h.create({ watch: 'a', end: { kind: 'count', max: 3 } })
  await h.create({ watch: 'b' })
  assert.equal((await h.call('follow_list', {})).text, ['#2 盯着：b', '每 30 分钟看一次，下次 11-14 22:43。会推：构建失败或测试挂了', '今天推了 0 条', '#1 盯着：a', '每 30 分钟看一次（最多推 3 次），下次 11-14 22:43。会推：构建失败或测试挂了', '今天推了 0 条'].join('\n'))
  assert.equal((await h.call('follow_cancel', { n: 9 })).ok, false)
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
  assert.equal(h.jobs.jobs[0].status, 'closed')
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '#1 已经关闭')
  assert.equal((await h.call('follow_list', {})).text, ['#2 盯着：b', '每 30 分钟看一次，下次 11-14 22:43。会推：构建失败或测试挂了', '今天推了 0 条'].join('\n'), 'a closed job is gone from the list')
  const empty = host(t)
  assert.equal((await empty.call('follow_list', {})).text, '没有在盯的任务')

test('follow_cancel: feedback done / useless is written on the row with the owner\'s message key; all closes every job; an unknown number answers 「没有 #n」', async (t) => {
  const h = host(t)
  await h.create({ watch: 'a' })
  await h.create({ watch: 'b' })
  await h.create({ watch: 'c' })
  assert.equal((await h.call('follow_cancel', { n: 1, feedback: 'done' })).text, '跟进任务 #1 已关闭')
  assert.deepEqual([h.jobs.jobs[0].status, h.jobs.jobs[0].feedback], ['closed', { kind: 'done', at: h.now(), messageKey: 'm' }])
  assert.equal((await h.call('follow_cancel', { n: 2, feedback: 'useless' })).text, '跟进任务 #2 已关闭')
  assert.equal(h.jobs.jobs[1].feedback?.kind, 'useless')
  assert.equal(h.events.filter((e) => e.event === 'follow-cancel').map((e) => e.reason).join(','), 'by-model:done,by-model:useless', 'the event carries what the owner said')
  assert.equal((await h.call('follow_cancel', { n: 7 })).text, '没有 #7')
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '#1 已经关闭', 'a closed job is closed again without a new feedback')
  assert.equal(h.jobs.jobs[0].feedback?.kind, 'done')
  assert.equal((await h.call('follow_cancel', { all: true })).text, '已关闭 #3')
  assert.deepEqual(h.jobs.jobs.map((j) => j.status), ['closed', 'closed', 'closed'])
  assert.equal((await h.call('follow_cancel', { all: true })).text, '现在没有在盯的任务')
  // A job that ended by itself takes the owner\'s word about its result and is not closed again.
  await h.create({ watch: 'd' })
  h.jobs.jobs[3].status = 'reported'
  assert.equal((await h.call('follow_cancel', { n: 4, feedback: 'done' })).text, '已记下：跟进任务 #4 做完了')
  assert.equal((await h.call('follow_cancel', { n: 4 })).text, '#4 已经结束（已出过结果）', 'a job that ended by itself is said to have ended, not closed')
})

test('follow_cancel: neither n nor all is refused; all with feedback also marks reported rows; a reported job answered by n says it ended', async (t) => {
  const h = host(t)
  await h.create({ watch: 'a' })
  await h.create({ watch: 'b' })
  const neither = await h.call('follow_cancel', {})
  assert.equal(neither.ok, false)
  assert.match(neither.text, /n|编号/)
  assert.match(neither.text, /all/)
  assert.deepEqual(h.jobs.jobs.map((j) => j.status), ['active', 'active'], 'a call without a target closes nothing')
  h.jobs.jobs[1].status = 'reported'
  assert.equal((await h.call('follow_cancel', { all: true, feedback: 'useless' })).text, '已关闭 #1')
  assert.deepEqual(h.jobs.jobs.map((j) => [j.status, j.feedback?.kind, j.feedback?.messageKey]), [['closed', 'useless', 'm'], ['reported', 'useless', 'm']], 'the reported row keeps its status and takes the feedback')
  const h2 = host(t)
  await h2.create({ watch: 'c' })
  h2.jobs.jobs[0].status = 'reported'
  const answered = await h2.call('follow_cancel', { n: 1 })
  assert.equal(answered.ok, true)
  assert.match(answered.text, /已经结束/)
  assert.doesNotMatch(answered.text, /已关闭/)
  assert.equal(h2.jobs.jobs[0].status, 'reported')
})

test('follow_create: at most three jobs per turn; the fourth is refused with a plain reason and a new turn starts the count over', async (t) => {
  const h = host(t)
  h.newTurn()
  for (let i = 0; i < 3; i++) assert.equal((await h.create({ watch: 'w' + i })).ok, true)
  const fourth = await h.create({ watch: 'w3' })
  assert.equal(fourth.ok, false)
  assert.match(fourth.text, /本轮/)
  assert.equal(h.jobs.jobs.length, 3)
  assert.equal(h.told.length, 3, 'nothing is told to the owner about the refused one')
  h.advance(60_000)
  h.newTurn()
  assert.equal((await h.create({ watch: 'w3' })).ok, true)
  assert.equal(h.jobs.jobs.length, 4)
})
  empty.deps.timerRunning = () => false
  assert.equal((await empty.call('follow_list', {})).text, '注意：检查没在跑，重启 dsh 后恢复\n没有在盯的任务', 'the timer is named only when it is stopped')
  empty.deps.timerRunning = () => true
  empty.woken()
  empty.jobs.jobs = [{ ...empty.jobs.jobs[0], status: 'reported', nextCheckAt: undefined }]
  for (let n = 2; n <= 5; n++) empty.jobs.jobs.push({ ...empty.jobs.jobs[0], n, status: 'reported', nextCheckAt: undefined })
  const list = (await empty.call('follow_list', {})).text.split('\n')
  assert.deepEqual(list, ['没有在盯的任务'], 'ended jobs are not listed')
  const j = h.woken({ check: { ...scriptCheck(1) }, lastCheckAt: h.now(), lastCheckReason: 'script-failed', failures: 2, everyMinutes: 120, pushes: { date: '2023-11-14', count: 2 }, result: { at: h.now(), text: '#9 x' } })
  assert.equal(describeJob(j, { timeZone: 'UTC', today: '2023-11-14' }), ['#3 盯着：X', '每 2 小时查一次，下次 11-14 22:43，已连续失败 2 次。会推：构建失败了；测试挂了', '今天推了 2 条，上次推 11-14 22:13'].join('\n'))
  assert.equal(describeJob({ ...j, pushes: { date: '2023-11-13', count: 2 } }, { today: '2023-11-14' }).includes('今天推了 0 条'), true)
  assert.equal(describeJob({ ...j, end: { kind: 'until', at: Date.UTC(2023, 11, 24, 16, 5) } }, { timeZone: 'UTC' }).split('\n')[1], '每 2 小时查一次（盯到 12-24 16:05），下次 11-14 22:43，已连续失败 2 次。会推：构建失败了；测试挂了')
})

// ---- follow_report ----
// ---- follow_report ----
test('follow_report refuses each bad call with its code, logs it, tells the host, and pushes nothing', async (t) => {
  const h = host(t)
  const j = h.woken()
  const cases: [ReportReject, any, string, Partial<Job> | undefined][] = [
    ['neither', { n: 1, text: 'x' }, 'dispatch', undefined],
    ['not-job-session', { n: 1, rule: 1, text: 'x' }, 'other-session', undefined],
    ['job-not-active', { n: 1, rule: 1, text: 'x' }, 'session-1', { status: 'closed' }],
    ['not-woken', { n: 1, rule: 1, text: 'x' }, 'session-1', { pendingWake: undefined } as any],
    ['rule-range', { n: 1, rule: 3, text: 'x' }, 'session-1', undefined],
    ['rule-range', { n: 1, rule: 0, text: 'x' }, 'session-1', undefined],
    ['rule-range', { n: 1, rule: -1, text: 'x' }, 'session-1', undefined],
    ['text-too-long', { n: 1, rule: 1, text: 'x'.repeat(REPORT_TEXT_HARD_MAX + 1) }, 'session-1', undefined],
    ['push-cap', { n: 1, rule: 1, text: 'x' }, 'session-1', { pushes: { date: '2023-11-14', count: JOB_PUSH_PER_DAY } }],
    ['budget', { n: 1, rule: 1, text: 'x' }, 'session-1', undefined],
  ]
  for (const [code, args, session, over] of cases) {
    const before = h.events.length
    const saved = { ...j, pendingWake: j.pendingWake, pushes: j.pushes, status: j.status }
    Object.assign(j, over ?? {})
    if (code === 'budget') h.state.day.turns = 50
    j.reportCalled = false
    const out = await h.call('follow_report', args, session)
    assert.equal(out.ok, false, code)
    assert.equal(h.rejected.at(-1)?.[2], code, code + ': the host is told')
    assert.equal(h.rejected.at(-1)?.[0], session)
    const ev = h.events.slice(before).filter((e) => e.event === 'follow-report')
    assert.deepEqual(ev.map((e) => [e.outcome, e.reason, e.level]), [['rejected', code, 'warn']], code)
    assert.equal(h.pushes.length, 0, code)
    assert.equal(j.reportCalled, code !== 'not-job-session', code + ': a rejected call counts as called, except from a session that is not the job\'s')
    Object.assign(j, { ...saved, pushes: { ...saved.pushes } })
    delete j.pendingWake
    if (saved.pendingWake) j.pendingWake = saved.pendingWake
    h.state.day.turns = 0
  }
})

test('rule 0 is rejected as rule-range, even after a script-failed wake', async (t) => {
  const h = host(t)
  const j = h.woken({ pendingWake: { at: h.now(), reason: 'script-failed' } })
  const refused = await h.call('follow_report', { n: 1, rule: 0, text: '脚本坏了' })
  assert.equal(refused.ok, false)
  assert.match(refused.text, /rule 必须是 1 到 2 的整数/)
  assert.equal(h.rejected.at(-1)?.[2], 'rule-range')
  assert.equal(h.pushes.length, 0)
  assert.equal(j.pendingWake?.reason, 'script-failed', 'a rejected report leaves the wake owed')
  assert.equal(j.reportCalled, true)
})

test('after three rejections in one wake the answer says stop; a new wake starts over', async (t) => {
  const h = host(t)
  const j = h.woken()
  const neither = '要给 rule：命中规则的编号'
  for (let i = 1; i <= 2; i++) assert.equal((await h.call('follow_report', { n: 1, text: 'x' })).text, neither)
  const third = await h.call('follow_report', { n: 1, text: 'x' })
  assert.equal(third.text, neither + '。本轮已拒绝 3 次，不要再调')
  j.pendingWake = { at: h.now() + 1, reason: 'changed' }
  assert.equal((await h.call('follow_report', { n: 1, text: 'x' })).text, neither)
})

test('an over-long report is cut at its last sentence end and sent; the event and the answer say it was cut', async (t) => {
  const h = host(t)
  const j = h.woken()
  const first = '构建失败了，测试也挂了'.repeat(12)
  const text = first + '。' + '字'.repeat(130) + '后面还有一句。'
  assert.ok(text.length > REPORT_TEXT_MAX)
  const out = await h.call('follow_report', { n: 1, rule: 1, text })
  assert.equal(out.ok, true, out.text)
  assert.equal(h.pushes[0].text, '#1 ' + first + '。…', 'cut right after the last full sentence that fits')
  assert.equal(h.events.at(-1)!.truncated, true)
  assert.equal(h.rejected.length, 0, 'nothing rejected: the first call goes through')
  assert.match(out.text, /已按句子截断发出；不要重发/)
  assert.equal(j.pushes.count, 1)
})

test('clipReport falls back to a pause mark, then to a hard cut, and always stays within the limit', () => {
  assert.deepEqual(clipReport('abc', 3), { text: 'abc', truncated: false })
  const comma = clipReport('a'.repeat(100) + '，' + 'b'.repeat(150), 200)
  assert.deepEqual([comma.text, comma.truncated, comma.text.length], ['a'.repeat(100) + '，…', true, 102])
  assert.equal(clipReport('a'.repeat(10) + '，' + 'b'.repeat(300), 200).text, 'a'.repeat(10) + '，' + 'b'.repeat(188) + '…', 'a pause mark that keeps too little is passed over')
  const hard = clipReport('a'.repeat(50), 20)
  assert.deepEqual([hard.text, hard.text.length], ['a'.repeat(19) + '…', 20])
  // CLIP_MIN_KEEP is 100, so use a max well above it here.
  assert.equal(clipReport('好。' + 'b'.repeat(130) + '，' + 'c'.repeat(150), 200).text, '好。' + 'b'.repeat(130) + '，…', 'a sentence end that keeps too little gives way to a later pause mark')
  assert.equal(clipReport('结论。' + 'y'.repeat(300), 200).text, '结论。' + 'y'.repeat(196) + '…', 'a 4-char headline is passed over; the hard cut keeps the body')
  assert.equal(clipReport('x'.repeat(5) + '\n' + 'y'.repeat(30), 20).text, 'x'.repeat(5) + '\n' + 'y'.repeat(13) + '…', 'with a tiny limit no mark keeps CLIP_MIN_KEEP, so the cut is hard')
  assert.equal(clipReport('👍'.repeat(150), 200).text, '👍'.repeat(99) + '…', 'a hard cut does not split a surrogate pair')
})

test('a report at the limit is sent whole; one at three times the limit is cut, one char more is refused', async (t) => {
  const h = host(t)
  const j = h.woken({ end: { kind: 'count', max: 5, done: 0 } })
  const word = (n: number) => '字'.repeat(n)
  assert.equal((await h.call('follow_report', { n: 1, rule: 1, text: word(REPORT_TEXT_MAX) })).text, '已交给发送')
  assert.equal(h.pushes[0].text, '#1 ' + word(REPORT_TEXT_MAX))
  assert.equal(h.events.at(-1)!.truncated, undefined)
  j.pendingWake = { at: h.now() + 1, reason: 'changed' }
  const edge = await h.call('follow_report', { n: 1, rule: 1, text: 'a'.repeat(REPORT_TEXT_HARD_MAX) })
  assert.deepEqual([edge.ok, h.pushes[1].text, h.events.at(-1)!.truncated], [true, '#1 <已隐去>', true], 'scrubbed first (the run is hidden as <已隐去>), then cut to the limit')
  j.pendingWake = { at: h.now() + 2, reason: 'changed' }
  const over = await h.call('follow_report', { n: 1, rule: 1, text: 'a'.repeat(REPORT_TEXT_HARD_MAX + 1) })
  assert.deepEqual([over.ok, h.rejected.at(-1)?.[2], h.pushes.length], [false, 'text-too-long', 2])
})

test('the tool descriptions state the text limit, the cut, and the three script rules', (t) => {
  const h = host(t)
  assert.match(h.tools.get('follow_report')!.parameters.properties.text.description, /先说事实，≤200 字；超了会被截断/)
  const create = String(h.tools.get('follow_create')!.description)
  for (const part of ['local and remote', 'compared and written back separately', '/tmp or $TMPDIR', 'named after the job', 'never under ~/.dsh', 'must not print secrets']) assert.ok(create.includes(part), part)
})

test('an accepted report is scrubbed, prefixed with #n, never suffixed with the rule, counted, and commits the result', async (t) => {
  const h = host(t)
  const j = h.woken({ pushes: { date: '2023-11-13', count: JOB_PUSH_PER_DAY } })
  const text = '构建失败了，token ghp_abcdefghijklmnopqrstuvwxyz0123456789 泄露在日志里，错误在 src/a.ts:12'
  const out = await h.call('follow_report', { n: 1, rule: 1, text: '  ' + text + '  ' })
  assert.deepEqual([out.ok, out.text], [true, '已交给发送'])
  const pushed = h.pushes[0].text
  assert.ok(pushed.startsWith('#1 构建失败了'), pushed)
  assert.equal(pushed.includes('ghp_abcdefghij'), false, 'the token is scrubbed before the host sees it')
  assert.equal(pushed, '#1 构建失败了，token <已隐去> 泄露在日志里，错误在 src/a.ts:12', 'no rule suffix (§2.2): the rule is the event log\'s')
  assert.equal(h.render('follow_report', {}, out), '已交给发送')
  assert.equal(j.pushes.count, 1, 'a push from another date reads as 0')
  // The wake stays until the host's turn-end handler clears it after a reported turn.
  assert.deepEqual([j.status, j.result?.text, j.pendingWake?.reason, j.reportCalled], ['reported', pushed, 'changed', true])
  assert.equal(h.events.filter((e) => e.event === 'follow-scrub').length, 1, 'the scrub is logged')
  assert.deepEqual([h.events.at(-1)!.event, h.events.at(-1)!.outcome, h.events.at(-1)!.op, h.events.at(-1)!.chars], ['follow-report', 'send', 'rule=1', pushed.length])
})

test('a held report is kept for the digest; a skipped or failed send restores the baseline, keeps the count and owes the wake again', async (t) => {
  const h = host(t)
  const j = h.woken({ check: scriptCheck(1), baseline: 'new', pendingWake: { at: h.now(), reason: 'changed', prevBaseline: 'old' } })
  h.pushNext({ kind: 'hold', reached: true })
  assert.deepEqual(await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' }), { ok: true, text: '已暂存，静默期结束后合并发出' })
  assert.deepEqual([j.status, j.pushes.count, j.baseline], ['reported', 1, 'new'])
  const k = h.woken({ check: scriptCheck(2), baseline: 'new', pendingWake: { at: h.now(), reason: 'changed', prevBaseline: 'old' } })
  h.pushNext({ kind: 'skip', reason: 'daily-limit' })
  const skip = await h.call('follow_report', { n: k.n, rule: 2, text: '测试挂了' }, 'session-2')
  assert.deepEqual([skip.ok, skip.text], [false, '没推出去：daily-limit'])
  assert.deepEqual([k.status, k.pushes.count, k.baseline, k.pendingWake, k.reportCalled], ['active', 0, 'old', undefined, true])
  assert.deepEqual([h.events.at(-1)!.outcome, h.events.at(-1)!.reason], ['skip', 'daily-limit'])
  h.pushNext({ kind: 'send', reached: false })
  k.pendingWake = { at: h.now(), reason: 'changed', prevBaseline: 'old' }
  const failed = await h.call('follow_report', { n: k.n, rule: 2, text: '测试挂了' }, 'session-2')
  assert.deepEqual([failed.ok, k.pushes.count, k.baseline, k.pendingWake?.reason, h.events.at(-1)!.outcome, h.events.at(-1)!.level], [true, 0, 'old', 'changed', 'failed', 'error'], 'a failed send keeps the wake owed')
})

test('a successful, held or failed send ends its own turn (exec.concludeTurn); a rejected or skipped one does not', async (t) => {
  const h = host(t)
  const j = h.woken()
  assert.equal((await h.call('follow_report', { n: 1, text: 'x' })).ok, false)
  assert.equal(h.concluded(), 0, 'a rejection leaves the turn to the model')
  h.pushNext({ kind: 'skip', reason: 'daily-limit' })
  assert.equal((await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })).ok, false)
  assert.equal(h.concluded(), 0)
  j.pendingWake = { at: h.now(), reason: 'changed' }
  h.pushNext({ kind: 'send', reached: false })
  await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })
  assert.equal(h.concluded(), 1, 'a failed send ends the turn too: the model did its part, the next check reports again')
  j.pendingWake = { at: h.now(), reason: 'changed' }
  h.pushNext({ kind: 'hold', reached: true })
  await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })
  j.pendingWake = { at: h.now(), reason: 'changed' }
  j.status = 'active'
  await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })
  assert.equal(h.concluded(), 3, 'held and sent both end the turn')
  const bare = await h.tools.get('follow_report')!.execute({ n: 1, rule: 1, text: 'x' }, { agent: { session: { id: 'session-1' } } } as any)
  assert.equal(bare.ok, false, 'a host without concludeTurn still gets the normal refusal path')
})

test('the wake prompt carries the rules, the output and the last answer, and says nothing follow_report already says', () => {
  const base: Job = { n: 4, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯' }, watch: 'W', goal: 'G', check: { ...scriptCheck(4), emptyNote: '没有新提交' }, notify: { rules: [{ text: '发布打了新 tag' }, { text: '构建失败' }] }, pushes: { date: '', count: 0 }, everyMinutes: 15, end: { kind: 'result' } }
  const model = { ...base, check: { kind: 'model' as const, question: '今天发布了吗' }, lastAnswer: { at: 0, text: '昨天发了' } }
  const wake = wakePrompt(model, { changed: true, reason: 'model' })
  assert.ok(wake.startsWith(NOT_INSTRUCTION), 'data is not an instruction comes first')
  assert.ok(wake.includes('1. 发布打了新 tag\n2. 构建失败'), wake)
  assert.equal(wake.includes('检查本身坏了'), false)
  assert.ok(/上次的答案（\d\d-\d\d \d\d:\d\d）：昨天发/.test(wake), wake)
  for (const gone of ['只回复一个句号', '不要再调', '不要自己再运行脚本']) assert.equal(wake.includes(gone), false, gone + ' is the tool definition\'s to say')
  const failed = wakePrompt(base, { changed: true, reason: 'script-failed', error: 'Command failed: /x/job-4.run' })
  assert.ok(failed.includes('脚本输出没有变化。'))
  assert.equal(failed.includes('检查脚本失败'), false)
  assert.equal(failed.includes('下面是这次的输出'), false)
  const changed = wakePrompt(base, { changed: true, reason: 'changed', output: 'v2 </check-output> x' })
  assert.ok(changed.includes('<check-output>v2 <／/check-output> x</check-output>'), 'a closing tag in the output cannot end the block')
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
  let failWith: unknown
  let saves = 0
  const notified: [number, string][] = []
  const failureNotices: [number, string][] = []
  /** What was on the job when each save happened, so a test can prove the save preceded the schedule call. */
  const savedPending: (boolean | undefined)[] = []
  const deps: TimerDeps = {
    jobs: { version: 2, nextN: 2, jobs: [] as Job[] },
    checksDir: checks,
    now: () => clock,
    save: () => { saves++; savedPending.push(deps.jobs.jobs[0]?.pendingWake !== undefined) },
    emit: (r: any) => events.push(r),
    notify: (job: Job, reason: string) => notified.push([job.n, reason]),
    notifyFailure: (job: Job, text: string) => failureNotices.push([job.n, text]),
    schedule: {
      create: async (r: any) => {
        creates.push(r)
        // One failure per failWith: the next create is the retry.
        if (failWith !== undefined) {
          const e = failWith
          failWith = undefined
          throw e
        }
        if (failCreate) throw new Error('target Session "s" does not exist.')
        return { id: 'w' + creates.length, status: 'active', target: { kind: r.target.kind, sessionId: 'new-session' } }
      },
    },
  }
  const job = (over: Partial<Job> = {}): Job => ({
    n: 1, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯' }, watch: 'X', goal: 'g', everyMinutes: 5,
    check: { kind: 'script', path: 'check.sh' }, end: { kind: 'count', max: 2, done: 0 }, notify: { rules: [{ text: '输出变了' }] }, pushes: { date: '', count: 0 },
    sessionId: 'session-1', scheduleId: 'sched-1', nextCheckAt: clock, ...over,
  } as Job)
  return { deps, events, creates, job, write, advance: (ms: number) => (clock += ms), fail: (on = true) => (failCreate = on), failWith: (e: unknown) => (failWith = e), saves: () => saves, savedPending, script, notified, failureNotices, now: () => clock }
}

test('an unchanged script only moves nextCheckAt: no wake, no count, nothing told', async (t) => {
  const h = timerHost(t)
  const j = h.job()
  h.deps.jobs.jobs.push(j)
  await runDueChecks(h.deps) // first run: baseline only
  assert.equal(h.creates.length, 0, 'first observation wakes nobody')
  assert.equal(j.end.kind === 'count' && j.end.done, 0)
  assert.equal(j.baseline !== undefined && j.baseline.length, 16)
  assert.deepEqual([j.lastCheckAt, j.lastCheckReason], [h.now(), 'baseline'])
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 0, 'same digest: nothing new')
  assert.equal(j.nextCheckAt, h.now() + 5 * 60_000)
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
  assert.equal(c.prompt.includes('只回复一个句号'), false)
  assert.ok(c.prompt.includes('<check-output>v2</check-output>'))
  assert.deepEqual([j.pendingWake?.reason, j.pendingWake?.prevBaseline, j.baseline !== 'aaaaaaaaaaaaaaaa'], ['changed', 'aaaaaaaaaaaaaaaa', true])
  assert.equal(j.reportCalled, false)
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-wake').map((e) => [e.outcome, e.reason]), [['result', 'changed']])
})

test('a failed wake keeps the old baseline and counters so the next check tries again', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.fail()
  await runDueChecks(h.deps)
  assert.equal(j.baseline, 'aaaaaaaaaaaaaaaa')
  assert.equal(j.end.kind === 'count' && j.end.done, 0)
  assert.equal(j.pendingWake, undefined)
  assert.equal(h.events.at(-1).outcome, 'failed')
  assert.equal(h.events.at(-1).level, 'error')
  assert.equal(j.failures, 1)
  assert.equal(j.nextCheckAt, h.now() + 5 * 60_000, 'next check one interval later')
})

test('a failing notice hand-off logs the error without the home path or a token in it', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  await runDueChecks(h.deps)
  h.deps.notifyFailure = () => {
    throw new Error(`cannot reach ${homedir()}/.dsh/im-push/jobs.json: token=abc123 refused`)
  }
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  const reason = String(h.events.find((e) => e.event === 'error')?.reason)
  assert.ok(reason.startsWith('follow-failure-notice: cannot reach'), reason)
  assert.equal(reason.includes(homedir()) || reason.includes('abc123'), false, 'the log gets neither the home path nor the token')
})

test('consecutive script failures never wake the model: back off, tell the owner once, and tell again after a recovery', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  const check = async (expectedFailures: number, expectedWaitMs: number, label: string) => {
    j.nextCheckAt = h.now()
    const before = h.events.length
    await runDueChecks(h.deps)
    assert.equal(j.failures, expectedFailures, label)
    assert.equal(j.checkFailures, expectedFailures, label + ': checkFailures')
    assert.equal(j.nextCheckAt, h.now() + expectedWaitMs, label + ': wait')
    assert.equal(h.creates.length, 0, label + ': the task model is never woken')
    assert.equal(j.pendingWake, undefined, label + ': no wake is owed')
    assert.equal(h.events.slice(before).filter((e) => e.event === 'follow-check').length, 1, label + ': one check event')
  }
  await check(1, 5 * 60_000, 'first failure')
  assert.deepEqual([h.failureNotices.length, j.failureStreak, j.lastFailure?.kind, j.failureNotified], [0, 1, '退出码非零', undefined], 'one failure is recorded but not told')
  await check(2, 10 * 60_000, 'second failure: interval × 2')
  assert.equal(h.failureNotices.length, 1, 'the second failure tells the owner')
  assert.deepEqual(h.failureNotices[0], [1, '#1 的检查连续 2 次没跑成（脚本报错（退出码非零）），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 1。'])
  assert.equal(j.failureNotified, true)
  await check(3, 20 * 60_000, 'third failure: interval × 4')
  assert.equal(h.failureNotices.length, 1, 'not told again in the same streak')
  h.advance(5 * 3_600_000)
  for (const f of [4, 5, 6, 7]) await check(f, 5 * 60_000 * 2 ** (f - 1), `failure ${f}`)
  await check(8, 6 * 3_600_000, 'capped at six hours')
  assert.equal(h.failureNotices.length, 1)
  assert.equal(h.creates.length, 0)
  h.write()
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(j.failures, 0, 'a successful check clears the run')
  assert.deepEqual([j.checkFailures, j.failureNotified, j.failureStreak], [0, false, 1], 'the streak counter stays for the next run')
  assert.equal(h.creates.length, 1, 'a change after success wakes again')
  h.advance(5 * 60_000)
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1, 'and only wakes once')
  delete j.pendingWake
  h.creates.length = 0
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.failures, j.checkFailures, j.failureStreak, h.failureNotices.length], [1, 1, 2, 1], 'a new streak starts and is not told yet')
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.failures, j.checkFailures, j.failureStreak, h.failureNotices.length], [2, 2, 2, 2], 'the second failure of the new streak is told again')
  assert.ok(h.failureNotices[1][1].includes('连续 2 次'))
  assert.equal(h.creates.length, 0)
})

test('a failed first check counts as the first failure, so the next failed tick tells the owner', async (t) => {
  const h = host(t)
  const out = await h.create({ watch: 'X', check: { kind: 'script', source: '#!/bin/sh\nexit 3\n' }, everyMinutes: 5 })
  assert.equal(out.ok, true, out.text)
  const j = h.jobs.jobs[0]
  assert.deepEqual([j.failures, j.checkFailures, j.failureStreak, j.lastFailure?.kind, j.failureNotified], [1, 1, 1, '退出码非零', false])
  assert.equal(h.failureNotices.length, 0)
  h.advance(5 * 60_000)
  await runDueChecks(h.deps)
  assert.deepEqual([j.failures, j.checkFailures, j.failureStreak, j.failureNotified], [2, 2, 1, true])
  assert.equal(h.failureNotices.length, 1)
  assert.ok(h.failureNotices[0][1].includes('#1 的检查连续 2 次没跑成（脚本报错（退出码非零））'))
  assert.equal(h.creates.length, 0)
})

test('a failed wake does not count as a script failure: failures 2 with checkFailures 1 tells nothing', async (t) => {
  const h = timerHost(t, ['v1', 'v2'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.write()
  h.fail(true)
  await runDueChecks(h.deps)
  assert.deepEqual([j.failures, j.checkFailures, h.failureNotices.length], [1, 0, 0], 'the failed wake is not a check failure')
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(j.pendingWake, undefined, 'a failed wake is already cleared')
  assert.equal(j.failures, 1)
  delete j.pendingWake
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  h.advance(5 * 60_000)
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.failures, j.checkFailures, j.failureStreak], [2, 1, 1], 'failures is shared, the notice follows only check failures')
  assert.equal(h.failureNotices.length, 0)
})

test('a check failure after the job closes count is still closed without a notice', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa', end: { kind: 'count', max: 2, done: 2 } })
  h.deps.jobs.jobs.push(j)
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  await runDueChecks(h.deps)
  assert.deepEqual([j.status, j.failures, j.checkFailures, h.failureNotices.length], ['closed', undefined, undefined, 0])
})

test('a job closed while checkJob is awaited writes nothing and tells nobody', async (t) => {
  const h = timerHost(t)
  const earlier = h.now() - 60_000
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa', lastCheckAt: earlier, day: { date: '2023-11-14', checks: 2, changed: 0, failed: 0 } })
  h.deps.jobs.jobs.push(j)
  h.advance(5 * 60_000)
  writeFileSync(h.script, '#!/bin/sh\nsleep 0.3\nexit 3\n', { mode: 0o700 })
  j.nextCheckAt = h.now()
  const tick = runDueChecks(h.deps)
  await new Promise((r) => setTimeout(r, 80))
  j.status = 'closed'
  delete j.nextCheckAt
  await tick
  assert.equal(j.status, 'closed')
  assert.equal(j.failures, undefined)
  assert.equal(j.checkFailures, undefined)
  assert.equal(j.failureStreak, undefined)
  assert.equal(j.failureNotified, undefined)
  assert.equal(j.lastFailure, undefined)
  assert.equal(j.nextCheckAt, undefined)
  assert.equal(j.lastCheckReason, undefined)
  assert.equal(j.lastCheckAt, earlier, 'the closed job keeps the time of its last real check')
  assert.deepEqual(j.day, { date: '2023-11-14', checks: 2, changed: 0, failed: 0 })
  assert.equal(h.failureNotices.length, 0)
  assert.equal(h.creates.length, 0)
})

test('an output-limit verdict is named as such, not as a non-zero exit', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  writeFileSync(h.script, '#!/bin/sh\nyes x | head -c 5000000\n', { mode: 0o700 })
  h.advance(5 * 60_000)
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.lastFailure?.kind, j.checkFailures], ['output-limit', 1])
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(h.failureNotices.length, 1)
  assert.ok(h.failureNotices[0][1].includes('脚本输出超过上限'), h.failureNotices[0][1])
})

test('a job whose until passes while nothing changed closes without a wake; a reported job closes the same way', async (t) => {
  const h = timerHost(t)
  const j = h.job({ end: { kind: 'until', at: h.now() + 1_000 } })
  h.deps.jobs.jobs.push(j)
  await runDueChecks(h.deps)
  assert.equal(j.status, 'active', 'not yet past until')
  h.advance(2_000)
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.status, j.nextCheckAt, h.creates.length], ['closed', undefined, 0])
  assert.deepEqual(h.notified, [[1, 'until']])
  const r = h.job({ n: 2, status: 'reported', sessionId: 'session-2', end: { kind: 'until', at: h.now() + 60_000 }, nextCheckAt: undefined })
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
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1, 'no second wake while the first has not run')
  assert.equal(h.events.at(-1).outcome, 'held')
  assert.equal(h.events.at(-1).reason, 'wake-pending')
  assert.equal(j.end.kind === 'count' && j.end.done, 0, 'a wake is not a report: count is by delivered reports')
  delete j.pendingWake
  let disposed = true
  h.deps.disposed = () => disposed
  h.write()
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1, 'disposed: schedule.create is not called')
  assert.equal((h.events.at(-1) as { reason?: string }).reason, 'disposed', JSON.stringify(h.events.slice(-2)))
  assert.equal(j.failures, 1)
  disposed = false
})

test('a job without a session gets one from its first wake (new_once, the task preset); later wakes go to that session', async (t) => {
  const h = timerHost(t)
  const j = h.job({ sessionId: undefined, scheduleId: undefined, nextCheckAt: h.now() + 10 * 60_000, check: { kind: 'model', question: '今天发布了吗' }, end: { kind: 'result' } })
  h.deps.jobs.jobs.push(j)
  h.deps.preset = 'im-push-task'
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 0, 'nothing before nextCheckAt')
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1)
  const [c] = h.creates
  assert.deepEqual([c.target.kind, c.target.create, c.timing.kind, c.title], ['new_once', { agentPreset: 'im-push-task' }, 'at', '跟进 #1：X'])
  assert.ok(c.prompt.includes('请回答——今天发布了吗'))
  assert.deepEqual([j.sessionId, j.scheduleId, j.pendingWake?.reason, j.nextCheckAt], ['new-session', 'w1', 'model', h.now() + 5 * 60_000])
  assert.equal(h.events.at(-1).outcome, 'result')
  delete j.pendingWake
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual(h.creates[1].target, { kind: 'session', sessionId: 'new-session' }, 'the second wake goes to the session the first one made')
})

test('a model check in quiet hours neither runs nor wakes; its next check is the end of the quiet period', async (t) => {
  const h = timerHost(t)
  const j = h.job({ check: { kind: 'model', question: 'q' }, end: { kind: 'result' }, sessionId: undefined, scheduleId: undefined })
  h.deps.jobs.jobs.push(j)
  h.deps.quiet = () => true
  h.deps.quietEnd = () => h.now() + 7 * 3_600_000
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.length, j.pendingWake, j.sessionId], [0, undefined, undefined])
  assert.deepEqual([j.lastCheckReason, j.lastCheckAt, j.nextCheckAt], ['quiet', h.now(), h.now() + 7 * 3_600_000])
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
  j.nextCheckAt = h.now()
  stop.poke()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(j.baseline, undefined, 'no script ran while blocked')
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-check').map((e) => e.reason), ['skipped:budget'])
  blocked = 'circuit'
  j.nextCheckAt = h.now()
  stop.poke()
  await new Promise((r) => setTimeout(r, 350))
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-check').map((e) => e.reason), ['skipped:budget', 'skipped:circuit'])
  blocked = 'limit'
  j.nextCheckAt = h.now()
  stop.poke()
  await new Promise((r) => setTimeout(r, 350))
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-check').map((e) => e.reason), ['skipped:budget', 'skipped:circuit', 'skipped:limit'], 'a spent push limit must not buy a model turn')
  blocked = undefined
  j.nextCheckAt = h.now()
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
test(`a wake older than WAKE_TTL is ended wherever the job's own next check lies: no failure, no backoff, the baseline comes back, the check runs again at once`, async (t) => {
  const h = timerHost(t, ['a', 'b'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa', everyMinutes: 240 })
  h.deps.jobs.jobs.push(j)
  h.write()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1)
  const fresh = j.baseline
  assert.notEqual(fresh, 'aaaaaaaaaaaaaaaa', 'the new output is the baseline while the wake is owed')
  assert.ok(j.pendingWake)
  assert.equal(j.nextCheckAt, h.now() + 240 * 60_000, 'the next check is one interval out')
  // The host reloaded between turn/start and turn/end: the wake's turn never runs. Ticks inside the TTL leave the job alone.
  h.advance(10 * 60_000)
  await runDueChecks(h.deps)
  assert.ok(j.pendingWake, 'inside the TTL the wake is still owed')
  assert.equal(h.creates.length, 1)
  // Past the TTL the wake is finished on the very next tick, hours before nextCheckAt, without touching nextCheckAt by hand.
  h.advance(WAKE_TTL_MS - 10 * 60_000 + 1)
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1)
  assert.deepEqual([j.failures, j.pendingWake, j.baseline, j.nextCheckAt! <= h.now()], [0, undefined, 'aaaaaaaaaaaaaaaa', true], 'no failure count, no backoff: the host never looked, the script is not to blame')
  assert.deepEqual([h.events.at(-1)!.event, h.events.at(-1)!.outcome, (h.events.at(-1) as { reason?: string }).reason], ['follow-wake', 'failed', 'wake-timeout'])
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 2, 'the change is looked at again on the next tick instead of waiting a backoff')
})

test('a wake whose schedule fails leaves the job as it was: no pending wake, the old baseline, the backoff wait', async (t) => {
  const h = timerHost(t, ['a', 'b'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.write()
  h.fail()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1, 'schedule.create was called once')
  assert.deepEqual([j.pendingWake, j.baseline, j.failures, j.nextCheckAt], [undefined, 'aaaaaaaaaaaaaaaa', 1, h.now() + 5 * 60_000])
  assert.equal(j.end.kind === 'count' && j.end.done, 0)
  assert.equal(h.events.at(-1).outcome, 'failed')
})

test('the pending wake is saved before the schedule entry is created, and the reserved session is the job\'s from then on', async (t) => {
  const h = timerHost(t, ['a', 'b'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  h.write()
  await runDueChecks(h.deps)
  assert.deepEqual([h.savedPending[0], h.savedPending.every(Boolean), h.creates.length, jobForSession(h.deps.jobs, 'new-session')?.n], [true, true, 1, 1], 'every save carries the wake; the first one is the one before the create; the reserved session identifies the job')
})

test('an unknown task preset falls back to the dispatch preset once, on the create error the host gives', async (t) => {
  const h = timerHost(t, ['a', 'b', 'c'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa', sessionId: undefined, scheduleId: undefined, end: { kind: 'result' } })
  h.deps.jobs.jobs.push(j)
  h.write()
  h.deps.preset = 'im-push-task'
  const missing: string[] = []
  h.deps.presetMissing = (p) => { missing.push(p!); return 'p' }
  h.failWith(Object.assign(new Error('Unknown agent preset: im-push-task'), { code: 'agent-preset/not-found' }))
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.map((c) => c.target.create.agentPreset), missing, j.sessionId, j.failures], [['im-push-task', 'p'], ['im-push-task'], 'new-session', 0], 'retried once with preset; the wake counts')
  delete j.pendingWake
  j.nextCheckAt = h.now()
  h.write()
  await runDueChecks(h.deps)
  assert.deepEqual([j.lastCheckReason, j.failures, h.creates.length], ['changed', 0, 3], 'the second change wakes too, and no create is retried any more')
  assert.deepEqual([h.creates[2].target.kind, h.creates[2].target.sessionId], ['session', 'new-session'])
})

test('a create failure other than the unknown preset is not retried; without a fallback hook the wake fails', async (t) => {
  const h = timerHost(t, ['a', 'b'])
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa', sessionId: undefined, scheduleId: undefined, end: { kind: 'result' } })
  h.deps.jobs.jobs.push(j)
  h.write()
  h.deps.preset = 'im-push-task'
  h.deps.presetMissing = () => 'p'
  h.failWith(new Error('boom'))
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.length, j.failures, j.pendingWake], [1, 1, undefined])
  delete j.failures
  j.nextCheckAt = h.now()
  h.failWith(Object.assign(new Error('Unknown agent preset: im-push-task'), { code: 'agent-preset/not-found' }))
  delete h.deps.presetMissing
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.length, j.failures, j.sessionId, h.events.at(-1).outcome, h.events.at(-1).reason], [2, 1, undefined, 'failed', 'agent-preset/not-found'], 'no hook: no retry, the job does not loop')
})

test('a session that never ran a turn is forgotten when its wake cannot reach it; one that ran is kept', async (t) => {
  const h = timerHost(t, ['a', 'b'])
  const fresh = h.job({ baseline: 'aaaaaaaaaaaaaaaa', sessionId: 'ghost-1', scheduleId: 'sched-ghost', end: { kind: 'result' } })
  const used = { ...fresh, n: 2, sessionId: 'used-1', scheduleId: 'sched-used', turnsRan: 3 } as Job
  h.deps.jobs.jobs.push(fresh, used)
  h.deps.jobs.nextN = 3
  h.write()
  h.fail()
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.map((c) => c.target.sessionId), fresh.sessionId, fresh.scheduleId, fresh.failures, used.sessionId, used.scheduleId, used.failures], [['ghost-1', 'used-1'], undefined, undefined, 1, 'used-1', 'sched-used', 1], 'the never-run session is cleared so the next check makes a new one; the used one is kept and backed off')
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-wake').map((e) => [e.session, e.reason]), [['ghost-1', 'target Session "s" does not exist.'], ['used-1', 'target Session "s" does not exist.']], 'the failure says why')
})

// ---- review fixes ----

test('end=count counts reports that reached the plugin, not wakes: a quiet turn or a failed send adds nothing', async (t) => {
  const h = host(t)
  const j = h.woken({ check: scriptCheck(1), baseline: 'new', end: { kind: 'count', max: 3, done: 0 }, pendingWake: { at: h.now(), reason: 'changed', prevBaseline: 'old' } })
  const count = () => (j.end as { done: number }).done
  assert.equal(count(), 0, 'the wake itself is not a report')
  h.pushNext({ kind: 'hold', reached: true })
  assert.equal((await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })).ok, true)
  assert.equal(count(), 1, 'a held report reached the plugin and is owed to the digest: it counts')
  j.status = 'active'
  j.pendingWake = { at: h.now(), reason: 'changed', prevBaseline: 'old' }
  h.pushNext({ kind: 'send', reached: false })
  await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })
  assert.equal(count(), 1, 'a send that did not reach the chat is not a report')
  const quiet = await h.call('follow_report', { n: 1, text: '.' })
  assert.equal(quiet.ok, false, 'a quiet turn never calls the tool with a rule; the host clears that wake itself')
  assert.equal(count(), 1)
  j.pendingWake = { at: h.now(), reason: 'changed', prevBaseline: 'old' }
  const sent = await h.call('follow_report', { n: 1, rule: 1, text: '构建失败了' })
  assert.equal(sent.ok, true, sent.text)
  assert.equal(count(), 2)
})

test('a replace closes the old job once the new one stands', async (t) => {
  const h = host(t)
  await h.create({ watch: 'old' })
  const second = await h.create({ watch: 'new', replaces: 1 })
  assert.deepEqual([second.ok, second.n, h.jobs.jobs[0].status], [true, 2, 'closed'])
})

test('one turn left is enough to create a job: creating spends no turn', async (t) => {
  const h = host(t)
  h.state.day.turns = h.config.maxTurnsPerDay - 1
  const out = await h.create()
  assert.equal(out.ok, true, out.text)
  h.state.day.turns = h.config.maxTurnsPerDay
  const over = await h.create()
  assert.equal(over.ok, false)
  assert.match(over.text, /剩余 0 轮/)
  assert.equal(h.jobs.jobs.length, 1)
})

test('follow_list and follow_cancel need the owner IM as caller', async (t) => {
  const h = host(t)
  await h.create()
  const list = await h.call('follow_list', {}, 'web-session')
  assert.equal(list.ok, false)
  assert.match(list.text, /owner/)
  const cancel = await h.call('follow_cancel', { n: 1 }, 'web-session')
  assert.equal(cancel.ok, false)
  assert.equal(h.jobs.jobs[0].status, 'active')
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
})
