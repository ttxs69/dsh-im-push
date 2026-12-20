# DESIGN v2：一句话建跟进任务

状态：设计稿，未实现。基线：dsh-im-push 0.1.10（src/follow.ts、src/jobs.ts、src/index.ts、src/gate.ts）。对标依据：research/personal-agent/notes/t1-lingguang.md、t2-muse.md、t3-dots.md。

## 0. 目标与不变量

目标：owner 说一句「盯着 X」，分派会话调一次 `follow_create`，任务即建。检查方式、频率、打扰规则由模型定，不由用户提供脚本。

不变量（用户已定，本文不改）：
- 没有任何确认步骤。
- 检查逻辑由模型产生；回读只告知。
- 建任务后立刻查一次，现状作为首报推送。
- 到点由模型判断是否打扰，默认静默；推送必须引用任务里的规则。

现有门控不变：静默期、冷却、日上限、熔断、预算全部在代码里，模型绕不过。

## 1. 谁来做计划

做计划的是分派会话，不是任务会话。分派会话在同一个 turn 里写好脚本文本、频率、规则，作为 `follow_create` 的参数交上来。插件落盘脚本、建任务、立刻跑第一次检查。

放弃的方案：`follow_create` 只收目标，由任务会话（预设 im-push）首轮产计划。理由三条。任务会话的预设只挂 time-context，没有写文件工具，脚本仍要经工具参数回传。计划要在 `follow_create` 返回前就绪，否则回读里没有「怎么盯、何时推」，而等任务会话一轮是 10–60 秒的阻塞。计划的质量取决于模型，分派会话用的是强模型，任务会话的预设模型未必。

这个选择与权限一致：脚本的作者就是那个免审批、danger-full-access 的分派会话，它本来就能在同一台机器上以同一用户跑任何命令。

## 2. 数据形状

```ts
/** src/jobs.ts */
export type Check =
  | { kind: 'script'; path: string; args?: string[] }                      // v1：checks/ 里已有的文件
  | { kind: 'script'; path: string; args?: string[]; generated: true }     // v2：插件按模型给的源码写入
  | { kind: 'model'; question: string }

export interface NotifyRule {
  /** 一句话，用户的说法加模型的读法。≤120 字。 */
  text: string
  /** 用户原话里有「立刻 / 马上 / 一出就」这类词才标。 */
  urgent?: boolean
}

export interface Notify {
  /** 1–5 条。模型要推送时必须引用其中一条的下标。 */
  rules: NotifyRule[]
}

export interface Job {
  // …既有字段不变：n, status, origin, watch, everyMinutes, end, baseline, nextCheckAt, sessionId, scheduleId, failures, result, feedback
  /** 要盯的结果，一句话。给任务会话看，区别于 watch（用户原话）。 */
  goal: string
  check: Check
  /** v2 任务必有；v1 行没有。 */
  notify?: Notify
  /** 首报状态。v1 行没有这个字段，按 delivered 处理。 */
  firstReport?: { status: 'pending' | 'delivered'; at?: number }
  /** 本任务今天已推的条数，按 timeZone 的日期键重置。 */
  pushes?: { date: string; ordinary: number; urgent: number }
  /** 最近 3 条已推送的正文前 200 字，给静默判断看，防重复推用户已知的事。 */
  reports?: { at: number; text: string }[]
}
```

常量（写死，不进 config）：

```ts
export const NOTIFY_RULES_MAX = 5
export const RULE_TEXT_MAX = 120
export const REPORT_TEXT_MAX = 500
/** 对标 Muse：主动消息普通 2 条/天，含紧急最多 3 条。按任务计，不是按插件计。 */
export const JOB_ORDINARY_PER_DAY = 2
export const JOB_ABSOLUTE_PER_DAY = 3
export const SCRIPT_SOURCE_MAX = 16 * 1024
```

jobs.json 的 `version` 仍是 1：新增字段全部可选，旧文件原样加载。

## 3. 建任务流程

`follow_create.execute` 按这个顺序：

1. 校验参数、调用者、active 上限（既有逻辑）。
2. `check` 是 `source` 形式时先分配编号，再写 `checks/job-<n>.<ext>`（见第 5 节）。写失败返回 ArgError，不留半成品。
3. `allocateJob`：`status: 'active'`，`firstReport: { status: 'pending' }`，`pushes: { date, ordinary: 0, urgent: 0 }`，`nextCheckAt` 不设。
4. 立刻跑一次 `checkJob`。结果只用来写首报提示词，基线照常记下。
5. `schedule.create`，`new_once`，`at: now+1s`，prompt 是首报提示词（第 6 节）。失败则删行、删脚本、回退编号，返回 fail。
6. 拿到 sessionId 后设 `sessionId`、`scheduleId`、`nextCheckAt = now + everyMinutes`，`wakePending.add(n)`，保存，`jobAdded()`。

与现状的差别：holder 轮没了。现在建任务先用一轮「只回复一个句号」占住会话，第一个检查才叫模型。v2 把这一轮换成首报，每个任务省一轮。这也消掉一个竞争：如果保留 holder 轮又立刻检查，两个调度在同一秒投递同一会话，`wakePending` 会被先结束的那一轮吃掉。

配套改动：`dueJobs` 跳过没有 `sessionId` 的行。现在 `(j.nextCheckAt ?? 0) <= now` 把创建中的行当成到期，分钟 tick 落进创建窗口会走 `wakeFailed`。

## 4. 工具定义

### follow_create

```ts
parameters: {
  type: 'object',
  additionalProperties: false,
  properties: {
    watch: str('要盯的事，用用户原话'),
    goal: str('一句话：什么算有结果。给任务会话看，不含检查手段'),
    check: {
      type: 'object',
      additionalProperties: false,
      description: '怎么查。能从这台机器直接读到的（文件、git、HTTP 接口、进程）用 script；要读网页再下判断的用 model。',
      properties: {
        kind: { type: 'string', enum: ['script', 'model'] },
        source: str('完整脚本文本，首行必须是指向绝对路径的 shebang。只在有值得说的事时输出，没事输出空'),
        path: str('checks 目录里已有脚本（用户点名某个文件时用）'),
        args: { type: 'array', items: { type: 'string' } },
        question: str('每次到点问模型的那句话（kind model）'),
      },
      required: ['kind'],
    },
    everyMinutes: { type: 'integer', description: 'script 5–1440，model 30–1440。用户没说就 script 15、model 120' },
    notify: {
      type: 'object',
      additionalProperties: false,
      description: '什么情况才打扰用户。默认静默，只有命中一条规则才推。写用户在意的结果，不写「有变化」。',
      properties: {
        rules: {
          type: 'array',
          minItems: 1,
          maxItems: NOTIFY_RULES_MAX,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { text: str('一条规则，一句话'), urgent: str('用户要求立刻知道的才为 true') },
            required: ['text'],
          },
        },
      },
      required: ['rules'],
    },
    end: END_SCHEMA,
  },
  required: ['watch', 'goal', 'check', 'everyMinutes', 'notify'],
}
```

`check` 的约束：`source` 与 `path` 二选一，都给报错；`kind: 'model'` 必须有 `question`，不得有 `source` / `path`。

description 要点（替换现在那段）：盯一件事用它不用 schedule_create；用户一句话就够，不要问用户脚本在哪、多久查一次、什么时候推，这些你自己定；脚本能直接读到的用 script，model 每次检查花一次模型；规则写「什么结果值得打扰」，不写「有更新就推」。

output.render 回读模板：

```ts
output: {
  schema: OK_SCHEMA,
  render: (_args, value) => {
    const v = value as { ok: boolean; n?: number; text?: string; plan?: string[]; rules?: string[] }
    if (!v.ok) return [{ type: 'text', text: v.text ?? '' }]
    const lines = [
      `跟进任务 #${v.n} 已建。`,
      ...(v.plan ?? []),
      '打扰规则：',
      ...(v.rules ?? []).map((r, i) => `${i + 1}. ${r}`),
      '现在先查一次，随后把现状告诉你。不满足规则的不推。',
      '把以上内容原样告诉用户，不要加别的。',
    ]
    return [{ type: 'text', text: lines.join('\n') }]
  },
}
```

`plan` 由插件拼好，不让模型自己编：
- script：`检查：每 15 分钟在本机跑一次脚本`
- model：`检查：每 120 分钟问一次模型`
- end：`有结果即止` / `最多 5 次` / `盯到 12-25 18:00`

规则行带「（紧急）」后缀当 `urgent`。回读经分派会话的普通回复送达，是被动回复，不过插件门控。

### follow_report（新增）

任务会话用。只有通过它才能把内容推给 owner；唤醒轮的最终文本不再直接推送。

```ts
parameters: {
  type: 'object',
  additionalProperties: false,
  properties: {
    n: { type: 'integer', description: '任务编号' },
    rule: { type: 'integer', description: '引用的规则下标，从 1 起；0 只用于检查本身坏了（脚本失败、问题答不了）' },
    first: { type: 'boolean', description: '这是首报：说清现状。首报不引用规则' },
    text: str('推给用户的话，先说事实，≤200 字'),
    urgent: { type: 'boolean', description: '只在引用的规则标了 urgent 时可为 true' },
  },
  required: ['n', 'text'],
}
```

校验，任何一条不过都返回 `{ ok: false, text }`，模型可以在同一轮改了重调：
- `rule` 与 `first` 恰好一个。
- 调用会话 id 等于 `job.sessionId`，`job.status === 'active'`，`wakePending` 里有 n。
- `rule` 在 `0..rules.length`。
- `urgent: true` 时 `rules[rule-1].urgent === true`。
- `first: true` 时 `job.firstReport.status === 'pending'`。
- 当日计数：普通推送 `ordinary < 2`；`urgent` 时 `ordinary + urgent < 3`。

通过后插件执行：
1. `wakePending.delete(n)`；`first` 时置 `firstReport.status = 'delivered'`。
2. 正文加 `#n ` 前缀，`decide(gateInput(text, sessionId, 0, overBudget(state), requested: true))`，走 `dispatch`。operationId `follow-report:<n>:<ts>`。
3. send 或 hold 时：`end.kind === 'result'` 置 `reported`，写 `result`，追加 `reports`（留最近 3 条），`pushes` 加一（首报不计）。记事件 `follow-report`，带 `rule`、`urgent`、`first`。
4. 返回 `{ ok: true, text: '已推' | '已暂存，稍后合并发出' }`。

唤醒轮结束时（`handle`）：`wakePending` 已被工具吃掉，文本一律丢弃，记 `skip` reason `follow-tool-reported`。模型没调工具却回了非句号文本，按唤醒失败处理：`wakeFailed`，恢复旧基线，`failures + 1`，退避，记 `follow-wake failed` reason `no-rule-cited`。下一次检查会再看到同一变化，模型有第二次机会。这就是「必须引用规则」的执行点：没有合法引用，文本到不了用户。

### follow_list

每行加：`规则 N 条；今日已推 a/2，紧急 b`。

### follow_cancel

不变。顺带删 `checks/job-<n>.*`。

## 5. 生成脚本的约束

| 项 | 规定 | 理由 |
|---|---|---|
| 存放 | `$DSH_HOME/im-push/checks/job-<n>.<ext>`，目录 0700，文件 0700，`flag: 'wx'` 不覆盖 | 复用 `resolveCheckPath` / `assertInsideChecks` 的全部路径校验，不新开目录；编号唯一所以不会撞 |
| 扩展名 | 按 shebang 解释器取名：sh/bash/zsh → `.sh`，python → `.py`，node → `.js`，其余无扩展名 | 人能读、编辑器能识别，运行不依赖它 |
| 首行 | 必须 `#!` 加绝对路径；解释器文件必须存在 | 把 ENOENT / ENOEXEC 类错误提前到建任务时，不让它变成第一次检查的 script-failed |
| 大小 | 源码 ≤16 KB | 够写任何检查；再长说明模型把逻辑放错了地方 |
| 执行 | `execFile`，无 shell，cwd 不变（宿主的） | 与 v1 相同 |
| env | 只有 `PATH`、`HOME`、`LANG` | 与 v1 相同。API key、DSH 变量不进脚本，也就不进被推到 IM 的输出 |
| 超时 / 输出 | 30 秒，`maxBuffer` 4 MB，给模型 1,500 字 | 与 v1 相同 |
| 写操作 | 不限制 | 见下 |

不限制写操作的理由：脚本的作者是分派会话，它在同一台机器、同一用户下有 danger-full-access 和全部工具。给它的产物套沙箱，防不了作者，只防得了正常检查：`git fetch` 看远端有没有新提交、把上次看到的状态存进临时文件做增量，这些都要写。Muse 的 Mac 侧「No shell or program runner」是因为它的作者在云端、本机只是被读的设备；这里的作者就在本机，前提不同。

真正的威胁是 bug，不是恶意。对应的缓解已经在：env 白名单（密钥不会出现在推送里）、输出截断、超时、日志 `redact`。进程组 kill（超时后孙子进程存活）仍是 TODO 里那条，v2 不改。

给模型的脚本写法指引，进工具描述：
- 只在命中规则时输出事实，平时输出空。空输出摘要不变，不唤醒，零 token。
- 输出要能让另一个没跑过脚本的模型判断，把关键数字和路径写出来。
- 不要在脚本里做通知逻辑，判断留给任务会话。

## 6. 提示词

### 首报

```
这是跟进任务 #n：{watch}。要盯的结果：{goal}。

这是建任务后的第一次检查，用户已经知道任务在建，还没看到任何现状。
{script：下面是刚在本机跑出的输出 / model：请回答——{question}}

用 follow_report（first: true）告诉用户现状：1–3 句，先说现在是什么样，再说按规则下一步等什么。不要引用规则，不要给建议。
拿不到现状就照实说拿不到，用 rule: 0。
不要自己再运行脚本（{path}），你的会话可能读不到它要读的文件。
```

### 到点检查

```
这是跟进任务 #n：{watch}。要盯的结果：{goal}。

打扰规则（默认静默，只有命中一条才推）：
0. 检查本身坏了
1. {rule}
2. {rule}（紧急）

用户已经收到的：
- {MM-DD HH:mm} {text}

{这次检查的输出或问题的答案}

判断：这次的内容命中哪条规则？一条都不命中，或者和用户已收到的重复，只回复一个句号。
命中就调 follow_report，rule 填那条的下标，text 先说事实、再差多远够下一档，200 字内。
规则没标紧急就不能传 urgent。不要自己再运行脚本。
```

要点：规则在提示词里带编号，与 `follow_report.rule` 同序；「已收到」列表是防 Dots 那种推用户早已知道的事；句号是既有的静默令牌。

## 7. 首报与门控

| 门 | 首报 | 到点检查 |
|---|---|---|
| 静默期 | hold，结束后并入 digest（既有） | 同 |
| 冷却 | 豁免（`requested: true`，既有） | 同 |
| 日上限 | 推送时被 `daily-limit` 拦下，`firstReport` 保持 `pending`，下一次到点检查补交 | `blocked()` 返回 `limit`，tick 不跑检查，推迟到本地零点 |
| 熔断 | 同上，`circuit` 开着时 hold | `blocked()` 返回 `circuit`，不检查 |
| 预算（token） | 同上 | `blocked()` 返回 `budget`，不检查 |
| 任务日上限 | 不计 | 普通 2，含紧急 3 |
| 重复（60 分钟同正文） | 照常 | 照常 |

首报与到点检查不同的一点：第 3 节的第 4、5 步在 `follow_create` 里直接跑检查、直接建会话，不经过 `blocked()`。所以日上限或预算用完时首报仍会花一轮模型，然后在推送时被拦下。这是有意的：回读已经承诺「随后把现状告诉你」，拦住不跑会让用户以为任务没建。代价是白花一轮，记 `skip`，不重试，到点检查补交。

## 8. 旧任务兼容

- `notify` 缺失的行走 v1 语义：唤醒提示词不带规则，唤醒轮的文本按现状过 gate 推送，不要求 `follow_report`。`handle` 里按 `job.notify === undefined` 分支。
- `check` 没有 `generated` 的行是用户点名的脚本，路径校验、运行方式不变。
- `firstReport` 缺失按 `delivered`。
- 不做迁移。active 上限 20，旧任务会自然结束。
- `validateJob` 加：`notify.rules` 非空、≤5、每条 `text` 非空；`generated: true` 时 `path` 必须匹配 `^job-<n>\.`。不过的行照旧丢弃并记 `follow-drop`。

## 9. 验证

### 单测

- `follow_create`：`source` 与 `path` 同给报错；无 shebang 报错；shebang 解释器不存在报错；源码超 16 KB 报错；`notify.rules` 空或超 5 报错；`rule.text` 超 120 字报错。
- `follow_create`：成功后文件落在 `checks/job-<n>.sh`、0700、内容等于 source；jobs 行带 `generated: true`、`firstReport.pending`、`notify`。
- `follow_create`：schedule.create 失败时行、编号、脚本文件三样都回退。
- `follow_create`：render 输出含「#n 已建」「检查：」「打扰规则：」和带序号的规则；失败时 render 原样输出错误句。
- `follow_create`：建成时 `wakePending` 有 n，`nextCheckAt = now + everyMinutes`，holder 提示词不再出现。
- `dueJobs`：没有 `sessionId` 的行不被取出。
- `follow_report`：`rule` 与 `first` 都给、都不给 → 拒；`rule` 越界 → 拒；非任务会话调用 → 拒；`wakePending` 无 n → 拒；`urgent` 但规则未标 → 拒；`first` 但已 delivered → 拒。
- `follow_report`：当日第 3 条普通 → 拒，返回文案说明；第 3 条紧急 → 过；第 4 条 → 拒。
- `follow_report`：通过后走 `decide`，`requested` 为真（冷却不压）；静默期 hold；正文带 `#n `；operationId 形如 `follow-report:<n>:<ts>`；`end.kind === 'result'` 时置 `reported`。
- `handle`：唤醒轮没调工具回了长文本 → 不推，`follow-wake failed` reason `no-rule-cited`，基线恢复为旧值，`failures + 1`。
- `handle`：工具已报告的那一轮，最终文本丢弃，记 `skip follow-tool-reported`。
- `handle`：`notify` 缺失的 v1 行，文本照旧过 gate。
- 提示词：首报含 goal 与输出；到点提示词规则编号从 0 起、urgent 规则带「（紧急）」、「已收到」最多 3 条。
- `validateJob`：带非法 `notify` 的行被丢弃。

### 隔离宿主 e2e

沿用 spike/follow.patch.yml + spike/follow-stub.ts，`DSH_HOME=/tmp/im-push-v2`。

1. stub 发 owner 消息「盯着 dev 下的仓库，有未提交的就告诉我」。断言：`follow-create ok`；`checks/job-1.*` 存在且 0700；jobs.json 行带 `notify` 与 `firstReport.pending`；没有 holder 轮（该会话第一条 `turn` 之前有 `follow-wake reason=first`）。
2. 首报：`follow-report first=true`，stub-sent.jsonl 有一条「#1 」开头的现状。
3. 脚本无变化跑两次 tick：只有 `follow-check same`，没有 `turn`。
4. 改仓库让脚本输出变化：`follow-wake changed`，模型回句号，无推送，`pushes` 不变。
5. 让模型调 `follow_report rule=2 urgent=true` 而规则 2 未标：工具返回拒绝，同轮重调去掉 `urgent` 后推送成功。
6. 一天内第 3 条普通推送被拒，事件 `follow-report rejected:ordinary-cap`。
7. 回「做了 1」：Job closed，脚本文件删除。
8. 放一个 v1 形状的行进 jobs.json 后重启宿主：任务仍在，唤醒轮文本照旧推送。

### 生产验证

1. 打包、`dsh plugin add` 新版，看 `plugin_manager` 的 application 是否 applied，不谈重启。
2. QQ 发「盯着 dsh-im-push 的 CI，红了告诉我」。看三样：QQ 收到回读（含规则列表）；一分钟内收到「#n 」首报；`~/.dsh/logs/im-push.jsonl` 有 `follow-create ok` → `follow-wake first` → `follow-report first`。
3. `cat ~/.dsh/im-push/jobs.json | jq '.jobs[-1] | {check, notify, firstReport, pushes}'`。
4. 第二天看 `pushes` 是否按日期重置、有无 `no-rule-cited`。
5. 回「做了 n」关闭。

## 10. 未核实项

- (a) 任务会话的预设（只挂 time-context）在生产宿主里能否看到 `follow_report`。EVENTS 的未核实 (a) 只在隔离宿主上看过。看不到则 v2 的任务全部静默，e2e 第 2 步会先暴露。
- (b) 预设背后的模型能否稳定调工具并选对下标。没有数据；需要拿 20 条真实「盯着」请求跑一遍统计。
- (c) 分派会话一次写成可用脚本的成功率。第一条生产任务的脚本是模型写的，样本 1。
- (d) `count` 型 `end` 在现状下只报一次就停（`reported` 之后 `dueJobs` 不再取）。v2 没改这个语义，是否要改成「报一次继续盯到次数用完」待定。
- (e) 首报在日上限或预算用完时白花一轮模型（第 7 节）是否常见。生产 dailyLimit 已是 12。
- (f) 回读走 QQ 被动回复窗口，55 分钟内 4 条；一次建任务占一条。多个任务连建会不会撞窗口上限没测。

## 11. 不在本文范围

- 任务会话提议改规则、改频率（灵光步骤 9）。需要 `follow_revise`，另起。
- 周期性汇总类规则（「每周日小结」）在现有 `end` 语义下表达不了，见 (d)。
- checks 白名单进 config。TODO 里的结论不变。
