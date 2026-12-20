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
