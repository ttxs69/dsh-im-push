- [x] 生产 profile 验证一次真实发送（2026-12-20 05:59–06:01）。结果：静默期 hold → 去掉静默期后 digest 与第二轮文本各发一条，宿主回执 confirmed。绑定是预置 state.boundTo 做的，不是 owner 入站。
# TODO

- [x] （旧条目，见上）生产 profile 验证一次真实发送（web profile 加预设 + 插件 + 一个 after 1 分钟的 schedule）。前置结论：隔离宿主无 bot，只能验到 stub；发送路径只能在生产验。做完删任务。
- [x] 读 /tmp/im-push-home 删除后的残留（无）。做完打勾。
- [x] 生产 patch 里的包名已改回 dsh-im-push（2026-12-20 10:07）。remove 别名、重新 add tarball、改 patch，宿主热重载成功，没有重启；此前的入口缓存问题是旧的同名 link 包留下的。
- [x] 2026-12-20 10:10 owner 私聊一条，boundTo 从空变为收件人 key；10:15 一轮推送 confirmed。
- [ ] send 事件行不带 quote 字段，日志里看不出是否走了被动回复窗口；给 send 事件加 quoted:true/false。
- [ ] 「做了 n」/「没用 n」在 im/message waterfall 里返回 handled，不进分派会话跑一轮（做法见 EVENTS 未核实项 (c)，ImOutcome {kind:'handled', by:'im-push'}，不调 next）。前置结论：im/stored 的返回值没人看。
- [ ] Job 推送 quote 的应是 Job.origin.messageKey，现在 quote 的是 state.inbound（最近一条 owner 消息）。
- [ ] digest 与同一 handle 里的 turn 文本并行发送，冷却对在途发送不生效（j04 Minor），需要串行化。
