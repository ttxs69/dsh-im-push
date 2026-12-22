# DESIGN-v4：检查脚本失败不再唤醒任务会话

基线 0.3.11（commit 59fc892）。范围：只有「检查脚本自己失败」这条路。改动面：`src/follow.ts`、`src/jobs.ts`、`src/index.ts`、`src/types.ts`（HeldItem）、单测、文档。

修订 1（02592bb 之后）：三路设计审查（notes/d1-api-fit-v4.md、d2-reliability-v4.md、d3-taste-v4.md）提的 Blocker 与 Major 已并入本文。要点：通知阈值用独立 `checkFailures`，不共用会被 `failWake` 递增的 `failures`；通知用持久位 `failureNotified`，不靠 `=== 2`；通知被 gate 跳过时不置位，下次失败再试；进 held 的通知带任务号，释放时任务已恢复/关闭就丢弃；`Job.lastFailure` 进 `follow_list`，分派会话能看到失败类型；不缩窄 `PendingWake.reason`。

## 1 生产证据（2026-12-22）

- 任务 7、8 的抓取脚本超时多次。旧逻辑 `tickJob`：同一次连续失败里第一次 `script-failed` 会以 reason `script-failed` 唤醒任务会话，之后才只退避。一旦中间有一次成功（`same` 把 `failures` 清零），下一次失败又会唤醒一次。
- 任务会话的预设 `im-push-task` 只有 `follow_report` 一个工具。模型没法查脚本、没法抓网页，三次失败唤醒：任务 7 推了一条「本次会话没有可用的网页抓取/脚本执行工具」给 owner（owner 回「为什么没有工具」，重建了任务）；任务 8 两次沉默，白花 2,253 和 2,993 token，owner 什么也没收到。
- 结论：失败时叫醒一个只有 follow_report 的模型，它除了道歉或沉默什么也做不了。这条唤醒必须删掉。

## 2 改什么

### 2.0 `Job` 新增字段（`src/jobs.ts`）

- `checkFailures?: number`：连续「检查脚本失败」的次数。只在 `script-failed` 时加一，任何非 `script-failed` 的检查结果（`same`、`changed`、`model`）清零。通知阈值只看它。
- `failureNotified?: boolean`：这轮连续失败已经交给 gate 一条通知（发出或进了 held）。清零与 `checkFailures` 同时。
- `failureStreak?: number`：连续失败轮次（streak）的序号。每次 streak 开始（`checkFailures` 从 0 变 1）加一，streak 内不再变；清零时也不清它。用来判断一条 held 通知是否还属于当前这轮失败。创建时首检失败算第 1 轮：`failureStreak = 1`。
- `lastFailure?: { at: number; kind: FailureKind }`：最近一次脚本失败的时间和类型，给人看（`follow_list`）。`FailureKind` 在 `src/follow.ts`，`Job` 在 `src/jobs.ts`；jobs.ts 不能反向 import follow.ts，类型可放宽为 `string` 或把 `FailureKind`/`failureText` 挪到 types/jobs（implementer 选一种，不让 jobs.ts import follow.ts，那会成环）。
- `failures` 保持原义：检查失败 + 唤醒失败共用，驱动退避。`validateJob` 对三个新字段做形状校验（非负整数 / 布尔 / 对象）。
- `PendingWake.reason` 不收窄：`validateJob` 用 `WAKE_REASONS = CHECK_REASONS`（jobs.ts:214-215），收窄会让旧数据里带 `script-failed` 的 pendingWake 被 `loadJobs` 整行丢掉。

### 2.1 `tickJob`：`script-failed` 一律不唤醒

`src/follow.ts` 的 `tickJob`：先照旧走 `exhausted(job, at)` 的 close；之后**在** `if (!deps.schedule)` 与 pendingWake/schedule 分支之前，加一条独立分支：

```ts
if (outcome.reason === 'script-failed') {
  if (job.status !== 'active') return   // /follow stop、replaces 或 close 在 await checkJob 期间关掉了它：什么都不记、不发
  const kind = classifyFailure(outcome.error, outcome.errorKind)
  if ((job.checkFailures ?? 0) === 0) job.failureStreak = (job.failureStreak ?? 0) + 1
  job.checkFailures = (job.checkFailures ?? 0) + 1
  job.failures = (job.failures ?? 0) + 1
  job.lastFailure = { at, kind }
  job.nextCheckAt = at + backoffMs(job)   // 间隔 × 2^(failures−1)，封顶 MAX_BACKOFF_MS 6 小时
  if (job.checkFailures >= FAILURE_NOTICE_AFTER && job.failureNotified !== true) {
    job.failureNotified = true
    deps.save()
    try { deps.notifyFailure(job, failureNoticeText(job, kind)) } catch (e) { deps.emit({ ts: now(), event: 'error', ... }) }
  }
  deps.emit({ ts: now(), event: 'follow-check', job: job.n, outcome: 'failed', reason: redactShort(outcome.error ?? 'script failed'), failures: job.failures, next: job.nextCheckAt, level: 'warn' })
  deps.save()
  return
}
```

- **先查 `job.status !== 'active'` 再动任何字段**：`checkJob` 有 await，期间 `/follow stop`（index.ts 的 cancel）或 `follow_create` 的 replaces 可能已经把它关了（并把 `nextCheckAt` 清掉）。状态不是 active 的 job 不能因为这次迟到的结果被写回 failures、排下一次检查或发通知（d2 M1）。加一条可控 Promise 的测试：tick 开始 → 关任务 → 让 checkJob resolve 为失败 → 行不变、不通知。
- 删掉现在「首次失败唤醒任务会话」整段（`if (outcome.reason === 'script-failed' && (job.failures ?? 0) >= 1)` 约 :929-934）和 wake 前 `if (outcome.reason === 'script-failed') job.failures = Math.max(...)`（约 :976）。**不调 `schedule.create`，不建 `pendingWake`。**
- `changed`（脚本成功且输出变）与 `model` 两种唤醒不变；它们的 `job.failures = 0`（约 :909）旁边同时 `job.checkFailures = 0; job.failureNotified = false`。注意现有那行条件是 `outcome.reason !== 'script-failed'`，保留它把 `failures` 清零。
- 创建时第一次检查（`runFirstCheck` 之后，约 :505）：`first.run.status === 'failed'` 时 `job.failures = 1` 之外，还要 `job.checkFailures = 1`，`job.lastFailure = { at: now(), kind: first.run.failed }`。这样第一次定时检查再失败时 `checkFailures === 2` 就通知，文案「连续 2 次没跑成」与事实（创建那次 + 这一次）一致。
- 非 `sleep` 的 tick 路径里 `outcome.changed === false`（`same`）也在这之前清零（原逻辑已清零 failures，这里同样清零两个新字段）。

### 2.2 连续第 2 次失败：插件直接告诉 owner 一条

- 常量 `FAILURE_NOTICE_AFTER = 2`（放 `src/jobs.ts` 或 `src/follow.ts`，被 `follow.ts` 与 `index.ts` 共用）。触发条件是 `job.checkFailures >= FAILURE_NOTICE_AFTER && job.failureNotified !== true`，不是 `=== 2`：升级上来的老任务 `checkFailures` 为空，第一次失败记 1，第二次记 2 → 通知；`failureNotified` 持久化，重载不会重复通知；`failWake` 只动 `failures`，不会把通知提前或推后。
- `notifyFailure(job: Job, text: string): void` 在 `TimerDeps` 里是**必填**（不加 `?`），`index.ts` 的 `startCheckTimer` deps 里必须接上。
- 文案 `failureNoticeText(job, kind)`：
  `#8 的检查连续 2 次没跑成（脚本超时），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 8。`
  次数用 `job.checkFailures` 插值（正常第一次通知时是 2；若上次被 skip 后重试时已到 3，就写「连续 3 次」，不写死常量）；括号里用 `failureText(kind)`：`脚本超时` / `找不到脚本或解释器` / `脚本在开始前被改过，没跑` / `脚本报错（退出码非零）` / 新增 `脚本输出超过上限`。
- `CheckOutcome` 加 `errorKind?: RunFailure`；`checkJob` 在 `runScript` 失败那一处（jobs.ts:335 的 `if (!r.ok)`）填 `errorKind: r.kind`。其余 script-failed 来源没有 runner kind：`:330` 路径错、`:333` 被改过（`classifyFailure` 能从错误文本认出 ENOENT / modified），`tickJob` catch 里的异常（无 kind）。`classifyFailure(error, kind)` 加 `if (kind === 'output-limit') return 'output-limit'`（`FailureKind` 联合加 `'output-limit'`，`failureText` 加对应中文），否则 `classifyFailure('...', 'output-limit')` 会落到「退出码非零」。
- `index.ts` 的 `notifyFailure` 写法照 `closeNotify`：
  - `outcome: TurnOutcome = { sessionId: 'follow-<n>', turn: 0, completed: true, text, inputTokens: 0 }`；
  - `decision = decide(gateInput(text, 'follow-<n>', 0, false))`；
  - `skip` 且原因 `daily-limit` / `budget` → `{ kind: 'hold', reason: 'quiet' }`（照 `closeNotify`）；
  - **`skip`（disabled、duplicate、unbound、no-chat 等任何原因）：`job.failureNotified = false; saveJobsNow()`，这次没送出去，下一次失败再走一遍 gate。** 只认 `skip` 不认 `hold`：进 held 算已交给 owner。
  - `dispatch(d, outcome, undefined, job.n, { op: 'follow-failed:<n>:<now()>', held: { failureNotice: true, streak: job.failureStreak } })`；
  - 先 `emit({ ts: now(), event: 'follow-notice', job: job.n, outcome: d.kind, reason: d.kind === 'skip' ? d.reason : undefined, failures: job.checkFailures })`。
- 通知是系统消息：**不加** `job.pushes.count`，不碰 `end.done`，不改 `job.status`，不走 `follow_report`。它走同一套 gate 与 send：静默期/熔断 hold，冷却不 hold（通知带 `cooldownFree: true`，与预算耗尽通知同一路径：建任务的回读给 `lastConfirmedAt` 锚了点，5 到 15 分钟间隔的任务要等 30 分钟冷却结束才拿到通知；任务已经坏了，它不会有别的消息，通知一段只发一条，冷却防刷屏的理由对它不成立），被 gate 放行时由 deliver 计 `day.count += 1`，所以**占当天 dailyLimit 的一个名额**；如果它是第 6 条，`blocked()==='limit'` 会让所有任务今天不再检查，到午夜 rollover 恢复（现有行为，接受）。
- 发送失败的重试由 deliver 照旧处理（含 `:r1`、拒收熔断）；不额外处理。

### 2.3 held 的失败通知在释放时校验（不传真话）

- `HeldItem`（`src/types.ts`）加 `job?: number`、`failureNotice?: boolean`、`streak?: number`。`dispatch` 的 `after` 参数加 `held?: { failureNotice?: boolean; streak?: number }`，hold 分支 `state.held.push({ text, ts: now(), reason: decision.reason, ...(job !== undefined ? { job } : {}), ...after?.held })`。只有 `notifyFailure` 传 `held: { failureNotice: true }`，其它 hold（pushReport、exhausted、closeNotify）不带这个标记，行为不变。
- `releaseHeld` 在 `state.held.splice(...)` 之后：一条 `h.failureNotice === true` 的通知只有在其任务仍满足「`status === 'active'` 且 `(checkFailures ?? 0) >= FAILURE_NOTICE_AFTER` 且 `job.failureStreak === h.streak`」时才保留；否则**丢弃**，每条记 `emit({ ts, event: 'skip', reason: 'notice-stale', job: h.job })`。`streak` 必须比对，光看 `checkFailures >= 2` 不够：hold 进 digest → 成功清零 → 又连续失败 2 次时，旧通知会和新通知一起通过（d2 N1）。剩下的才组 digest。全部被丢时也要 `save()`（别把 splice 后的状态只留在内存）并清掉 releaseTimer，然后 return，不发送。`inFlight` 只放剩下的。
- 测试：hold 进一条（streak 1）→ 任务成功 → 又连续失败 2 次（streak 2，第二条通知直发或 hold）→ 释放时 streak 1 的旧条被丢、只发新条。
- 场景：23:00、23:30 两次失败，通知进 held；00:30 任务恢复成功 → `checkFailures = 0` → 08:00 释放时该条被丢，不会说「连续 2 次没跑成」；没恢复则 08:00 照常随 digest 发出。midnight rollover 先 `releaseHeld()` 再检查时间，hold 跨天保留本来就成立。
- `digestOp` 用剩下的 held 计算，不必改。

### 2.4 删 rule 0

没有 `script-failed` 的唤醒以后，rule 0（「检查本身坏了」）永远不会被合法引用。删干净：

- `follow_report` 的 schema 描述与 `reject('rule-zero-not-failed', …)` 分支；`ReportReject` 联合类型里的 `rule-zero-not-failed`；`wakePrompt` 里的 `0. 检查本身坏了…` 一行、`script-failed` 那一支（`检查脚本失败：…`）和未再使用的 `classifyFailure(outcome.error)` 调用。所有用户可见字符串：`follow.ts:565` 的 `脚本失败填 0`、`:572` 的 `0 到 N` 改成 1..N；`:580,:616,:617` 的 guard 变无条件。
- rule 范围 1..rules.length；0 或负数报现有 `rule-range`。
- `PendingWake.reason` 不收窄（见 2.0）。

### 2.5 失败后的处理回到分派会话

- 不新开自动唤醒，不加新工具，不放宽 `caller` 证明。owner 看到 2.2 的通知后回一句（例如「换个查法」），这条入站消息走现有 dsh-im → 分派会话 `im-push`；它有你原话的上下文，有 `follow_list` / `follow_cancel` / `follow_create`，可以决定重写一个新任务（`follow_create` 支持 replaces）还是关掉。
- 分派会话没有 bash / 网页工具，诊断不了超时本身；所以只把**事实**给它：`describeJob`（`src/follow.ts:758-773`）里 `checkFailures > 0` 时显示 `已连续失败 <checkFailures> 次检查（<failureText(kind)>，上次 <本地时间>）`，`lastFailure` 为空时只说次数；`checkFailures` 为 0 而 `failures > 0`（唤醒失败）保留现有 `已连续失败 N 次`。它调 `follow_list` 就能看到「检查连续失败 2 次（脚本超时，12-22 18:18）」，据此决定换数据源还是关掉。

## 3 不做

- 不因失败自动关闭或暂停任务。网络脚本是抖动的：任务 8 超时 4 次后 18:53 恢复并推出了结果。退避封顶 6 小时继续试。
- 不每次失败都通知；不再保留任何 `script-failed` 的模型唤醒。
- 不改 `wakeFailed`（调度失败）、`expireWake`、熔断、预算、静默期。
- 不改 taskPreset 的工具集。

## 4 验收

- 单测（`test/follow.test.ts` 的 timerHost、`test/index.test.ts`、`test/jobs.test.ts`）；**现有断言旧行为的测试要改写**（follow.test.ts:681-710、:435-444、:575-579；index.test.ts:421-431、:577-580；jobs.test.ts:168-169）：
  1. 脚本失败第 1 次：`creates.length === 0`（不建 schedule、无 pendingWake），`failures === 1`，`checkFailures === 1`，`nextCheckAt === at + interval`，`notifyFailure` 没被调；`lastFailure.kind === 'timeout'`（超时场景）。
  2. 第 2 次：`failures === 2`，`nextCheckAt === at + 2×interval`，`notifyFailure` 调一次，文案含 `#1`、`脚本超时`、`连续 2 次`、`/follow stop 1`，`failureNotified === true`；第 3、4 次不再通知，退避翻倍到 6 小时封顶。
  3. 成功后 `failures === 0`、`checkFailures === 0`、`failureNotified` 清除；再连续失败 2 次又通知一次；成功后的变化照旧唤醒。
  4. `failWake` 使 `failures` 变 1 后紧接一次 `script-failed`：`failures=2` 但 `checkFailures=1` → 不通知。
  5. `exhausted`（count 用满 / until 到期）仍先 close，不通知失败。
  6. `follow_report` 的 rule 0 被拒为 `rule-range`；`wakePrompt` 不含「检查本身坏了」；`follow_list` 在失败时含类型与时间。
  7. `index.test.ts`：`notifyFailure` 经 gate 发出带 op `follow-failed:` 的消息，不加 job.pushes，不触发 pause；静默期 → 进 held 带 `job`、`failureNotice` 与 `streak`，08:00 释放时任务仍在同一轮失败则 digest 含它；释放前成功则被丢、记 `notice-stale`、不发；失败 → 成功 → 再两败的旧条被丢只发新条；`duplicate`/`unbound` skip → `failureNotified` 被清，下次失败再试；notifyFailure 抛错时同样清回。
  9. 结束于 `await checkJob` 期间被关闭的任务：不写 failures、不排检查、不通知；`failures` 不因通知占 dailyLimit 之外的原因变化。
  8. 创建时首检失败 → `checkFailures=1`；下一次定时失败即通知。
- 隔离宿主 e2e（`npm run e2e:inbound`，约 13 分钟）：现有 6 个场景必须全过（证明没回归）。失败路径靠单测 + `timerHost` 伪时钟；e2e 不加新场景（每次 tick 60s、最小间隔 5 分钟，等两次失败要改 jobs.json，不值）。
- 生产：发版 0.4.0，部署，热重载后看 loaded；无脚本失败任务时不产生任何新消息。

## 5 未验证 / 留给后续

- 生产上没有下一次真实失败可等；失败路径靠单测与伪时钟集成测试。
- 升级瞬间可能残留一条旧版发出的 `script-failed` 唤醒（≤15 分钟 TTL）：模型引用 rule 0 会被拒为 `rule-range`，随后按 failed wake 退避。不专门兼容。
- `backoffMs` 对 `everyMinutes > 360` 的任务，第一次失败就把间隔从 >6h 降到 6h 封顶（现有行为，未改）。
