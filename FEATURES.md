# FEATURES

| 功能 | 状态 | 实现 | 验证 |
|---|---|---|---|
| 只跟踪专用预设的顶层会话（header.agentPreset 匹配、origin 为空） | 可用 | src/turn.ts manages | test/turn.test.ts |
| 按 step 取 max 累加未命中缓存的 inputTokens，未完成轮也计费 | 可用 | src/turn.ts charge | test/turn.test.ts、test/index.test.ts |
| 七道门：disabled/静默/预算/熔断/静默期/冷却/去重/日上限 | 可用 | src/gate.ts decide | test/gate.test.ts |
| owner 自己那条消息开的 turn 不受冷却压制；renderer 对插件所管会话的 turn 文本（无 operationId）一律丢弃，连孤点一起，插件是唯一发送者；这条保证只覆盖用 io.send 的 renderer，走 io.stream 的 renderer 不经 im/before-send（目前没有已安装的 renderer） | 可用 | src/index.ts ownerAsked / im/before-send | test/index.test.ts |
| owner 自己那条消息开的 turn（requested）不受静默期、日上限、冷却压制；熔断、未绑定、没有聊天记录照常拦。预算耗尽通知和脚本失败通知走 cooldownFree 只免冷却 | 可用 | src/gate.ts decide（requested / cooldownFree） | test/gate.test.ts、test/index.test.ts |
| 首次 owner 入站前不推（unbound），绑定到具体收件人 key | 可用 | src/index.ts im/stored、state.boundTo | test/index.test.ts |
| 发送纯文本 + operationId 幂等，拒收两次熔断，失败 60s 一次重试且过 gate | 可用 | src/deliver.ts | test/deliver.test.ts |
| 超预算/熔断时暂停目标为该预设的 schedule 任务，解除后恢复 | 可用 | src/index.ts pauseAll/resumeAll | test/index.test.ts |
| held 跨天保留，静默期结束后合并一条 | 可用 | src/state.ts、src/index.ts releaseHeld | test/state.test.ts、test/index.test.ts |
| jsonl 事件日志 0600，状态文件 0600 原子写，损坏拒绝加载 | 可用 | src/index.ts、src/state.ts | test/index.test.ts、test/state.test.ts |
| 多宿主共用 DSH_HOME 时第二个实例拒绝运行 | 可用 | src/state.ts heldByOther | test/index.test.ts |
| 热重载落在 turn 中间时记 skip:untracked-turn | 可用 | src/index.ts | test/index.test.ts |
| 隔离宿主 e2e（stub 替换 im.send） | 可用 | spike/ | 手动，见 README |
| 生产 QQ 真实发送验证（2026-12-20 05:59–06:01，两条 confirmed） | 可用 | — | ~/.dsh/logs/im-push.jsonl |
| npm 安装形态：tsc 编译到 lib/，main/exports 指向 lib/index.js | 可用 | tsconfig.build.json、scripts.build/prepack | 生产 profile 以别名 dsh-im-push-lib 加载 |
| 跟进任务存储：jobs.json（version 2，短号从 1 递增不复用），0600 原子写，损坏拒绝加载；version 1 文件加载时迁移（丢弃 firstReport 与首报唤醒；failures > 0 的行补 checkFailures=1、failureStreak=1，升级后的第一次失败就是通知的那次） | 可用 | src/jobs.ts loadJobs/saveJobs/allocateJob/upgradeJob，src/index.ts 加载与保存 | test/jobs.test.ts、test/follow.test.ts |
| follow_create / follow_list / follow_report / follow_cancel 四个工具：建任务只落 Job 行和脚本，不建会话、不花一轮；任务会话在第一次要叫模型时才用配置 taskPreset（默认 im-push-task）new_once 新建，之后唤醒都发给它。follow_create 只接受 owner IM 分派会话 | 可用 | src/follow.ts follow_create/createSession，src/config.ts taskPreset | test/follow.test.ts、test/config.test.ts |
| follow_create 每会话每轮最多 3 个（建成才计数，超出答 per-turn-ceiling），turn/start 时重置；session/disposed 清掉 turn 起点与跟踪标记 | 可用 | src/follow.ts CreateCeiling，src/index.ts turnStartedAt | test/follow.test.ts、test/index.test.ts |
| 建任务校验：脚本必须已存在于 checks/ 内、everyMinutes 1–1440、until 必须在未来、owner 没发过消息不能建；脚本写不进去则整行和编号回滚 | 可用 | src/follow.ts parseCheck/parseEnd | test/follow.test.ts |
| 跟踪条件：预设匹配，或 sessionId 属于 Job 表 | 可用 | src/turn.ts manages | test/turn.test.ts、test/follow.test.ts |
| 到点检查：script 型先跑脚本比摘要，相同只推进 nextCheckAt；有变化建一条 at 当下 的调度唤醒 Job 会话（prompt 带「这是跟进任务 #n」、插件刚跑出的脚本输出最多 1,500 字，提醒只留反注入一句、规则列表和脚本输出，因为任务会话可能读不到脚本读的文件），count.done 加一；已耗尽的 Job 直接关闭不叫模型 | 可用 | src/follow.ts runDueChecks / startCheckTimer，src/index.ts 接入 | test/follow.test.ts |
| 计时器：每分钟 tick，加载时按最早 nextCheckAt 恢复；tick 开头 overBudget 或熔断开着时跳过检查，状态变化时记一条 follow-check skipped。脚本失败不叫模型，指数退避（间隔 ×2^k，上限 6 小时），成功一次清零；唤醒失败（抛错、缺字段、disposed）同样退避并保留旧基线；上一次唤醒未跑完不叠加；until 到期在无变化分支和 reported 状态下也关闭 | 可用 | src/follow.ts runDueChecks / startCheckTimer，src/jobs.ts backoffMs / expired，src/index.ts blocked | test/follow.test.ts（含检查中途被关闭的任务不写任何字段） |
| 脚本失败通知：连续 2 次脚本失败（checkFailures ≥ 2）起，每段连续失败发一条插件自己写的通知「#n 的检查连续 k 次没跑成（原因），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop n。」，走同一道门控和发送链，占当天额度的一条、不占任务自己的 2 条。不受冷却压制（cooldownFree，建任务的回读刚推过也不压它）；门控因 daily-limit 或 budget 跳过时转成 hold 进合并队列；其它跳过把 failureNotified 清回 false，下一次失败重试。队列里的通知发出前核对任务 active、checkFailures ≥ 2 且 failureStreak 未变，否则丢并记 skip notice-stale；合并队列满 25 条挤掉的通知同样清回 false 重发。首次检查失败写 failures=1、checkFailures=1、failureStreak=1、lastFailure。未知的 lastFailure.kind 显示「原因未知」，通知异常文本先 scrubReport 再进日志 | 可用 0.4.0（待发版） | src/follow.ts tickJob / failureNoticeText / failureText / describeJob，src/index.ts notifyFailure / evictHeld / releaseHeld，src/jobs.ts upgradeJob | test/follow.test.ts（第 2 次失败通知、通知异常脱敏、关闭中的检查不写），test/index.test.ts（过门控发送、冷却内直发、静默期 hold、跨零点、日上限与预算 hold、队列满重发、notice-stale、首次检查失败跨重载），test/jobs.test.ts（旧版本行补种子、未知原因） |
| 预算暂停每次超预算轮都重新扫描 schedule（同一时刻每种原因只扫一次，id 去重），不再每天一次 | 可用 | src/index.ts pauseAll | test/index.test.ts |
| Job 会话的轮次结束：只有 wakePending 里有编号的 active Job 轮次才算唤醒轮；非句号的回复前加「#n 」过 gate，send 或 hold 才改 reported；唤醒轮次的结果不受 60 分钟冷却压制（owner 点名要的），静默期、日限额、去重、熔断照常 并存 result，skip 保持 active 下次再查；句号不推；已耗尽则关闭。非唤醒轮（holder 轮、关闭后的迟到轮）丢弃并记 skip:follow-not-wake / follow-closed | 可用 | src/index.ts handle / dispatch | test/follow.test.ts |
| 任务结束（count 用满或 until 到期，含无变化分支）推一条「#n 已停止盯：<watch>」，走 deliver（gate、operationId、事件） | 可用 | src/index.ts closeNotify，src/follow.ts notify | test/follow.test.ts |
| 停任务与反馈不走词表：owner 的每条消息（`/follow` 命令除外，见下文「`/follow` 命令零模型快路」一行）都进分派会话，模型调 follow_cancel（n / all，feedback: done \| useless 记到任务行；未知编号答「没有 #n」，已关闭答「#n 已经关闭」，已汇报后答「#n 已经结束（已出过结果）」；n 和 all 都不给就拒绝；all: true 带 feedback 时已汇报的任务也记反馈）。调用者证明的活记录只认本 turn 的 owner 消息（到达时间不早于 turn/start），steer 或定时轮证明不了 | 可用 | src/follow.ts follow_cancel，src/index.ts ownerAsked | test/follow.test.ts、test/index.test.ts |
| inject [im, schedule, tools]：插件只在带 dsh-schedule 的宿主加载；cordis 要求访问 ctx.tools 必须先 inject | 可用 | src/index.ts inject，README 跟进任务 | 隔离宿主 2026-12-20（没 inject tools 时加载失败） |
| `/help` 列出 `/follow`：插件 apply 时用 ctx.get('commands').register 注册 follow（同 parseFollowCommand/commandText 路径，disposer 随插件卸载），profile 的 im-session-commands passthrough 加 follow | 可用 0.3.9 | src/index.ts commandRegistry | test/index.test.ts「/follow is registered as a dsh command…」，scripts/e2e-inbound.mjs 场景 6 |
| `/follow` 命令零模型快路：owner 私聊里 message.command.name 为 follow 的消息由插件挂在 im/message 瀑布头部（prepend）的监听器处理并返回 handled，不调 next，分派会话零轮；`/follow`、`/follow list`、`/follow stop [n|all]`、`/follow done n`、`/follow useless n`，不分大小写；写错的子命令回用法、同样不交给模型。只有 owner 私聊的消息才算（chat key 等于绑定 key、sender.id 等于 ownerOpenId、非 self），否则 next()。关闭与列表复用 follow_cancel / follow_list 的同一段代码（cancelFollowJobs / listFollowJobs），文案一致；follow-cancel 事件 reason `by-command[:done|useless]`。回复走同一条 deliver，requested + command（另记 paid：预算不拦，否则停任务的确认会被吞），静默期/冷却/日上限/重复判定不拦，熔断照常 hold | 可用 | src/command.ts parseFollowCommand，src/index.ts im/message（prepend）commandText，src/follow.ts cancelFollowJobs / listFollowJobs，src/gate.ts decide（command） | test/command.test.ts、test/index.test.ts，scripts/e2e-inbound.mjs 场景 4b |
| 静默回复：空、"."、"。" 都算「不值得说」，不推送不标记 | 可用 | src/gate.ts isQuietText | test/follow.test.ts，隔离宿主 holder 轮回「。」未推送 |
| 建任务后立刻重挂早到定时器，新 Job 按自己的 nextCheckAt 检查 | 可用 | src/follow.ts startCheckTimer poke，src/index.ts jobAdded | test/follow.test.ts，隔离宿主 follow-wake 落在 nextCheckAt+200ms |
| 隔离验证四步（建任务、脚本变化唤醒、推送「#1 」、做了 1 关闭） | 已验证 2026-12-20 | spike/follow.patch.yml + spike/follow-stub.ts | 插件日志 /tmp/im-push-follow/logs/im-push.jsonl 与 stub-sent.jsonl（目录已删，证据摘录见 EVENTS） |
| 检查脚本必须是 $DSH_HOME/im-push/checks/ 内的普通可执行文件（realpath，拒绝 ..、越界绝对路径、符号链接逃逸、无执行位） | 可用 | src/jobs.ts resolveCheckPath/assertInsideChecks，src/follow.ts parseCheck | test/jobs.test.ts，test/follow.test.ts |
| 先脚本后模型：脚本无 shell 运行、30 秒超时、只继承 PATH/HOME/LANG，sha-256 前 16 位做 baseline，相同不算变化，失败算变化 | 可用 | src/jobs.ts checkJob/runScript/scriptEnv | test/jobs.test.ts |
| 模型写检查：follow_create 一次交上 watch、goal、check（脚本源码或问题）、everyMinutes、notify.rules（≤5 条）、end | 可用 0.2.0 | src/follow.ts follow_create、src/jobs.ts upgradeJob | test/follow.test.ts、test/jobs.test.ts |
| 默认不推：follow_report 必须引用规则原文，推送是「#n <text>」不带规则后缀（命中的规则只记日志 op rule=k），每任务普通 2 条/天。text 超过 200 字时按句子边界（。！？；换行，退而求其次逗号）截到 200 字加「…」照常发送，follow-report 事件记 truncated:true；超过 600 字才拒绝（text-too-long） | 可用 | src/follow.ts follow_report、src/index.ts pushReport | test/follow.test.ts |
| 建任务回读：follow_create 落脚本后立刻跑一次检查，输出前 300 字（无输出用 emptyNote，失败说会按间隔重试）并进插件自己发的确认里；没有会话、没有首轮 | 可用 | src/follow.ts runFirstCheck/readbackText | test/follow.test.ts |
| 落脚本后、首次运行前先用解释器只做语法检查（bash/sh/zsh `-n`、node `--check` 经 stdin、python3 `ast.parse` 读字节），不执行，只 spawn 一次；落地文件名按解释器家族选扩展名（bash/sh/zsh `.run`，node 抹掉注释和字符串后有 static import / import.meta / export、或没有 require 却有 await 为 `.mjs`、否则 `.cjs`，python `.py`；行里存的 path 就是运行时 exec 的文件，shell 旧行的 `job-<n>.run` 照跑，node/python 旧行需重建）；不通过就撤掉脚本和任务行并立即落盘、不跑首次检查，拒绝文本带解释器 stderr 前 300 字（脱敏）；解释器按 realpath basename 的家族查表（python*/node*/bash/sh/zsh），不在表内直接拒绝并列出支持的几个；超时判定不看 stderr | 可用 0.3.4 |
| follow_report 成功后调 exec.concludeTurn() 替模型结束本轮，模型不必再回「。」；提醒正文删掉与工具描述重复的句子 | 可用 | src/follow.ts follow_report/wakePrompt | test/follow.test.ts |
| 生成脚本的沙箱：解释器白名单、realpath+sha256、杀进程组、git 传输与 ssh 钉死、输出脱敏 | 可用 | src/script.ts、src/scrub.ts | test/script.test.ts、test/scrub.test.ts |
| 隔离验证六步（建任务、首报、两次无变化、变化唤醒并推送、别盯了）。「别盯了」一步已被 2f44d86 取代：词表删除，停任务由模型调 follow_cancel，当时验证的是旧路径 | 已验证 2026-12-20 | spike/x2-e2e-stub.ts | 笔记 research/personal-agent/notes/x2-e2e.md |
| task-preset 撤回 10 个提示段；dsh-cua / dsh-file-reference-local 在 agent/created 上注册到 agent scope 的两段，由 task-preset 晚一拍在 agent.ctx 上再注册空段盖掉（依赖加载顺序，README 写明） | 可用 | src/task-preset.ts apply（agent/created + setImmediate） | test/task-preset.test.ts，scripts/e2e-v3.mjs |
| taskPreset 存在性：加载时问 agentPresets.resolve，unknown 记 task-preset-missing 并改用 preset；create 报 agent-preset/not-found 时同样回退一次；会话从没跑过一轮而唤醒送不到时清掉 sessionId/scheduleId | 可用 | src/index.ts presetMissing，src/follow.ts createSession / tickJob | test/index.test.ts、test/follow.test.ts |
| pendingWake 置位后先保存再建调度；pendingWake.sessionId 预留的会话也认作该 Job 的会话 | 可用 | src/follow.ts tickJob，src/jobs.ts jobForSession | test/follow.test.ts、test/jobs.test.ts |
| 预算耗尽（超预算或日轮次上限）且还有 active 任务时推一条「今天额度用完了，#2 #3 零点接着盯」，每种原因每天一条，走 cooldownFree 路径（只免冷却，静默期则 hold） | 可用 | src/index.ts exhaustedNotice，timer blockedNotice | test/index.test.ts |
| follow_report 未送达也结束本轮；not-job-session 不置 reportCalled；首轮失败原因中文（ENOENT→找不到脚本或解释器；未知的 kind 显示「原因未知」） | 可用 | src/follow.ts report / failureText | test/follow.test.ts |
| 回读文案：末句「有动静会以「#n」开头发你。不想盯了发 /follow stop n。」（不承诺任何快捷词），写明间隔（每 N 分钟 / 小时），300 字截断时末尾加「…」 | 可用 | src/follow.ts readbackText / head / everyText | test/follow.test.ts、test/index.test.ts |
| 唤醒轮次结算：任务预设只看得到 follow_report，所以既没被拒、又有文本的轮次 = 模型选择沉默，消费唤醒（pendingWake 删除、基线不动、failures 不加），记 follow-wake outcome silent 带 text 前 60 字；只有 follow_report 被拒（tool-rejected:<code>）和空轮（无文本无调用，no-output）算失败并退避。follow_report 发送失败时 deliver 同一 op 只重试一次（:r1，隔 60s），送达最多一次 | 可用 | src/index.ts wakeTurn，src/deliver.ts deliver | test/index.test.ts（非句号文本的沉默轮消费唤醒且不重复唤醒、空轮仍失败退避、follow_report on a failed send retries once…），test/deliver.test.ts |
