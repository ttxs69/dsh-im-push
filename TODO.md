- [x] 生产 profile 验证一次真实发送（2026-12-20 05:59–06:01）。结果：静默期 hold → 去掉静默期后 digest 与第二轮文本各发一条，宿主回执 confirmed。绑定是预置 state.boundTo 做的，不是 owner 入站。
# TODO

- [x] （旧条目，见上）生产 profile 验证一次真实发送（web profile 加预设 + 插件 + 一个 after 1 分钟的 schedule）。前置结论：隔离宿主无 bot，只能验到 stub；发送路径只能在生产验。做完删任务。
- [x] 读 /tmp/im-push-home 删除后的残留（无）。做完打勾。
- [x] 生产 patch 里的包名已改回 dsh-im-push（2026-12-20 10:07）。remove 别名、重新 add tarball、改 patch，宿主热重载成功，没有重启；此前的入口缓存问题是旧的同名 link 包留下的。
- [ ] 让 owner 在 QQ 里给机器人发一条消息，确认 im/stored 路径真实触发（这次只验证了预置 boundTo）。
- [ ] digest 与同一 handle 里的 turn 文本并行发送，冷却对在途发送不生效（j04 Minor），需要串行化。
