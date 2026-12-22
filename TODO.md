- [x] 生产 profile 验证一次真实发送（2026-12-20 05:59–06:01）。结果：静默期 hold → 去掉静默期后 digest 与第二轮文本各发一条，宿主回执 confirmed。绑定是预置 state.boundTo 做的，不是 owner 入站。
# TODO

- [x] （旧条目，见上）生产 profile 验证一次真实发送（web profile 加预设 + 插件 + 一个 after 1 分钟的 schedule）。前置结论：隔离宿主无 bot，只能验到 stub；发送路径只能在生产验。做完删任务。
- [x] 读 /tmp/im-push-home 删除后的残留（无）。做完打勾。
- [x] 生产 patch 里的包名已改回 dsh-im-push（2026-12-20 10:07）。remove 别名、重新 add tarball、改 patch，宿主热重载成功，没有重启；此前的入口缓存问题是旧的同名 link 包留下的。
- [x] 2026-12-20 10:10 owner 私聊一条，boundTo 从空变为收件人 key；10:15 一轮推送 confirmed。
- [ ] send 事件行不带 quote 字段，日志里看不出是否走了被动回复窗口；给 send 事件加 quoted:true/false。
- [x] 检查脚本持续失败时推一条给 owner（0.4.0，已发版 4b535a8；DESIGN-v4，379fa99 实现、r6 审查修复、85eaac3 冷却豁免；e2e 场景 7 在 notes/e2-inbound-v4c.md 验过）。结果：脚本失败不再唤醒模型；连续 2 次失败起每段连续失败发一条，走同一道门控，占当天额度的一条、不占任务自己的 2 条；静默期或额度用完进合并队列，不受冷却压制，被跳过或被挤掉的通知下一次失败重发。原前置结论「先定阈值和每日上限」的答案：阈值 2 次，上限沿用全局 dailyLimit，通知与普通推送共用。
- [x] （0.1.5）「做了 n」/「没用 n」在 im/message waterfall 里返回 handled，不进分派会话跑一轮（做法见 EVENTS 未核实项 (c)，ImOutcome {kind:'handled', by:'im-push'}，不调 next）。前置结论：im/stored 的返回值没人看。
- [ ] Job 推送 quote 的应是 Job.origin.messageKey，现在 quote 的是 state.inbound（最近一条 owner 消息）。
- [ ] digest 与同一 handle 里的 turn 文本并行发送，冷却对在途发送不生效（j04 Minor），需要串行化。
- [ ] checks 白名单进 config（k1 M?）：现在靠目录权限 + README 的信任边界说明；等真有不该写 checks 的会话和 owner 共用这个 DSH_HOME 时再做。不做理由：白名单只是把「谁能写目录」换成「谁会改 config」，没有新增隔离。
- [x] （0.2.0）孙进程清理：超时改为杀整个进程组。脚本被超时杀掉时它 fork 出的子进程不跟着死。不做理由：脚本来自 owner 自己信任的会话，恶意脚本有更直接的路（读 jobs.json）；等有脚本真的留下孤儿进程再加进程组 kill。
- [ ] follow_* 工具对 im-push 预设会话隐藏：预设里不挂 tools 就没有工具，所以目前靠配置；等宿主支持按预设过滤工具再做。前置：registerFollowTools 的 caller 检查已经让非 owner 会话建不了任务，隐藏只是少暴露一层。
- [ ] im/message 瀑布拦截「做了 n」：im/stored 已覆盖 owner 私聊，瀑布里拿不到可靠 chat key（见 EVENTS 未核实项 (c)）；做了只会省分派会话一轮，先不做。
- [x] 冷却不该压住任务结果：14:05 推过 #1 后进入 60 分钟冷却，之后任务会话的任何结果都被 hold 到 15:05（或 owner 再发消息）。前置结论：冷却防的是刷屏，任务结果是用户点名要的；改法是 follow 轮次的 send 豁免 cooldown，仍受静默期、日限额、熔断约束，并补单测。
- [ ] v2 生产验证：QQ 发一句自然语言建任务，核对回读、首报、命中规则的推送、「别盯了 n」（这一步已作废，2f44d86：说任意话、由模型调 follow_cancel）。前置结论：隔离宿主只能 stub，出站只在生产验。
- [ ] follow_create 的回读直发不过 gate：静默期与熔断时的行为未定义，等 x4-final 结论。
- [ ] 启动 tick 与 armEarly 重叠时可能记两条 follow-close（通知只发一次）。
