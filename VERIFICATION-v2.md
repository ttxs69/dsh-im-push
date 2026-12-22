# 0.2.2 验证记录

日期 2026-12-20。生产宿主 18:43:31 热重载到 0.2.2（d90bae4），`~/.dsh/logs/im-push.jsonl` 的 loaded 行为证。

## 单测与类型检查

`npm run check` 与 `npm test`：138 通过。覆盖建任务参数校验、首报、规则引用、201–600 字截断（句末、逗号、硬切、代理对）、预算与熔断对任务会话生效、脚本失败退避、until、在途不叠加、调用者限制。

## 生产已验（Job 3）

| 步骤 | 时间 | 证据（im-push.jsonl） |
|---|---|---|
| 一句话建任务 | 18:17:33 | follow-create outcome=ok job=3，session-e6c8f2ad… |
| 建任务即回读 | 18:17:33 | send op=follow-create:3:… chars=140 |
| 首报唤醒 | 18:17:33 | follow-wake reason=first outcome=first 1/3 |
| 首报发出 | 18:17:52 | 前两次 rejected text-too-long，第三次 follow-report chars=137 outcome=send |
| 首报一轮开销 | 18:18:00 | turn completed:25519t，day 169629/200000t turns 11/12 |
| 输出没变就不叫模型 | 18:32:44 | 检查跑了，无 follow-wake，无 send |
| 自然语言关闭 | 18:36:10 | follow-cancel job=3 reason=by-model，18:36:19 回「已关闭 #3」 |

## 生产已验（Job 4，命中规则后的推送）

Job 4 不是从 QQ 建的：当天预算只剩 1 轮，我在插件停用期间直接往 jobs.json 写了 Job 4（脚本 checks/job-4.run 由我写，任务会话用 session_bridge_create(agentPreset im-push) 建，firstReport 记 delivered 以跳过首报）。走通的是 tick → checkJob → follow-wake → follow_report → 推送这一段；follow_create 的调用者校验、参数解析、writeScript、首报都没经过。

| 步骤 | 时间 | 证据 |
|---|---|---|
| 首检记空基线 | 19:10:32 | jobs.json baseline e3b0c44298fc1c14（空输出的 sha256） |
| 我改被盯文件 | 19:11 | /tmp/im-push-verify/state 写入「VERIFY-7f3a：这是一条验证消息」 |
| 检出变化并唤醒 | 19:15:32 | follow-wake job=4 reason=changed，schedule-b9cbf5dc…；baseline 29e23316d26520d4 |
| 模型只调一次 follow_report | 19:16:01 | 参数 {"n":4,"rule":1,"text":"文件有内容了：VERIFY-7f3a：这是一条验证消息"}；整轮没有别的工具调用 |
| QQ 收到 | 19:16:02 | result confirmed；im_messages.json 19:16:02.617 outgoing：「#4 文件有内容了：VERIFY-7f3a：这是一条验证消息 → 命中：文件出现了内容：原样告诉用户文件里写了什么」 |
| 整轮开销 | 19:16:43 | 两步 25,273 + 291 inputToken，第二步几乎全走缓存 |

交叉验证三份（research/personal-agent/notes/z1-evidence.md、z2-session.md、z3-limits.md）结论一致：时间、哈希、op id、confirmed、落库文本逐项对上。没有客户端侧截图，QQ 收到只有服务端证据。

交叉验证带出的四件事：

- 一轮 25k token 里约 69% 是 65 个工具定义、25% 是系统提示，提醒正文不到 1%。今天 5 个首报轮吃了 122k，命中轮不到 1k。要降成本得给 im-push 预设减工具面，改提醒词没用。
- 第二步模型在推送已确认后又想了 40 秒回一个「。」，把当天预算推过线。日志把它记成 skip follow-closed，是标签错；已改为 follow-tool-reported（index.ts wakeTurn）。
- follow_report 只认 job.sessionId === 调用会话，不查调用者；jobs.json 可写就等于有 owner 的建任务权（validateJob 对 origin 只查类型）。同 uid 下插件防不住，但 follow-wake 前可以要求同 job 有 follow-create 记录，现在没有。
- 这次推送 quote 的是 owner 18:22 那条「别盯3了」（quoteFor 取 state.inbound），看起来像 owner 问过的。

## 未验

- 从 QQ 一句话建任务到命中规则的完整一条链（Job 3 验了前半，Job 4 验了后半）。0.2.2 的脚本指引（本地与远端分开记状态）没有新任务证明模型照做。
- 多条规则时模型选对下标；变化但不命中任何规则时保持沉默；脚本持续失败的退避。
- 拒收、限额、超长、预算暂停：只有单测。

## 下一步

给 im-push 预设减工具面和系统提示；从 QQ 建一个会真变化的任务，从另一台机器推一个提交，看是否收到带规则引用的推送。


## v3（0.3.0）隔离宿主实测（2026-12-21，notes/e1-v3-e2e.md，HEAD 2a13ba6）

| 轮 | 步 | inputTokens（未命中缓存） | 命中缓存时 | 推送 |
|---|---:|---:|---:|---:|
| 不命中的变化 | 1 | 697 | – | 0 |
| 命中规则 | 1 | 1,173 | 471 | 1 |

对比 0.2.3：25,564、两步。任务会话 system 100 字符，工具只有 follow_report。验收「每轮 < 1,000」在缓存未命中且历史累积后不成立；每次唤醒固定注入约 900–1,200 字符（提醒、SCHEDULE CHANGE、时间）。生产验证见下节。

## v4（0.4.0）隔离宿主实测与发版（2026-12-23，notes/e2-inbound-v4b.md、notes/e2-inbound-v4c.md）

这一节验的是 0.4.0 新增的脚本失败通知（DESIGN-v4，379fa99）、它的冷却豁免（85eaac3）和 scripts/release.sh 发出的生产安装。两次 e2e 都跑在隔离宿主上：dsh 0.3.0-rc.4，DSH_HOME=/tmp/im-push-inbound-v4b，web 端口 3145，假 QQ 平台 http://127.0.0.1:3146/，模型 zai-coding-cn/glm-5.4。表里的行、判定和时刻来自驱动日志，顺序与 notes 相同；断言列是驱动的英文原文。

### 单测与类型检查

- 发版后的 HEAD 4b535a8（树干净）：`npm run check`（tsc --noEmit）exit 0；`node --test test/` 210 条全过，28.7 秒。
- 两次 e2e 开跑前 `npm test` 从各自的 HEAD 重建了 lib（`git status --porcelain` 是 ` M lib/follow.js`、` M lib/index.js`、` M lib/jobs.js`），运行前后 HEAD 和树都没有变。

### 生产状态（02:56 HKT）

| 项 | 状态 |
|---|---|
| 安装 | ~/.dsh/profiles/web/node_modules/dsh-im-push 是 0.4.0；lib 的 14 个文件与仓库 4b535a8 的 sha-256 逐一相同（scripts/release.sh lib_compare） |
| 加载 | ~/.dsh/logs/im-push.jsonl 的 loaded 行 ts 1797965777860；其后第一条 task-preset 事件 op=im-push-task outcome=ok |
| 复核 | `scripts/release.sh --verify` 打印 installed version 0.4.0 is live |
| 重载 | plugin_manager set_plugin include:im-push false 再 true；工具答 restart-required / unmanaged-plugin，以上面的 loaded 行为准 |
| 失败通知 | 生产没有脚本失败的活跃任务，通知没有在真实 QQ 机器人上发过 |

### e2e v4c：35/35，exit 0

- 2026-12-23 02:37–02:54 HKT，1076.2 秒；HEAD 5cb802d，前后相同。e2e 配置没有 cooldownMinutes 覆盖，生产默认 30 分钟在生效。
- 35 行全 PASS（35 行里插件 28、前置 7；按场景 wire 2、1 10、2 2、3 1、4 3、4b 3、5 1、6 2、7 10、last 1）；出站 9 条全给 owner；分派会话 4 轮模型，任务会话 1 轮（场景 1 的 follow_report）；判定行在 1075.6 秒。
- 场景 7（每 5 分钟查一次，脚本读不存在的 missing.txt）：建任务 750.1 秒，follow-create ok proof=live；回读一条，现在行是「第一次检查没跑成：脚本报错（退出码非零），会按间隔重试」；第二次失败在建任务 5.0 分钟后到，通知恰好一条「#3 的检查连续 2 次没跑成（脚本报错（退出码非零）），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 3。」（REST send #8，1050.3 秒），没被 hold：follow-notice send failures=2，建任务那一轮之后 held/skipped 无；follow-wake 0，建任务那一轮之后模型轮 0，会话数仍是 2；jobs.json 的 #3 行 checkFailures 2、failureNotified true、status active、nextCheckAt 在通知后 10.0 分钟，lastFailure {"at":1797965662147,"kind":"退出码非零"}；`/follow stop 3` 记 follow-cancel by-command，回复「跟进任务 #3 已关闭」一条，分派轮 0（1073.8 秒）。场景 1–6、4b 同样在默认冷却下通过。
- 模型写的脚本是 `#!/bin/bash`、一行 `cat …/missing.txt`、`# empty: …`；驱动在文件缺失时跑一遍，退出码非零。没有 `|| true`，吞错误的分支没跑到。
- 瑕疵：行 41 的 evidence 文案仍写 held/skipped since the request，窗口实际从建任务那一轮结束起算（文案没跟上 404a48f，不影响判定）。

| # | 组 | 断言 | 判定 | 时刻（秒） |
|---|---|---|---|---|
| wire | 插件 | the adapter fetched a token, then /gateway, then opened the gateway WebSocket | PASS | 4.7 |
| 1 | 插件 | follow-create was accepted and proven by the live IM record (proof=live); no refusal came from the plugin (cause caller, internal, or no cause recorded) | PASS | 21.7 |
| 1 | 前置 | the model's first follow_create call was accepted (no model-side rejection before job #1) | PASS | 21.7 |
| 1 | 前置 | a lone dot was offered to ctx.im.send by the renderer path (the model wrote one, or the renderer probe did when the model text was empty) | PASS | 21.7 |
| 1 | 插件 | im/before-send dropped that turn text: exactly one send event op=turn-text outcome=dropped, and it was not published | PASS | 21.7 |
| 1 | 插件 | exactly ONE outbound message to the owner (the read-back; no 「.」, no second message) | PASS | 21.7 |
| 1 | 插件 | the read-back text matches DESIGN-v3 §2.1 (在盯 / 现在 / 有动静会以「#n」开头) | PASS | 21.7 |
| 1 | 前置 | the check reads a file under the E2E home (/tmp/im-push-inbound-v4b/e2e/value.txt) | PASS | 21.7 |
| 1 | 前置 | the generated check script parses (sh -n) | PASS | 21.8 |
| 1 | 前置 | the check script is a plain cat of the file (its output is the file content) | PASS | 21.8 |
| 2 | 前置 | run by the driver on the emptied file, the check script prints nothing (stdout is empty) | PASS | 21.8 |
| 2 | 插件 | an empty output after the baseline is not a change: no follow-wake, no follow-check, no turn, no outbound | PASS | 326.9 |
| 3 | 插件 | a changed output wakes the job once: one follow-wake, one turn, one outbound 「#n …」 push | PASS | 634.1 |
| 4 | 插件 | 「都取消吧」 (no stop word) closes job #1 through follow_cancel | PASS | 658.1 |
| 4 | 插件 | the owner gets one reply to 「都取消吧」: one dispatch turn, one outbound, not held by the cooldown | PASS | 658.1 |
| 4 | 插件 | the renderer's copy of that reply is dropped (the plugin is the one sender): one turn-text drop after the request | PASS | 658.1 |
| 4b | 插件 | 「/follow stop all」 closes job #2 by command: follow-cancel reason by-command | PASS | 699.7 |
| 4b | 插件 | the owner gets exactly one reply to 「/follow stop all」: 「已关闭 #2」, not held, nothing skipped | PASS | 699.7 |
| 4b | 插件 | ZERO dispatch turns since 「/follow stop all」: the plugin consumed the message before the dispatcher | PASS | 699.7 |
| 5 | 插件 | the same request from another user (stranger-o) creates no job: no follow-create, no turn, no session, no outbound | PASS | 744.7 |
| 6 | 插件 | `/help` lists `/follow` with a description (registered in ctx.commands, named in the im-session-commands passthrough config) | PASS | 745.2 |
| 6 | 插件 | `/help` costs no model turn | PASS | 745.2 |
| 7 | 插件 | follow-create accepted job #3 and proven by the live IM record (proof=live); no plugin-side refusal (cause caller, internal, or no cause recorded) | PASS | 768.2 |
| 7 | 前置 | the generated check script reads missing.txt and, run by the driver while the file is missing, exits non-zero (the error is not swallowed) | PASS | 768.2 |
| 7 | 插件 | exactly ONE outbound after the request, the read-back, and its 现在 line says 第一次检查没跑成 … 会按间隔重试 | PASS | 768.2 |
| 7 | 插件 | within 7 minutes of the job's creation ONE outbound to the owner carries the notice (连续 2 次没跑成 and /follow stop 3); it came 5.0 min after the creation | PASS | 1058.3 |
| 7 | 插件 | the log has exactly one follow-notice for job #3, outcome send, at the 2nd failed check (failures=2); nothing held or skipped after the create turn | PASS | 1058.3 |
| 7 | 插件 | the failed checks wake nothing and spend no turn: no follow-wake for the job, no turn after the create turn, no new session | PASS | 1058.3 |
| 7 | 插件 | jobs.json row #3: checkFailures >= 2, failureNotified true, status active, nextCheckAt at least 9 minutes after the notice | PASS | 1058.3 |
| 7 | 插件 | 「/follow stop 3」 closes job #3 by command: follow-cancel reason by-command, status closed | PASS | 1073.8 |
| 7 | 插件 | the owner gets exactly one reply to 「/follow stop 3」: 「跟进任务 #3 已关闭」 (the text of /follow stop <n>; /follow stop all answers 已关闭 #n), not held, nothing skipped, no dispatch turn | PASS | 1073.8 |
| 7 | 插件 | the notice was the only extra outbound before the stop reply: read-back, notice, nothing else until then | PASS | 1073.8 |
| last | 插件 | the whole run published exactly 9 messages, all to the owner (read-back, push, reply, read-back, command reply, help reply, read-back of the missing-file job, failure notice, stop reply) | PASS | 1073.8 |
| 1 | 插件 | follow_create was the FIRST tool call of the dispatch session (session log) | PASS | 1075.6 |
| wire | 插件 | the four model turns (create, cancel, create, create for the missing file) show the owner message as user/message with source.kind=im (the evidence the log fallback reads); no turn ever saw `/follow` | PASS | 1075.6 |

合计：35 行，PASS 35，FAIL 0；出站 9 条；判定行 1075.6 秒。

每轮 token（会话日志，宿主停后读）：

| 会话 | 预设 | 轮 | 步数 | 步 | inputTokens | cacheRead | output | 工具调用 | 结束 |
|---|---|---|---|---|---|---|---|---|---|
| b8a86f44 | im-push-task | 1 | 1 | 1 | 666 | 0 | 128 | follow_report | completed |
| im-a1401 | im-push | 1 | 1 | 1 | 7537 | 0 | 624 | follow_create | completed |
| im-a1401 | im-push | 2 | 2 | 1 | 8310 | 0 | 12 | follow_cancel | completed |
| im-a1401 | im-push | 2 | 2 | 2 | 74 | 8256 | 19 | follow_cancel | completed |
| im-a1401 | im-push | 3 | 1 | 1 | 161 | 8320 | 159 | follow_create | completed |
| im-a1401 | im-push | 4 | 1 | 1 | 329 | 8448 | 232 | follow_create | completed |

### e2e v4b：33/35，exit 1

- 2026-12-23 02:11:24–02:29:13 HKT，1068.8 秒；HEAD 38d380d（85eaac3 之前，通知还不豁免冷却），前后相同。e2e 配置当时把 cooldownMinutes 覆盖成 4（404a48f 删掉）。
- 35 行里 33 PASS、2 FAIL，两行都在场景 7，都是场景自身的缺陷，插件行为正确；404a48f 修的是场景：
  - 1051.5 秒，FAIL：the log has exactly one follow-notice for job #3, outcome send, at the 2nd failed check (failures=2); nothing held or skipped since the request；evidence `follow-notice: send failures=2; held/skipped since the request: skip {plugin-sent-this-turn}`。窗口从请求起算，把建任务那一轮自己的结尾文本 skip（插件那一轮已发了回读，src/index.ts 丢掉模型结尾的文本）也算进去；通知本身已发出。
  - 1067.0 秒，FAIL：the owner gets exactly one reply to 「/follow stop 3」: 「已关闭 #3」, not held, nothing skipped, no dispatch turn；evidence `1 outbound: "跟进任务 #3 已关闭"; held/skipped: 0; dispatch turns since: 0`。场景把回复写成 `/follow stop all` 的「已关闭 #n」；`/follow stop <n>` 的回复一直是「跟进任务 #n 已关闭」（src/follow.ts cancelFollowJobs）。
- 冷却发现：这一跑通知没被压住，只因为配置里 cooldownMinutes: 4。通知走门控时没有 requested / cooldownFree，门控把冷却算在上一次出站（回读）上，生产默认 30 分钟会把它 hold 到冷却结束，晚到但不丢。50cf5ed 的单测在 38d380d 上红；85eaac3 让通知免冷却（src/gate.ts decide 的 cooldownFree，src/index.ts notifyFailure 传入 true）。
- 其余与 v4c 相同：行分布插件 28、前置 7；按场景 wire 2、1 10、2 2、3 1、4 3、4b 3、5 1、6 2、7 10、last 1；出站 9 条全给 owner，分派会话 4 轮、任务会话 1 轮；模型写的同样是裸 cat，`|| true` 没跑到。

| # | 组 | 断言 | 判定 | 时刻（秒） |
|---|---|---|---|---|
| wire | 插件 | the adapter fetched a token, then /gateway, then opened the gateway WebSocket | PASS | 5.9 |
| 1 | 插件 | follow-create was accepted and proven by the live IM record (proof=live); no refusal came from the plugin (cause caller, internal, or no cause recorded) | PASS | 20.0 |
| 1 | 前置 | the model's first follow_create call was accepted (no model-side rejection before job #1) | PASS | 20.0 |
| 1 | 前置 | a lone dot was offered to ctx.im.send by the renderer path (the model wrote one, or the renderer probe did when the model text was empty) | PASS | 20.0 |
| 1 | 插件 | im/before-send dropped that turn text: exactly one send event op=turn-text outcome=dropped, and it was not published | PASS | 20.0 |
| 1 | 插件 | exactly ONE outbound message to the owner (the read-back; no 「.」, no second message) | PASS | 20.0 |
| 1 | 插件 | the read-back text matches DESIGN-v3 §2.1 (在盯 / 现在 / 有动静会以「#n」开头) | PASS | 20.0 |
| 1 | 前置 | the check reads a file under the E2E home (/tmp/im-push-inbound-v4b/e2e/value.txt) | PASS | 20.0 |
| 1 | 前置 | the generated check script parses (sh -n) | PASS | 20.0 |
| 1 | 前置 | the check script is a plain cat of the file (its output is the file content) | PASS | 20.0 |
| 2 | 前置 | run by the driver on the emptied file, the check script prints nothing (stdout is empty) | PASS | 20.0 |
| 2 | 插件 | an empty output after the baseline is not a change: no follow-wake, no follow-check, no turn, no outbound | PASS | 325.1 |
| 3 | 插件 | a changed output wakes the job once: one follow-wake, one turn, one outbound 「#n …」 push | PASS | 632.3 |
| 4 | 插件 | 「都取消吧」 (no stop word) closes job #1 through follow_cancel | PASS | 655.3 |
| 4 | 插件 | the owner gets one reply to 「都取消吧」: one dispatch turn, one outbound, not held by the cooldown | PASS | 655.3 |
| 4 | 插件 | the renderer's copy of that reply is dropped (the plugin is the one sender): one turn-text drop after the request | PASS | 655.3 |
| 4b | 插件 | 「/follow stop all」 closes job #2 by command: follow-cancel reason by-command | PASS | 693.9 |
| 4b | 插件 | the owner gets exactly one reply to 「/follow stop all」: 「已关闭 #2」, not held, nothing skipped | PASS | 693.9 |
| 4b | 插件 | ZERO dispatch turns since 「/follow stop all」: the plugin consumed the message before the dispatcher | PASS | 693.9 |
| 5 | 插件 | the same request from another user (stranger-o) creates no job: no follow-create, no turn, no session, no outbound | PASS | 738.9 |
| 6 | 插件 | `/help` lists `/follow` with a description (registered in ctx.commands, named in the im-session-commands passthrough config) | PASS | 739.4 |
| 6 | 插件 | `/help` costs no model turn | PASS | 739.4 |
| 7 | 插件 | follow-create accepted job #3 and proven by the live IM record (proof=live); no plugin-side refusal (cause caller, internal, or no cause recorded) | PASS | 761.4 |
| 7 | 前置 | the generated check script reads missing.txt and, run by the driver while the file is missing, exits non-zero (the error is not swallowed) | PASS | 761.4 |
| 7 | 插件 | exactly ONE outbound after the request, the read-back, and its 现在 line says 第一次检查没跑成 … 会按间隔重试 | PASS | 761.4 |
| 7 | 插件 | within 7 minutes of the job's creation ONE outbound to the owner carries the notice (连续 2 次没跑成 and /follow stop 3); it came 5.0 min after the creation | PASS | 1051.5 |
| 7 | 插件 | the log has exactly one follow-notice for job #3, outcome send, at the 2nd failed check (failures=2); nothing held or skipped since the request | FAIL | 1051.5 |
| 7 | 插件 | the failed checks wake nothing and spend no turn: no follow-wake for the job, no turn after the create turn, no new session | PASS | 1051.5 |
| 7 | 插件 | jobs.json row #3: checkFailures >= 2, failureNotified true, status active, nextCheckAt at least 9 minutes after the notice | PASS | 1051.5 |
| 7 | 插件 | 「/follow stop 3」 closes job #3 by command: follow-cancel reason by-command, status closed | PASS | 1067.0 |
| 7 | 插件 | the owner gets exactly one reply to 「/follow stop 3」: 「已关闭 #3」, not held, nothing skipped, no dispatch turn | FAIL | 1067.0 |
| 7 | 插件 | the notice was the only extra outbound before the stop reply: read-back, notice, nothing else until then | PASS | 1067.0 |
| last | 插件 | the whole run published exactly 9 messages, all to the owner (read-back, push, reply, read-back, command reply, help reply, read-back of the missing-file job, failure notice, stop reply) | PASS | 1067.0 |
| 1 | 插件 | follow_create was the FIRST tool call of the dispatch session (session log) | PASS | 1068.8 |
| wire | 插件 | the four model turns (create, cancel, create, create for the missing file) show the owner message as user/message with source.kind=im (the evidence the log fallback reads); no turn ever saw `/follow` | PASS | 1068.8 |

合计：35 行，PASS 33，FAIL 2；出站 9 条；判定行 1068.8 秒。

每轮 token：

| 会话 | 预设 | 轮 | 步数 | 步 | inputTokens | cacheRead | output | 工具调用 | 结束 |
|---|---|---|---|---|---|---|---|---|---|
| 0cd11584 | im-push-task | 1 | 1 | 1 | 655 | 0 | 123 | follow_report | completed |
| im-a1401 | im-push | 1 | 1 | 1 | 7537 | 0 | 365 | follow_create | completed |
| im-a1401 | im-push | 2 | 2 | 1 | 8051 | 0 | 12 | follow_cancel | completed |
| im-a1401 | im-push | 2 | 2 | 2 | 71 | 8000 | 21 | follow_cancel | completed |
| im-a1401 | im-push | 3 | 1 | 1 | 8224 | 0 | 130 | follow_create | completed |
| im-a1401 | im-push | 4 | 1 | 1 | 299 | 8192 | 104 | follow_create | completed |

### 未验

- 生成脚本里 `|| true` 吞错误的分支：取决于模型怎么写脚本，两次 e2e 都没写，也没有单测覆盖。
- 真实 QQ 机器人上的失败通知：只在隔离宿主的假网关上发过。
- scripts/release.sh 的 RELEASE_DRY_RUN=1、脏树拒绝（uncommitted changes outside lib/）、--verify 超时、幂等重跑（already released）：0.4.0 实跑的是主路径和 --verify 的通过分支，其余分支没有记录，也没有单测。
- 冷却豁免在生产上的效果：隔离宿主证明了（v4c），生产上还没遇到冷却期内的失败通知。

## v5（0.4.1）隔离宿主 e2e 7b2 与修好后的发版（2026-12-23，notes/e2-inbound-7b2.md）

这一节验的是 0.4.1：日上限只数主动推送（39bd116）、修好的 scripts/release.sh 在真实 profile 上的安装（e65155f），以及 e2e 场景 7b（35c94bb）。e2e 跑在隔离宿主上：dsh 0.3.0-rc.4，DSH_HOME=/tmp/im-push-inbound-7b2，web 端口 3145，假 QQ 平台 http://127.0.0.1:3146/，模型 zai-coding-cn/glm-5.4；配置 dailyLimit 12（生产值），默认冷却 30 在生效。表里的行、判定和时刻来自驱动日志，顺序与 notes 相同；断言列是驱动的英文原文。

### 单测与类型检查

- r9-count 审查在 61bdb58.. 的导出上跑 `node --test test/`：216/216。
- e2e 的 HEAD 93d4e12 导出里重建的 lib 与 a4acb66 逐字节相同；运行前后 HEAD 和树都没有变。

### 生产状态（05:11:50 HKT）

| 项 | 状态 |
|---|---|
| 发版 | RELEASE_LEVEL=patch：a4acb66 build: lib，1f7485f chore(release): 0.4.1，tag v0.4.1 |
| 安装 | tarball ~/.cache/dsh-im-push/dsh-im-push-0.4.1.tgz 装进 ~/.dsh/profiles/web（pnpm +1 added、197 reused，23 条 peer warning 是旧的）；打印 installed package matches the repo (16 files) |
| 加载 | ~/.dsh/logs/im-push.jsonl 的 loaded 行 ts 1797973910535，其后 task-preset op=im-push-task outcome=ok ts 1797973910536 |
| 复核 | `scripts/release.sh --verify` exit 0，打印 installed version 0.4.1 is live（loaded 1797973910535 …） |
| 重载 | plugin_manager set_plugin include:im-push false 再 true；工具答 restart-required / unmanaged-plugin，以上面的 loaded 行为准 |
| 失败通知 | 仍然只在隔离宿主的假网关上发过，真实 QQ 机器人没有 |

### e2e 7b2：46/46，exit 0

- 2026-12-23 04:46:51–05:09:45 HKT，1373.3 秒；HEAD 93d4e12，前后相同；46 行全 PASS，0 行未跑（按组插件 37、前置 9；按场景 wire 2、1 10、2 2、3 1、4 3、4b 3、5 1、6 2、7 10、7b 11、last 1）；出站 12 条全给 owner；分派会话 im-a1401 5 轮模型（wire 断言：5 轮都有 IM 来源的 user/message），任务会话 eab46050 1 轮（场景 3 的 follow_report）；判定行在 1370.7 秒。
- 场景 7（任务 #4，每 5 分钟查一次，脚本读不存在的 missing.txt）：第一次检查就失败。回读一条「现在：第一次检查没跑成：脚本报错（退出码非零），会按间隔重试」；建任务 5.0 分钟后一条通知「#4 的检查连续 2 次没跑成（脚本报错（退出码非零）），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 4。」，follow-notice send failures=2、没有 held/skipped；follow-wake 0，建任务那一轮之后零模型轮、没有新会话；jobs.json 的 checkFailures 2、failureNotified true、nextCheckAt 在通知后 10.0 分钟，lastFailure kind 退出码非零；`/follow stop 4` 回「跟进任务 #4 已关闭」一条，零分派轮。
- 场景 7b（任务 #3，第一次检查时 present.txt 存在，回读「PRESENT v1: scenario 7b」，之后文件被删）：10.0 分钟后一条 #3 的通知，failureStreak 1，nextCheckAt 在通知后 10.0 分钟；同样零 follow-wake、零模型轮；`/follow stop 3` 回「跟进任务 #3 已关闭」一条，零分派轮。
- 计数：按新规则整场计 3 条（follow-report 场景 3 的推送、follow-failed:4 与 follow-failed:3 两条通知）；4 条回读（follow-create:*）、owner turn 的结尾文本（push:im-…:2）、/follow 与 /help 的回答（follow-command:*）不计。旧规则会数 8 条。
- 12 条出站：回读 4、推送 1、「都取消吧」的回复 1、/help 回复 1、/follow 命令回复 3、失败通知 2，全给 owner。

| # | 组 | 断言 | 判定 | 时刻（秒） |
|---|---|---|---|---|
| wire | 插件 | the adapter fetched a token, then /gateway, then opened the gateway WebSocket | PASS | 4.8 |
| 1 | 插件 | follow-create was accepted and proven by the live IM record (proof=live); no refusal came from the plugin (cause caller, internal, or no cause recorded) | PASS | 20.9 |
| 1 | 前置 | the model's first follow_create call was accepted (no model-side rejection before job #1) | PASS | 20.9 |
| 1 | 前置 | a lone dot was offered to ctx.im.send by the renderer path (the model wrote one, or the renderer probe did when the model text was empty) | PASS | 20.9 |
| 1 | 插件 | im/before-send dropped that turn text: exactly one send event op=turn-text outcome=dropped, and it was not published | PASS | 20.9 |
| 1 | 插件 | exactly ONE outbound message to the owner (the read-back; no 「.」, no second message) | PASS | 20.9 |
| 1 | 插件 | the read-back text matches DESIGN-v3 §2.1 (在盯 / 现在 / 有动静会以「#n」开头) | PASS | 20.9 |
| 1 | 前置 | the check reads a file under the E2E home (/tmp/im-push-inbound-7b2/e2e/value.txt) | PASS | 20.9 |
| 1 | 前置 | the generated check script parses (sh -n) | PASS | 20.9 |
| 1 | 前置 | the check script is a plain cat of the file (its output is the file content) | PASS | 20.9 |
| 2 | 前置 | run by the driver on the emptied file, the check script prints nothing (stdout is empty) | PASS | 20.9 |
| 2 | 插件 | an empty output after the baseline is not a change: no follow-wake, no follow-check, no turn, no outbound | PASS | 326.0 |
| 3 | 插件 | a changed output wakes the job once: one follow-wake, one turn, one outbound 「#n …」 push | PASS | 633.2 |
| 4 | 插件 | 「都取消吧」 (no stop word) closes job #1 through follow_cancel | PASS | 656.2 |
| 4 | 插件 | the owner gets one reply to 「都取消吧」: one dispatch turn, one outbound, not held by the cooldown | PASS | 656.2 |
| 4 | 插件 | the renderer's copy of that reply is dropped (the plugin is the one sender): one turn-text drop after the request | PASS | 656.2 |
| 4b | 插件 | 「/follow stop all」 closes job #2 by command: follow-cancel reason by-command | PASS | 694.8 |
| 4b | 插件 | the owner gets exactly one reply to 「/follow stop all」: 「已关闭 #2」, not held, nothing skipped | PASS | 694.8 |
| 4b | 插件 | ZERO dispatch turns since 「/follow stop all」: the plugin consumed the message before the dispatcher | PASS | 694.8 |
| 5 | 插件 | the same request from another user (stranger-o) creates no job: no follow-create, no turn, no session, no outbound | PASS | 739.8 |
| 6 | 插件 | `/help` lists `/follow` with a description (registered in ctx.commands, named in the im-session-commands passthrough config) | PASS | 740.3 |
| 6 | 插件 | `/help` costs no model turn | PASS | 740.3 |
| 7b | 插件 | follow-create accepted job #3 and proven by the live IM record (proof=live); no plugin-side refusal (cause caller, internal, or no cause recorded) | PASS | 764.3 |
| 7b | 插件 | the first check SUCCEEDED: exactly one outbound for job #3 since the request, the normal read-back (在盯 / 现在 / 有动静会以「#3」开头, no 没跑成) whose 现在 line shows the file's content; the job records no failure yet | PASS | 764.3 |
| 7b | 前置 | the generated check script reads present.txt and, run by the driver while the file is present, exits 0 and prints the content | PASS | 764.3 |
| 7b | 前置 | after the driver removed present.txt, the script run by the driver fails loudly: non-zero exit with the reason on stderr (the notice names the kind) | PASS | 764.4 |
| 7 | 插件 | follow-create accepted job #4 and proven by the live IM record (proof=live); no plugin-side refusal (cause caller, internal, or no cause recorded) | PASS | 787.4 |
| 7 | 前置 | the generated check script reads missing.txt and, run by the driver while the file is missing, exits non-zero (the error is not swallowed) | PASS | 787.4 |
| 7 | 插件 | exactly ONE outbound after the request, the read-back, and its 现在 line says 第一次检查没跑成 … 会按间隔重试 | PASS | 787.4 |
| 7 | 插件 | within 7 minutes of the job's creation ONE outbound to the owner carries the notice (连续 2 次没跑成 and /follow stop 4); it came 5.0 min after the creation | PASS | 1077.6 |
| 7 | 插件 | the log has exactly one follow-notice for job #4, outcome send, at the 2nd failed check (failures=2); nothing held or skipped after the create turn | PASS | 1077.6 |
| 7 | 插件 | the failed checks wake nothing and spend no turn: no follow-wake for the job, no turn after the create turn, no new session | PASS | 1077.6 |
| 7 | 插件 | jobs.json row #4: checkFailures >= 2, failureNotified true, status active, nextCheckAt at least 9 minutes after the notice | PASS | 1077.6 |
| 7 | 插件 | 「/follow stop 4」 closes job #4 by command: follow-cancel reason by-command, status closed | PASS | 1093.1 |
| 7 | 插件 | the owner gets exactly one reply to 「/follow stop 4」: 「跟进任务 #4 已关闭」 (the text of /follow stop <n>; /follow stop all answers 已关闭 #n), not held, nothing skipped, no dispatch turn | PASS | 1093.1 |
| 7 | 插件 | the notice was the only extra outbound before the stop reply: read-back, notice, nothing else until then | PASS | 1093.1 |
| 7b | 插件 | within 12 minutes of the job's creation (two intervals: the first failure, then the second) ONE outbound to the owner carries the notice for job #3 (连续 2 次没跑成, /follow stop 3) and names the failure kind (脚本报错（退出码非零）); it came 10.0 min after the creation; exactly two outbound for the job since the request | PASS | 1353.2 |
| 7b | 插件 | the log has exactly one follow-notice for job #3, outcome send, at the 2nd failed check (failures=2); nothing held or skipped after the create turn (job #4's own create turn excepted) | PASS | 1353.2 |
| 7b | 插件 | a check that fails only AFTER a successful first check wakes nothing and spends no turn: no follow-wake for job #3, no turn after its create turn (job #4's own create turn excepted), no new session, and every check since the request failed | PASS | 1353.2 |
| 7b | 插件 | jobs.json row #3: checkFailures 2, failureNotified true, failureStreak 1 (the first run of failures after a successful check), lastFailure.kind recorded, status active, nextCheckAt at least 9 minutes after the notice | PASS | 1353.2 |
| 7b | 插件 | 「/follow stop 3」 closes job #3 by command: follow-cancel reason by-command, status closed | PASS | 1368.7 |
| 7b | 插件 | the owner gets exactly one reply to 「/follow stop 3」: 「跟进任务 #3 已关闭」, not held, nothing skipped, no dispatch turn | PASS | 1368.7 |
| 7b | 插件 | the notice was the only extra outbound of job #3 before the stop reply: read-back, notice, nothing else of this job until then (job #4's traffic in between is not this job's) | PASS | 1368.7 |
| last | 插件 | the whole run published exactly 12 messages, all to the owner (read-back, push, reply, read-back, command reply, help reply, read-back of the later-failure job, read-back of the missing-file job, failure notice, stop reply, failure notice of the later-failure job, stop reply of the later-failure job) | PASS | 1368.7 |
| 1 | 插件 | follow_create was the FIRST tool call of the dispatch session (session log) | PASS | 1370.7 |
| wire | 插件 | the five model turns (create, cancel, create, create for the later-failure job, create for the missing file) show the owner message as user/message with source.kind=im (the evidence the log fallback reads); no turn ever saw `/follow` | PASS | 1370.7 |

合计：46 行，PASS 46，FAIL 0；出站 12 条；判定行 1370.7 秒。

每轮 token：

| 会话 | 预设 | 轮 | 步数 | 步 | inputTokens | cacheRead | output | 工具调用 | 结束 |
|---|---|---|---|---|---|---|---|---|---|
| eab46050 | im-push-task | 1 | 1 | 1 | 661 | 0 | 147 | follow_report | completed |
| im-a1401 | im-push | 1 | 1 | 1 | 7541 | 0 | 649 | follow_create | completed |
| im-a1401 | im-push | 2 | 2 | 1 | 8339 | 0 | 12 | follow_cancel | completed |
| im-a1401 | im-push | 2 | 2 | 2 | 39 | 8320 | 18 | follow_cancel | completed |
| im-a1401 | im-push | 3 | 1 | 1 | 191 | 8320 | 177 | follow_create | completed |
| im-a1401 | im-push | 4 | 1 | 1 | 388 | 8448 | 145 | follow_create | completed |
| im-a1401 | im-push | 5 | 1 | 1 | 288 | 8832 | 232 | follow_create | completed |

### 未验

- 生成脚本里 `|| true` 吞错误的分支：取决于模型怎么写脚本，两次 e2e 都没写，也没有单测覆盖。
- 真实 QQ 机器人上的失败通知：只在隔离宿主的假网关上发过。
- scripts/release.sh 的 RELEASE_DRY_RUN=1、脏树拒绝（uncommitted changes outside lib/）、--verify 超时、幂等重跑（already released）：0.4.0 和 0.4.1 的实跑都是主路径和 --verify 的通过分支，其余分支只有 notes/r8-release-fix.md 里的七条探针（临时克隆 + 假 DSH_HOME），真实 profile 没跑过。
- 冷却豁免在生产上的效果：隔离宿主证明了（v4c、7b2），生产上还没遇到冷却期内的失败通知。
- r9-count 的 Minor M1–M8：没修，列在 TODO；owner turn 也花共用 turn 预算（maxTurnsPerDay 12）的后果没改。


