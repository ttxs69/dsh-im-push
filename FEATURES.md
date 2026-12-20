# FEATURES

| 功能 | 状态 | 实现 | 验证 |
|---|---|---|---|
| 只跟踪专用预设的顶层会话（header.agentPreset 匹配、origin 为空） | 可用 | src/turn.ts manages | test/turn.test.ts |
| 按 step 取 max 累加未命中缓存的 inputTokens，未完成轮也计费 | 可用 | src/turn.ts charge | test/turn.test.ts、test/index.test.ts |
| 七道门：disabled/静默/预算/熔断/静默期/冷却/去重/日上限 | 可用 | src/gate.ts decide | test/gate.test.ts |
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
| 跟进任务存储：jobs.json（version 1，短号从 1 递增不复用），0600 原子写，损坏拒绝加载 | 可用 | src/jobs.ts loadJobs/saveJobs/allocateJob，src/index.ts 加载与保存 | test/jobs.test.ts、test/follow.test.ts |
| follow_create / follow_list / follow_cancel 三个工具：建任务先写 Job 行，再用 new_once 目标（预设取配置）向 schedule.create 要一个会话。follow_create 只接受 owner IM 分派会话：读调用会话最近一条 user/message，来源必须是 im、头部聊天 key 必须是 owner 私聊、正文必须等于 owner 最近一条消息；其它一律拒绝并说明。active 上限 20；everyMinutes 下限 script 5 / model 30；脚本必须是 checks 目录内的普通可执行文件，args 最多 16 个、每个 200 字符。loadJobs 逐行校验这些字段，非法行丢弃并记 follow-drop 事件。follow_create 描述写明盯一件事用它不用 schedule_create、给出 checks 绝对路径、model 型每次花模型、everyMinutes 建议值；follow_list 输出中文、本地时区（配置 timeZone）、下次检查、连续失败次数、计时器是否在跑 | 可用 | src/follow.ts caller / parseCheck / imChatHeader，src/jobs.ts validateJob / loadJobs，src/index.ts caller | test/follow.test.ts，test/jobs.test.ts |
| 建任务校验：脚本必须已存在于 checks/ 内、everyMinutes 1–1440、until 必须在未来、owner 没发过消息不能建；schedule.create 失败则整行回滚 | 可用 | src/follow.ts parseCheck/parseEnd | test/follow.test.ts |
| 跟踪条件：预设匹配，或 sessionId 属于 Job 表 | 可用 | src/turn.ts manages | test/turn.test.ts、test/follow.test.ts |
| 到点检查：script 型先跑脚本比摘要，相同只推进 nextCheckAt；有变化建一条 at 当下 的调度唤醒 Job 会话（prompt 带「这是跟进任务 #n」、插件刚跑出的脚本输出最多 1,500 字，并要求模型不要自己重跑，因为任务会话可能读不到脚本读的文件），count.done 加一；已耗尽的 Job 直接关闭不叫模型 | 可用 | src/follow.ts runDueChecks / startCheckTimer，src/index.ts 接入 | test/follow.test.ts |
| 计时器：每分钟 tick，加载时按最早 nextCheckAt 恢复；tick 开头 overBudget 或熔断开着时跳过检查，状态变化时记一条 follow-check skipped。脚本连续失败：第一次唤醒一次模型，之后指数退避（间隔 ×2^k，上限 6 小时）不唤醒，成功一次清零；唤醒失败（抛错、缺字段、disposed）同样退避并保留旧基线；上一次唤醒未跑完不叠加；until 到期在无变化分支和 reported 状态下也关闭 | 可用 | src/follow.ts runDueChecks / startCheckTimer，src/jobs.ts backoffMs / expired，src/index.ts blocked | test/follow.test.ts |
| 预算暂停每次超预算轮都重新扫描 schedule（同一时刻每种原因只扫一次，id 去重），不再每天一次 | 可用 | src/index.ts pauseAll | test/index.test.ts |
| Job 会话的轮次结束：只有 wakePending 里有编号的 active Job 轮次才算唤醒轮；非句号的回复前加「#n 」过 gate，send 或 hold 才改 reported；唤醒轮次的结果不受 60 分钟冷却压制（owner 点名要的），静默期、日限额、去重、熔断照常 并存 result，skip 保持 active 下次再查；句号不推；已耗尽则关闭。非唤醒轮（holder 轮、关闭后的迟到轮）丢弃并记 skip:follow-not-wake / follow-closed | 可用 | src/index.ts handle / dispatch | test/follow.test.ts |
| 任务结束（count 用满或 until 到期，含无变化分支）推一条「#n 已停止盯：<watch>」，走 deliver（gate、operationId、事件） | 可用 | src/index.ts closeNotify，src/follow.ts notify | test/follow.test.ts |
| 反馈：owner 回「做了 n」/「没用 n」匹配 active 或 reported 的 Job，写 feedback 改 closed 并清掉在途唤醒，确认走 deliver（过门控、operationId feedback:n:<ts>、quote 原消息、记 follow-feedback-ack）；编号不存在回「没有 #n」，已关闭回「#n 已经关闭了」，都带 quote；无 key 不发 | 可用 | src/index.ts im/stored | test/follow.test.ts；该消息在 im/message 瀑布里结算（回执送达才 handled，最多等 5 秒），分派会话不为它跑一轮 | 已验证 2026-12-20（单测）；真实 QQ 待验证 | src/index.ts 的 im/message 监听 | test/index.test.ts「made n」用例 |
| inject [im, schedule, tools]：插件只在带 dsh-schedule 的宿主加载；cordis 要求访问 ctx.tools 必须先 inject | 可用 | src/index.ts inject，README 跟进任务 | 隔离宿主 2026-12-20（没 inject tools 时加载失败） |
| 静默回复：空、"."、"。" 都算「不值得说」，不推送不标记 | 可用 | src/gate.ts isQuietText | test/follow.test.ts，隔离宿主 holder 轮回「。」未推送 |
| 建任务后立刻重挂早到定时器，新 Job 按自己的 nextCheckAt 检查 | 可用 | src/follow.ts startCheckTimer poke，src/index.ts jobAdded | test/follow.test.ts，隔离宿主 follow-wake 落在 nextCheckAt+200ms |
| 隔离验证四步（建任务、脚本变化唤醒、推送「#1 」、做了 1 关闭） | 已验证 2026-12-20 | spike/follow.patch.yml + spike/follow-stub.ts | 插件日志 /tmp/im-push-follow/logs/im-push.jsonl 与 stub-sent.jsonl（目录已删，证据摘录见 EVENTS） |
| 检查脚本必须是 $DSH_HOME/im-push/checks/ 内的普通可执行文件（realpath，拒绝 ..、越界绝对路径、符号链接逃逸、无执行位） | 可用 | src/jobs.ts resolveCheckPath/assertInsideChecks，src/follow.ts parseCheck | test/jobs.test.ts，test/follow.test.ts |
| 先脚本后模型：脚本无 shell 运行、30 秒超时、只继承 PATH/HOME/LANG，sha-256 前 16 位做 baseline，相同不算变化，失败算变化 | 可用 | src/jobs.ts checkJob/runScript/scriptEnv | test/jobs.test.ts |
| 模型写检查：follow_create 一次交上 watch、goal、check（脚本源码或问题）、everyMinutes、notify.rules（≤5 条）、end | 可用 0.2.0 | src/follow.ts follow_create、src/jobs.ts upgradeJob | test/follow.test.ts、test/jobs.test.ts |
| 默认不推：follow_report 必须引用规则原文，推送带「#n … → 命中：<规则>」，每任务普通 2 条/天。text 超过 200 字时按句子边界（。！？；换行，退而求其次逗号）截到 200 字加「…」照常发送，follow-report 事件记 truncated:true；超过 600 字才拒绝（text-too-long） | 可用 | src/follow.ts follow_report、src/index.ts pushReport | test/follow.test.ts |
| 建任务即首报：立刻跑一次检查，一秒后唤醒任务会话出首报，冷却豁免 | 可用 | src/follow.ts runFirstCheck、firstReportPrompt | test/follow.test.ts，隔离 e2e（EVENTS 17:47） |
| 生成脚本的沙箱：解释器白名单、realpath+sha256、杀进程组、git 传输与 ssh 钉死、输出脱敏 | 可用 | src/script.ts、src/scrub.ts | test/script.test.ts、test/scrub.test.ts |
| 隔离验证六步（建任务、首报、两次无变化、变化唤醒并推送、别盯了） | 已验证 2026-12-20 | spike/x2-e2e-stub.ts | 笔记 research/personal-agent/notes/x2-e2e.md |
