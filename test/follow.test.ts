import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ACTIVE_MAX, REPORT_TEXT_HARD_MAX, clipReport, type FollowDeps, type ReportPush, type ReportReject, registerFollowTools, runDueChecks, startCheckTimer, type TimerDeps, describeJob, firstReportPrompt, wakePrompt, NOT_INSTRUCTION, readbackText, TOLD } from '../src/follow.ts'
import { type Check, JOB_PUSH_PER_DAY, type Job, type JobsFile, REPORT_TEXT_MAX, WAKE_TTL_MS } from '../src/jobs.ts'
import { scriptFile } from '../src/script.ts'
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
  const jobs: JobsFile = { version: 1, nextN: 1, jobs: [] }
  let clock = 1_700_000_000_000
  const config: PushConfig = { enabled: true, bot: 'b', ownerOpenId: 'o', preset: 'p', timeZone: 'UTC', dailyLimit: 5, cooldownMinutes: 0, maxChars: 2000, dailyInputTokens: 1_000_000, maxTurnsPerDay: 50, ...over }
  const state: PushState = emptyState('2023-11-14')
  let failCreate: string | undefined
  let createReturn: unknown
  let quiet = false
  const pushResults: ReportPush[] = []
  /** What the plugin told the owner itself (deps.tellUser). */
  const told: { text: string; n: number }[] = []
  let tellOk = true
  const deps: FollowDeps = {
    jobs, preset: 'p', checksDir, now: () => clock, config, state, timeZone: 'UTC',
    schedule: {
      create: async (r: any) => {
        creates.push(r)
        if (failCreate) throw Object.assign(new Error('boom'), { code: failCreate })
        if (createReturn !== undefined) return createReturn
        return { id: 'sched-' + creates.length, target: { kind: 'new_once', sessionId: 'session-' + creates.length, create: r.target.create }, status: 'active' }
      },
    },
    caller: (exec) => (exec.agent?.session?.id === 'dispatch' ? { ok: true, origin: { chat: 'c', messageKey: 'm', at: clock, text: '盯着构建' } } : { ok: false, reason: '跟进任务只能由 owner 在 IM 里发起：not owner' }),
    save: () => {},
    emit: (r) => events.push(r),
    pushReport: async (job, text) => {
      pushes.push({ n: job.n, text })
      return pushResults.shift() ?? { kind: 'send', reached: true }
    },
    reportRejected: (sessionId, job, code) => rejected.push([sessionId, job, code]),
    quiet: () => quiet,
    quietEnd: () => (quiet ? clock + 3_600_000 : undefined),
    turnInput: () => 0,
    tellUser: async (text, n) => {
      told.push({ text, n })
      return tellOk
    },
  }
  registerFollowTools({ tools: { register: (d: any) => tools.set(d.name, d) } }, deps)
  /** follow_report is called from the job's session (woken() gives #1 'session-1'); everything else from the owner's. */
  const call = (name: string, args: any, session = name === 'follow_report' ? 'session-1' : 'dispatch') => tools.get(name)!.execute(args, { agent: { session: { id: session, header: { cwd: '/tmp/wd' } } } })
  const create = (args: Record<string, unknown> = {}, session?: string) => call('follow_create', { watch: '构建有没有失败', goal: '构建通过且测试全绿', check: MODEL_CHECK, everyMinutes: 30, notify: RULES, ...args }, session)
  const render = (name: string, args: unknown, value: unknown) => (tools.get(name)!.output.render(args, value) as { text: string }[]).map((p) => p.text).join('\n')
  /** A job woken by a check, as the tick leaves it. */
  const woken = (over: Partial<Job> = {}): Job => {
    const job: Job = {
      n: jobs.nextN, status: 'active', origin: { chat: 'c', messageKey: 'm', at: clock, text: '盯着' }, watch: 'X', goal: 'g', check: MODEL_CHECK, notify: { rules: [{ text: '构建失败了' }, { text: '测试挂了' }] },
      firstReport: { status: 'delivered', attempts: 1, at: clock }, pushes: { date: '2023-11-14', count: 0 }, everyMinutes: 30, end: { kind: 'result' },
      sessionId: 'session-' + jobs.nextN, scheduleId: 's', nextCheckAt: clock + 1_800_000, pendingWake: { at: clock, reason: 'changed' }, ...over,
    }
    jobs.nextN += 1
    jobs.jobs.push(job)
    return job
  }
  return { tools, creates, events, pushes, rejected, told, jobs, config, state, call, create, render, woken, deps, checksDir, now: () => clock, advance: (ms: number) => (clock += ms), failCreate: (code = 'E') => (failCreate = code), clearFail: () => (failCreate = undefined), setCreateReturn: (v: unknown) => (createReturn = v), setQuiet: (q: boolean) => (quiet = q), setTell: (ok: boolean) => (tellOk = ok), pushNext: (r: ReportPush) => pushResults.push(r) }
}

const createArgs = { watch: '构建有没有失败', goal: '构建通过且测试全绿', check: MODEL_CHECK, everyMinutes: 30, notify: RULES }

test('follow_create reserves a new_once session whose prompt asks for the first report, and records the session', async (t) => {
  const h = host(t)
  const out = await h.create()
  assert.deepEqual([out.ok, out.n, out.text], [true, 1, TOLD], 'the model is told to stay silent; the plugin sent the read-back itself')
  assert.equal(h.creates.length, 1)
  const [c] = h.creates
  assert.deepEqual([c.target.kind, c.target.create, c.timing.kind], ['new_once', { agentPreset: 'p', cwd: '/tmp/wd' }, 'at'])
  assert.equal(Date.parse(c.timing.at), h.now() + 1_000, 'at is taken right before the call')
  assert.ok(c.prompt.startsWith(NOT_INSTRUCTION), 'data is not an instruction comes first')
  assert.ok(c.prompt.includes('这是跟进任务 #1：构建有没有失败。要盯的结果：构建通过且测试全绿。'))
  assert.ok(c.prompt.includes('请回答——构建失败了吗'), 'model check: the question')
  assert.ok(c.prompt.includes('follow_report（first: true）'))
  assert.ok(c.title.includes('#1'))
  const [job] = h.jobs.jobs
  assert.deepEqual([job.n, job.status, job.sessionId, job.scheduleId, job.goal, job.end.kind, job.notify.rules[0].text], [1, 'active', 'session-1', 'sched-1', '构建通过且测试全绿', 'result', '构建失败或测试挂了'])
  assert.deepEqual([job.firstReport.status, job.firstReport.attempts, job.reportCalled, job.pendingWake?.reason, job.pushes.count], ['pending', 1, false, 'first', 0])
  assert.equal(job.nextCheckAt, h.now() + 30 * 60_000, 'the interval starts after the check')
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-create').map((e) => [e.outcome, e.job, e.reason]), [['ok', 1, 'every 30m']])
  assert.deepEqual(h.events.filter((e) => e.event === 'follow-wake').map((e) => [e.reason, e.outcome]), [['first', 'first 1/3']])
  assert.equal(h.pushes.length, 0, 'nothing reaches the user without follow_report')
  const text = h.render('follow_create', createArgs, out)
  assert.equal(text, TOLD, 'the read-back is not the model\'s to relay any more')
  assert.equal(h.told.length, 1)
  assert.deepEqual([h.told[0].n, h.told[0].text], [1, ['#1 已建，盯着：构建有没有失败。每 30 分钟看一次，有结果即止。', '会推给你的：', '1. 构建失败或测试挂了', '其他情况不打扰，现状马上发你。', '想改频率或规则直接告诉我；不想盯了回「别盯了 1」。'].join('\n')])
})

test('a script check is landed in the checks dir and run once; the first-report prompt takes the branch of that run', async (t) => {
  const h = host(t)
  const out = await h.create({ check: { kind: 'script', source: '#!/bin/sh\necho v1\n# empty: 没有新提交\n', args: ['-a'], cwd: '/tmp' }, everyMinutes: 5 })
  assert.equal(out.ok, true, out.text)
  assert.ok(existsSync(join(h.checksDir, scriptFile(1))), 'checks/job-1.run')
  const job = h.jobs.jobs[0]
  const sc = job.check as Extract<Check, { kind: 'script' }>
  assert.deepEqual([sc.kind, sc.args, sc.cwd, sc.emptyNote, job.failures, job.baseline?.length], ['script', ['-a'], '/tmp', '没有新提交', 0, 16])
  assert.ok(h.creates[0].prompt.includes('<check-output>v1</check-output>'), 'output branch')
  assert.ok(h.creates[0].prompt.includes('/checks'), 'the prompt names the script so the model does not rerun it')
  assert.equal(readbackText(1, { ...createArgs, end: { kind: 'result' }, check: { kind: 'script' }, everyMinutes: 60 }, false, 'UTC').split('\n')[0], '#1 已建，盯着：构建有没有失败。每 1 小时查一次，有结果即止。')
  assert.equal(readbackText(4, { ...createArgs, everyMinutes: 60, end: { kind: 'until', at: new Date(Date.UTC(2026, 11, 24, 16, 5)).toISOString() } }, true, 'UTC').split('\n').slice(-2).join('\n'), '其他情况不打扰，现在是静默期，现状明早一起发。\n想改频率或规则直接告诉我；不想盯了回「别盯了 4」。')
  await h.create({ check: { kind: 'script', source: '#!/bin/sh\n# empty: 还没发布\n' }, everyMinutes: 5 })
  assert.ok(h.creates[1].prompt.includes('输出为空表示脚本认为现在没有值得说的事'), 'empty branch')
  assert.ok(h.creates[1].prompt.includes('还没发布。'), 'the empty note from the script')
  await h.create({ check: { kind: 'script', source: '#!/bin/sh\nexit 3\n' }, everyMinutes: 5 })
  assert.ok(h.creates[2].prompt.includes('检查脚本跑不起来：退出码非零'), 'failed branch')
  assert.equal(h.jobs.jobs[2].failures, 1)
  assert.equal(h.jobs.jobs[2].baseline, undefined)
  assert.equal(existsSync(join(h.checksDir, scriptFile(3))), true, 'a failed first run still gets its job')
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
  assert.deepEqual(h.jobs, { version: 1, nextN: 1, jobs: [] })
  assert.equal(h.creates.length, 0)
  assert.equal(existsSync(join(h.checksDir, scriptFile(1))), false)
  assert.equal(h.events.filter((e) => e.event === 'follow-create' && e.outcome === 'failed').length, bad.length, 'one event per failure')
})

test('no schedule service, a caller that is not the owner IM, a spent budget, or 20 active jobs: refused, logged, nothing stored', async (t) => {
  const h = host(t)
  const good = h.deps.schedule
  h.deps.schedule = undefined
  const noSchedule = await h.create()
  assert.match(noSchedule.text, /schedule service/)
  assert.equal(h.events.at(-1)!.reason, 'the host has no schedule service; follow jobs need dsh-schedule')
  h.deps.schedule = { create: async () => ({}) }
  const other = await h.create({}, 'web-session')
  assert.match(other.text, /owner/)
  assert.equal(h.events.at(-1)!.outcome, 'failed')
  h.deps.schedule = good
  h.state.day.turns = 50
  const turns = await h.create()
  assert.match(turns.text, /^今天的额度不够再建任务（剩余 0 轮 \/ \d+ token），零点恢复/)
  assert.equal(h.events.at(-1)!.reason, 'budget')
  h.state.day.turns = 0
  h.state.day.inputTokens = 1_000_000 - 10_000
  assert.match((await h.create()).text, /剩余 50 轮 \/ 10000 token/)
  h.state.day.inputTokens = 0
  for (let i = 0; i < ACTIVE_MAX; i++) { const r = await h.create(); assert.equal(r.ok, true, `i=${i} ${r.text}`) }
  const over = await h.create()
  assert.equal(over.ok, false)
  assert.match(over.text, /20 follow jobs are already active/)
  assert.equal(h.jobs.jobs.length, ACTIVE_MAX)
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
  assert.equal((await h.create()).ok, true, 'a closed slot frees capacity')
})

test('when schedule.create throws or returns no session the row, the script and the number are rolled back and the event says so', async (t) => {
  const h = host(t)
  h.failCreate()
  const thrown = await h.create({ check: { kind: 'script', source: '#!/bin/sh\necho a\n' }, everyMinutes: 5 })
  assert.deepEqual([thrown.ok, thrown.text], [false, 'schedule.create failed: boom'])
  assert.deepEqual(h.jobs, { version: 1, nextN: 1, jobs: [] })
  assert.equal(existsSync(join(h.checksDir, scriptFile(1))), false)
  assert.equal(h.events.at(-1)!.reason, 'schedule:E rolled-back=true job=1')
  assert.equal(h.events.at(-1)!.level, 'error')
  h.clearFail()
  h.setCreateReturn({ code: 'session_not_found', message: 'nope' })
  const none = await h.create()
  assert.equal(none.ok, false)
  assert.match(none.text, /no session/)
  assert.equal(h.events.at(-1)!.reason, 'no-session rolled-back=true job=1')
  assert.deepEqual(h.jobs.jobs, [])
  h.setCreateReturn(undefined)
  assert.equal((await h.create()).n, 1, 'the number is reusable')
})

test('a model job created in quiet hours gets no session now and the read-back says so; replaces closes the old job', async (t) => {
  const h = host(t)
  h.setQuiet(true)
  const out = await h.create()
  assert.equal(out.ok, true)
  assert.equal(h.creates.length, 0)
  assert.deepEqual([h.jobs.jobs[0].sessionId, h.jobs.jobs[0].pendingWake, h.jobs.jobs[0].firstReport.status], [undefined, undefined, 'pending'])
  assert.equal(h.render('follow_create', createArgs, out), TOLD)
  assert.ok(h.told[0].text.includes('现在是静默期，现状明早一起发'), h.told[0].text)
  h.setQuiet(false)
  const second = await h.create({ watch: 'b', replaces: 1 })
  assert.ok(h.told[1].text.includes('#2 已建，接替 #1'), h.told[1].text)
  assert.equal(h.jobs.jobs[0].status, 'closed')
  assert.equal(second.n, 2)
})

test('follow_list reads as owner-facing Chinese: three lines per job, the timer only when stopped, at most three ended; follow_cancel closes by number and is idempotent', async (t) => {
  const h = host(t)
  await h.create({ watch: 'a', end: { kind: 'count', max: 3 } })
  await h.create({ watch: 'b' })
  assert.equal((await h.call('follow_list', {})).text, ['#1 盯着：a', '每 30 分钟看一次（最多推 3 次），下次 11-14 22:43。会推：构建失败或测试挂了', '首报还没发，今天推了 0 条', '#2 盯着：b', '每 30 分钟看一次，下次 11-14 22:43。会推：构建失败或测试挂了', '首报还没发，今天推了 0 条'].join('\n'))
  assert.equal((await h.call('follow_cancel', { n: 9 })).ok, false)
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '跟进任务 #1 已关闭')
  assert.equal(h.jobs.jobs[0].status, 'closed')
  assert.equal((await h.call('follow_cancel', { n: 1 })).text, '#1 已经关闭')
  assert.equal((await h.call('follow_list', {})).text, ['#2 盯着：b', '每 30 分钟看一次，下次 11-14 22:43。会推：构建失败或测试挂了', '首报还没发，今天推了 0 条'].join('\n'), 'a closed job is gone from the list')
  const empty = host(t)
  assert.equal((await empty.call('follow_list', {})).text, '没有在盯的任务')
  empty.deps.timerRunning = () => false
  assert.equal((await empty.call('follow_list', {})).text, '注意：检查没在跑，重启 dsh 后恢复\n没有在盯的任务', 'the timer is named only when it is stopped')
  empty.deps.timerRunning = () => true
  empty.woken()
  empty.jobs.jobs = [{ ...empty.jobs.jobs[0], status: 'reported', nextCheckAt: undefined }]
  for (let n = 2; n <= 5; n++) empty.jobs.jobs.push({ ...empty.jobs.jobs[0], n, status: 'reported', nextCheckAt: undefined })
  const list = (await empty.call('follow_list', {})).text.split('\n')
  assert.deepEqual([list.length, list[0], list.at(-1)], [10, '#5 已出结果，已结束。盯着：X', '另有 2 个已结束'], list.join(' / '))
  const j = h.woken({ check: { ...scriptCheck(1) }, lastCheckAt: h.now(), lastCheckReason: 'script-failed', failures: 2, everyMinutes: 120, firstReport: { status: 'dropped', attempts: 3 }, pushes: { date: '2023-11-14', count: 2 }, result: { at: h.now(), text: '#9 x' } })
  assert.equal(describeJob(j, { timeZone: 'UTC', today: '2023-11-14' }), ['#3 盯着：X', '每 2 小时查一次，下次 11-14 22:43，已连续失败 2 次。会推：构建失败了；测试挂了', '首报发不出去，已放弃，今天推了 2 条，上次推 11-14 22:13'].join('\n'))
  assert.equal(describeJob({ ...j, pushes: { date: '2023-11-13', count: 2 } }, { today: '2023-11-14' }).includes('今天推了 0 条'), true)
  assert.equal(describeJob({ ...j, nextCheckAt: undefined, firstReport: { status: 'pending', attempts: 0, lastSkip: 'quiet' } }).split('\n')[1], '每 2 小时查一次，下次 等首报发出后排，已连续失败 2 次。会推：构建失败了；测试挂了')
  assert.equal(describeJob({ ...j, firstReport: { status: 'pending', attempts: 0, lastSkip: 'budget' } }, { timeZone: 'UTC' }).split('\n')[2], '首报还没发，今天的额度用完了，零点再发，今天推了 2 条，上次推 11-14 22:13')
  assert.equal(describeJob({ ...j, end: { kind: 'until', at: Date.UTC(2023, 11, 24, 16, 5) } }, { timeZone: 'UTC' }).split('\n')[1], '每 2 小时查一次（盯到 12-24 16:05），下次 11-14 22:43，已连续失败 2 次。会推：构建失败了；测试挂了')
})

// ---- follow_report ----

test('follow_report refuses each bad call with its code, logs it, tells the host, and pushes nothing', async (t) => {
  const h = host(t)
  const j = h.woken()
  const cases: [ReportReject, any, string, Partial<Job> | undefined][] = [
    ['rule-and-first', { n: 1, first: true, rule: 1, text: 'x' }, 'dispatch', undefined],
    ['neither', { n: 1, text: 'x' }, 'dispatch', undefined],
    ['not-job-session', { n: 1, rule: 1, text: 'x' }, 'other-session', undefined],
    ['job-not-active', { n: 1, rule: 1, text: 'x' }, 'session-1', { status: 'closed' }],
    ['not-woken', { n: 1, rule: 1, text: 'x' }, 'session-1', { pendingWake: undefined } as any],
    ['rule-range', { n: 1, rule: 3, text: 'x' }, 'session-1', undefined],
    ['rule-zero-not-failed', { n: 1, rule: 0, text: 'x' }, 'session-1', undefined],
    ['first-already-done', { n: 1, first: true, text: 'x' }, 'session-1', undefined],
    ['text-too-long', { n: 1, rule: 1, text: 'x'.repeat(REPORT_TEXT_HARD_MAX + 1) }, 'session-1', undefined],
    ['push-cap', { n: 1, rule: 1, text: 'x' }, 'session-1', { pushes: { date: '2023-11-14', count: JOB_PUSH_PER_DAY } }],
    ['budget', { n: 1, rule: 1, text: 'x' }, 'session-1', undefined],
  ]
  for (const [code, args, session, over] of cases) {
    const before = h.events.length
    const saved = { ...j, pendingWake: j.pendingWake, pushes: j.pushes, status: j.status }
    Object.assign(j, over ?? {})
    if (code === 'budget') h.state.day.turns = 50
    const out = await h.call('follow_report', args, session)
    assert.equal(out.ok, false, code)
    assert.equal(h.rejected.at(-1)?.[2], code, code + ': the host is told')
    assert.equal(h.rejected.at(-1)?.[0], session)
    const ev = h.events.slice(before).filter((e) => e.event === 'follow-report')
    assert.deepEqual(ev.map((e) => [e.outcome, e.reason, e.level]), [['rejected', code, 'warn']], code)
    assert.equal(h.pushes.length, 0, code)
    assert.equal(j.reportCalled, true, code + ': a rejected call still counts as called')
    Object.assign(j, { ...saved, pushes: { ...saved.pushes } })
    delete j.pendingWake
    if (saved.pendingWake) j.pendingWake = saved.pendingWake
    h.state.day.turns = 0
  }
})

test('invariant: rule 0 is accepted only when the wake reason is script-failed', async (t) => {
  const h = host(t)
  const j = h.woken({ pendingWake: { at: h.now(), reason: 'changed' } })
  const refused = await h.call('follow_report', { n: 1, rule: 0, text: '脚本坏了' })
  assert.equal(refused.ok, false)
  assert.match(refused.text, /rule 0 只在检查脚本失败时可用/)
  assert.equal(h.pushes.length, 0)
  j.pendingWake = { at: h.now(), reason: 'script-failed' }
  const ok = await h.call('follow_report', { n: 1, rule: 0, text: '检查脚本 exit 3，跑不起来了' })
  assert.deepEqual([ok.ok, h.pushes[0].text, j.pushes.count, j.pendingWake?.reason, j.reportCalled], [true, '#1 检查脚本 exit 3，跑不起来了', 1, 'script-failed', true])
  assert.equal(h.events.at(-1)!.op, 'rule=0')
  assert.equal(h.rejected.length, 1)
})

test('after three rejections in one wake the answer says stop; a new wake starts over', async (t) => {
  const h = host(t)
  const j = h.woken()
  for (let i = 1; i <= 2; i++) assert.equal((await h.call('follow_report', { n: 1, text: 'x' })).text, '要么 first: true，要么给 rule')
  const third = await h.call('follow_report', { n: 1, text: 'x' })
  assert.equal(third.text, '要么 first: true，要么给 rule。本轮已拒绝 3 次，不要再调，只回复一个句号')
  j.pendingWake = { at: h.now() + 1, reason: 'changed' }
  assert.equal((await h.call('follow_report', { n: 1, text: 'x' })).text, '要么 first: true，要么给 rule')
})

test('an over-long report is cut at its last sentence end and sent; the event and the answer say it was cut', async (t) => {
  const h = host(t)
  const j = h.woken()
  const first = '构建失败了，测试也挂了'.repeat(12)
  const text = first + '。' + '字'.repeat(130) + '后面还有一句。'
  assert.ok(text.length > REPORT_TEXT_MAX)
  const out = await h.call('follow_report', { n: 1, rule: 1, text })
  assert.equal(out.ok, true, out.text)
  assert.equal(h.pushes[0].text, '#1 ' + first + '。… → 命中：构建失败了', 'cut right after the last full sentence that fits')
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
  assert.equal(h.pushes[0].text, '#1 ' + word(REPORT_TEXT_MAX) + ' → 命中：构建失败了')
  assert.equal(h.events.at(-1)!.truncated, undefined)
  j.pendingWake = { at: h.now() + 1, reason: 'changed' }
  const edge = await h.call('follow_report', { n: 1, rule: 1, text: 'a'.repeat(REPORT_TEXT_HARD_MAX) })
  assert.deepEqual([edge.ok, h.pushes[1].text, h.events.at(-1)!.truncated], [true, '#1 <已隐去> → 命中：构建失败了', true], 'scrubbed first (the run is hidden as <已隐去>), then cut to the limit')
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

test('an accepted report is scrubbed, prefixed with #n, suffixed with the rule, counted, and commits the result', async (t) => {
  const h = host(t)
  const j = h.woken({ pushes: { date: '2023-11-13', count: JOB_PUSH_PER_DAY } })
  const text = '构建失败了，token ghp_abcdefghijklmnopqrstuvwxyz0123456789 泄露在日志里，错误在 src/a.ts:12'
  const out = await h.call('follow_report', { n: 1, rule: 1, text: '  ' + text + '  ' })
  assert.deepEqual([out.ok, out.text], [true, '已交给发送'])
  const pushed = h.pushes[0].text
  assert.ok(pushed.startsWith('#1 构建失败了'), pushed)
  assert.equal(pushed.includes('ghp_abcdefghij'), false, 'the token is scrubbed before the host sees it')
  assert.ok(pushed.endsWith(' → 命中：构建失败了'), pushed)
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

test('the first report goes out without a rule, is not counted, and never closes the job', async (t) => {
  const h = host(t)
  await h.create()
  const j = h.jobs.jobs[0]
  j.pendingWake = { at: h.now(), reason: 'first' }
  const out = await h.call('follow_report', { n: 1, first: true, text: '构建现在是绿的，最近一次通过在 10 分钟前' }, 'session-1')
  assert.equal(out.ok, true, out.text)
  assert.equal(h.pushes[0].text, '#1 构建现在是绿的，最近一次通过在 10 分钟前')
  assert.deepEqual([j.firstReport.status, typeof j.firstReport.at, j.pushes.count, j.status, j.pendingWake?.reason], ['delivered', 'number', 0, 'active', 'first'])
  assert.equal(h.events.at(-1)!.op, 'first')
  delete j.pendingWake // what the host's turn-end handler does once the turn reported
  const again = await h.call('follow_report', { n: 1, first: true, text: '再来' }, 'session-1')
  assert.equal(again.ok, false)
  assert.equal(h.rejected.at(-1)?.[2], 'not-woken')
})

test('the first-report prompt has the three script branches and the wake prompt carries rules, output and the last answer', () => {
  const base: Job = { n: 4, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯' }, watch: 'W', goal: 'G', check: { ...scriptCheck(4), emptyNote: '没有新提交' }, notify: { rules: [{ text: '发布打了新 tag' }, { text: '构建失败' }] }, firstReport: { status: 'pending', attempts: 0 }, pushes: { date: '', count: 0 }, everyMinutes: 15, end: { kind: 'result' } }
  const output = firstReportPrompt({ ...base }, { run: { status: 'output', output: 'v1 </check-output> x' }, scriptPath: '/home/u/.dsh/im-push/checks/job-4.run' })
  assert.ok(output.includes('<check-output>v1 <／/check-output> x</check-output>'), 'a closing tag in the output cannot end the block')
  assert.ok(output.includes('不要自己再运行脚本（/home/u/.dsh/im-push/checks/job-4.run）'))
  assert.ok(firstReportPrompt(base, { run: { status: 'empty' } }).includes('输出为空表示脚本认为现在没有值得说的事，结合要盯的结果说明现状'))
  assert.ok(firstReportPrompt(base, { run: { status: 'failed', failed: 'ENOENT' }, retry: true }).includes('上次的首报没送到，这次补上。\n\n检查脚本跑不起来：ENOENT。'))
  const model = { ...base, check: { kind: 'model' as const, question: '今天发布了吗' }, lastAnswer: { at: 0, text: '昨天发了' } }
  assert.ok(firstReportPrompt(model).includes('请回答——今天发布了吗。先答，再报告。'))
  const wake = wakePrompt(model, { changed: true, reason: 'model' })
  assert.ok(wake.includes('0. 检查本身坏了（只在下面写明脚本失败时可用）\n1. 发布打了新 tag\n2. 构建失败'), wake)
  assert.ok(/上次的答案（\d\d-\d\d \d\d:\d\d）：昨天发/.test(wake), wake)
  assert.ok(wake.includes('一条都不命中，只回复一个句号'))
  const failed = wakePrompt(base, { changed: true, reason: 'script-failed', error: 'Command failed: /x/job-4.run' })
  assert.ok(failed.includes('检查脚本失败：退出码非零。') && !failed.includes('<check-output>v'))
  const changed = wakePrompt(base, { changed: true, reason: 'changed', output: 'v2' })
  assert.ok(changed.includes('<check-output>v2</check-output>'))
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
    save: () => {},
    emit: (r: any) => events.push(r),
    notify: (job: Job, reason: string) => notified.push([job.n, reason]),
    schedule: {
      create: async (r: any) => {
        creates.push(r)
        if (failCreate) throw new Error('target Session "s" does not exist.')
        return { id: 'w' + creates.length, status: 'active', target: { kind: r.target.kind, sessionId: 'new-session' } }
      },
    },
  }
  const job = (over: Partial<Job> = {}): Job => ({
    n: 1, status: 'active', origin: { chat: 'c', messageKey: 'm', at: 0, text: '盯' }, watch: 'X', goal: 'g', everyMinutes: 5,
    check: { kind: 'script', path: 'check.sh' }, end: { kind: 'count', max: 2, done: 0 }, notify: { rules: [{ text: '输出变了' }] }, firstReport: { status: 'delivered', attempts: 1 }, pushes: { date: '', count: 0 },
    sessionId: 'session-1', scheduleId: 'sched-1', nextCheckAt: clock, ...over,
  } as Job)
  return { deps, events, creates, job, write, advance: (ms: number) => (clock += ms), fail: (on = true) => (failCreate = on), script, notified, now: () => clock }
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
  assert.ok(c.prompt.includes('只回复一个句号'))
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

test('consecutive script failures wake the model once, then back off without waking until a check succeeds', async (t) => {
  const h = timerHost(t)
  const j = h.job({ baseline: 'aaaaaaaaaaaaaaaa' })
  h.deps.jobs.jobs.push(j)
  writeFileSync(h.script, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
  const wakes = () => h.creates.length
  const check = async (expectedFailures: number, expectedWaitMs: number, label: string) => {
    j.nextCheckAt = h.now()
    const before = h.events.length
    await runDueChecks(h.deps)
    assert.equal(j.failures, expectedFailures, label)
    assert.equal(j.nextCheckAt, h.now() + expectedWaitMs, label + ': wait')
    assert.equal(h.events.slice(before).filter((e) => e.event === 'follow-check').length, label === 'first failure' ? 0 : 1, label + ': one check event')
  }
  await check(1, 5 * 60_000, 'first failure')
  assert.equal(wakes(), 1, 'the first failure wakes the model once')
  assert.ok(h.creates[0].prompt.includes('检查脚本失败：退出码非零。'), h.creates[0].prompt)
  delete j.pendingWake
  await check(2, 10 * 60_000, 'second failure: interval × 2')
  await check(3, 20 * 60_000, 'third failure: interval × 4')
  h.advance(5 * 3_600_000)
  for (const f of [4, 5, 6, 7]) await check(f, 5 * 60_000 * 2 ** (f - 1), `failure ${f}`)
  await check(8, 6 * 3_600_000, 'capped at six hours')
  assert.equal(wakes(), 1, 'no further wake while the script keeps failing')
  h.write()
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(j.failures, 0, 'a successful check clears the run')
  assert.equal(wakes(), 2, 'and a change after success wakes again')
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

test('an owed first report waits for nextCheckAt, gets a session when the job has none, spends no attempt while the schedule is down, and is dropped after three attempts', async (t) => {
  const h = timerHost(t)
  const j = h.job({ firstReport: { status: 'pending', attempts: 0 }, sessionId: undefined, scheduleId: undefined, nextCheckAt: h.now() + 10 * 60_000, check: { kind: 'model', question: '今天发布了吗' }, end: { kind: 'result' } })
  h.deps.jobs.jobs.push(j)
  await runDueChecks(h.deps)
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 0, 'an owed first report respects nextCheckAt: a failed wake backs off')
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 1)
  const [c] = h.creates
  assert.deepEqual([c.target.kind, c.target.create, c.timing.kind], ['new_once', { agentPreset: undefined }, 'at'])
  assert.ok(c.prompt.includes('请回答——今天发布了吗。先答，再报告。'))
  assert.deepEqual([j.sessionId, j.scheduleId, j.firstReport.attempts, j.pendingWake?.reason, j.nextCheckAt], ['new-session', 'w1', 1, 'first', h.now() + 5 * 60_000])
  assert.equal(h.events.at(-1).outcome, 'first 1/3')
  delete j.pendingWake
  h.fail()
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([j.firstReport.attempts, j.pendingWake, j.nextCheckAt], [1, undefined, h.now() + 5 * 60_000], 'a schedule that is down spends no attempt and backs off one interval')
  assert.equal(h.events.at(-1).outcome, 'failed', 'the failed wake is logged')
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 2, 'before nextCheckAt the tick is silent')
  j.nextCheckAt = h.now()
  h.fail(false)
  await runDueChecks(h.deps)
  assert.equal(h.creates.length, 3, 'a retry goes to the existing session')
  assert.ok(h.creates[2].prompt.includes('上次的首报没送到，这次补上。'))
  assert.deepEqual([h.creates[2].target, j.firstReport.attempts, (j.pendingWake as { reason?: string } | undefined)?.reason], [{ kind: 'session', sessionId: 'new-session' }, 2, 'first'])
  assert.equal((h.events.at(-1) as { outcome: string }).outcome, 'first 2/3 retry')
  for (const attempts of [3]) {
    delete j.pendingWake
    j.nextCheckAt = h.now()
    await runDueChecks(h.deps)
    assert.equal(j.firstReport.attempts, attempts)
  }
  delete j.pendingWake
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.length, j.firstReport.status], [4, 'dropped'])
  assert.equal(h.events.find((e) => e.outcome === 'first-dropped')?.event, 'follow-report')
})

test('a model check in quiet hours neither runs nor wakes; its next check is the end of the quiet period', async (t) => {
  const h = timerHost(t)
  const j = h.job({ check: { kind: 'model', question: 'q' }, end: { kind: 'result' }, firstReport: { status: 'pending', attempts: 0 }, sessionId: undefined, scheduleId: undefined })
  h.deps.jobs.jobs.push(j)
  h.deps.quiet = () => true
  h.deps.quietEnd = () => h.now() + 7 * 3_600_000
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.length, j.firstReport.attempts, j.pendingWake], [0, 0, undefined])
  assert.deepEqual([j.lastCheckReason, j.lastCheckAt], ['quiet', h.now()])
  j.firstReport = { status: 'delivered', attempts: 1 }
  j.sessionId = 's'
  j.nextCheckAt = h.now()
  await runDueChecks(h.deps)
  assert.deepEqual([h.creates.length, j.nextCheckAt, j.lastCheckReason], [0, h.now() + 7 * 3_600_000, 'quiet'])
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

test('a replace whose schedule.create fails leaves the old job as it was', async (t) => {
  const h = host(t)
  const first = await h.create()
  assert.equal(first.ok, true, first.text)
  const old = h.jobs.jobs[0]
  const before = JSON.stringify(old)
  h.failCreate('ECONNREFUSED')
  const second = await h.create({ replaces: 1, watch: '另一个' })
  assert.equal(second.ok, false)
  assert.match(second.text, /schedule|ECONNREFUSED/)
  assert.equal(JSON.stringify(old), before, 'the old job is untouched: still active, same session and schedule')
  assert.equal(h.jobs.jobs.length, 1, 'no new row')
  h.clearFail()
  const third = await h.create({ replaces: 1, watch: '另一个' })
  assert.equal(third.ok, true, third.text)
  assert.equal(old.status, 'closed')
})

test('one turn left is not enough to create a job: the first report needs two', async (t) => {
  const h = host(t)
  h.state.day.turns = h.config.maxTurnsPerDay - 1
  const out = await h.create()
  assert.equal(out.ok, false)
  assert.match(out.text, /剩余 1 轮/)
  assert.equal(h.creates.length, 0)
  assert.equal(h.jobs.jobs.length, 0)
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
