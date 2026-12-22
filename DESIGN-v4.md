# DESIGN-v4：检查脚本失败不再唤醒任务会话

基线 0.3.11（commit 59fc892）。范围：只有「检查脚本自己失败」这条路。改动面：`src/follow.ts`、`src/jobs.ts`、`src/index.ts`、单测、文档。

## 1 生产证据（2026-12-22）

- 任务 7、8 的抓取脚本超时（`timeout after 30000ms`）多次。旧逻辑 `tickJob`：同一次连续失败里第一次 `script-failed` 会以 reason `script-failed` 唤醒任务会话，之后才只退避。一旦中间有一次成功（`same` 把 `failures` 清零），下一次失败又会唤醒一次。
- 任务会话的预设 `im-push-task` 只有 `follow_report` 一个工具。模型没法查脚本、没法抓网页，三次失败唤醒：任务 7 推了一条「本次会话没有可用的网页抓取/脚本执行工具」给 owner（owner 回「为什么没有工具」，重建了任务）；任务 8 两次沉默，白花 2,253 和 2,993 token，owner 什么也没收到。
- 结论：失败时叫醒一个只有 follow_report 的模型，它除了道歉或沉默什么也做不了。这条唤醒必须删掉。

## 2 改什么

### 2.1 `tickJob`：`script-failed` 一律不唤醒、不退编号以外的事

`src/follow.ts` 的 `tickJob`，在「`!outcome.changed` 或 `baseline`」分支、`exhausted` 的 close、之后：

- 两种情况合并成一条路：`outcome.reason === 'script-failed'` 时不看 `failures`，直接 `job.failures = (job.failures ?? 0) + 1`，`job.nextCheckAt = at + backoffMs(job)`（间隔 × 2^(failures−1)，封顶 `MAX_BACKOFF_MS` 6 小时），保存，记现有 `follow-check` failed 行，return。**不调 `schedule.create`，不建 `pendingWake`。**
- 删掉现在「首次失败唤醒任务会话」整段（`if (outcome.reason === 'script-failed' && (job.failures ?? 0) >= 1)` 和后面 wake 前 `if (outcome.reason === 'script-failed') job.failures = Math.max(...)` 的遗留）。
- `changed`（脚本成功且输出变）与 `model` 两种唤醒不变。脚本成功（`same`/`changed`）时现有的 `job.failures = 0` 保留。
- 顺序：先走完现有的 `exhausted(job, at)` close（count 用满、until 到期），再进 script-failed 分支。现有「`outcome.digest !== undefined` 就写 `job.baseline`」保留。

### 2.2 连续第 2 次失败：插件直接告诉 owner 一条

- 常量 `FAILURE_NOTICE_AFTER = 2`（`follow.ts` 或 `jobs.ts`）。`tickJob` 在 **`job.failures === FAILURE_NOTICE_AFTER`** 时调用 `deps.notifyFailure?.(job, text)`。`failures` 只在成功检查时归零，所以一条连续失败里恰好触发一次；恢复后再连续失败 2 次会再通知一次。
- 文案由 `follow.ts` 生成，人话、不含内部术语、带编号和停法：
  `#8 的检查连续 2 次没跑成（脚本超时），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 8。`
  括号里用真实失败类型：超时 / 脚本报错（退出码非零）/ 找不到脚本 / 脚本被改过。现在 `CheckOutcome` 只带 `error` 字符串，`checkJob` 在失败时把 `r.kind` 丢了；给 `CheckOutcome` 加 `errorKind?: RunFailure`，由 `checkJob` 填上（`r.ok === false` 的三处、以及异常处按现有 `classifyFailure` 规则）。`tickJob` 用 `failureText(classifyFailure(outcome.error, outcome.errorKind))` 或等价映射。
- `TimerDeps` 加 `notifyFailure?(job: Job, text: string): void`。`index.ts` 在 `startCheckTimer` 的 deps 里接上，写法照 `closeNotify`：`TurnOutcome { sessionId: 'follow-<n>', turn: 0, completed: true, text, inputTokens: 0 }`，`decide(gateInput(text, sessionId, 0, false))`；`skip` 且原因是 `daily-limit` / `budget` 时改成 `{ kind: 'hold', reason: 'quiet' }`，其余照 `dispatch(decision, outcome, undefined, job.n, { op: 'follow-failed:<n>:<at>' })`。
- 这是系统消息，不是命中规则：**不加** `job.pushes.count`，不碰 `end.done`，不改 `job.status`，不走 `follow_report`。全局的 dailyLimit、静默期、冷却、熔断、去重仍由 gate 管。`follow-failed:` 的 op 用 `now()` 唯一化。
- 新事件：`follow-notice`（event，job，reason: 'script-failed'，failures）。写清进 README 事件清单。

### 2.3 删 rule 0

没有 `script-failed` 的唤醒以后，rule 0（「检查本身坏了」）永远不会被合法引用。删干净：

- `follow_report` 的 schema 描述与 `reject('rule-zero-not-failed', …)` 分支；`ReportReject` 联合类型里的 `rule-zero-not-failed`；`wakePrompt` 里的 `0. 检查本身坏了…` 一行、`script-failed` 那一支（`检查脚本失败：…`）和未再使用的 `classifyFailure(outcome.error)` 调用。
- rule 范围改为 1..rules.length；0 或负数报现有的 `rule-range`。
- `wakePrompt` 变成只处理 `changed` 与 `model` 两种唤醒；`PendingWake.reason` 的类型可以顺手收窄到 `'changed' | 'model'`（`CheckReason` 仍保留 `script-failed` 供 `lastCheckReason` 用）。若收窄导致旧数据兼容顾虑，可保持 `CheckReason` 不动，写进备注。

### 2.4 失败后的处理回到分派会话

- 不新开自动唤醒，不加新工具，不放宽 `caller` 证明。owner 看到 2.2 的通知后回一句（例如「换个查法」），这条入站消息走现有 dsh-im → 分派会话 `im-push`；它有你原话的上下文，有 `follow_list` / `follow_cancel` / `follow_create`，可以决定重写一个新任务（`follow_create` 支持 replaces）还是关掉。
- 分派会话没有 bash / 网页工具，诊断不了超时；所以不让它自动被叫醒来猜。通知文案里「想换个查法回我一句」就是这个入口。

## 3 不做

- 不因失败自动关闭或暂停任务。网络脚本是抖动的：任务 8 超时 4 次后 18:53 恢复并推出了结果。退避封顶 6 小时继续试。
- 不每次失败都通知；不再保留任何 `script-failed` 的模型唤醒。
- 不改 `wakeFailed`（调度失败）、`expireWake`、熔断、预算、静默期。
- 不改 taskPreset 的工具集。

## 4 验收

- 单测（`test/follow.test.ts` 的 timerHost、`test/jobs.test.ts`）：
  1. 脚本失败第 1 次：`creates.length === 0`，`failures === 1`，`nextCheckAt === at + interval`，无通知；
  2. 第 2 次：`failures === 2`，`nextCheckAt === at + 2×interval`，`notifyFailure` 被调一次，文案含 `#1`、失败类型、`/follow stop 1`；第 3、4… 次不再通知，退避翻倍到 6 小时封顶；
  3. 成功后 `failures === 0`；再连续失败 2 次又通知一次；成功后的变化照旧唤醒；
  4. `exhausted`（count 用满 / until 到期）仍先 close，不通知失败；
  5. `follow_report` 的 rule 0 被拒为 `rule-range`；`wakePrompt` 不含「检查本身坏了」；
  6. `index.test.ts`：`notifyFailure` 路径经 gate 发出带 op `follow-failed:` 的消息，不加 job.pushes，不触发 pause；静默期时 hold 进 digest。
- 隔离宿主 e2e（`npm run e2e:inbound`，约 13 分钟）：现有 6 个场景全过；新增场景证明真实宿主里脚本失败两次后任务会话零轮、owner 收到一条通知。若加场景代价过大，至少跑现有 e2e 证明没回归，并单独用单测覆盖失败路径。
- 生产：发版 0.4.0，部署，热重载后看 loaded；无脚本失败任务时不产生任何新消息。

## 5 未验证 / 留给后续

- 生产上没有下一次真实失败可等；失败路径靠单测与隔离宿主。
- `follow_list` 仍只在有失败计数时显示「已连续失败 n 次」，不带失败原因原文；需要时再加。
- 升级瞬间可能残留一条旧版发出的 `script-failed` 唤醒（≤15 分钟 TTL）：模型引用 rule 0 会被拒为 `rule-range`，随后按 failed wake 退避。不专门兼容。
