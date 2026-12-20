# EVENTS

## 2026-12-20
+- 跟踪与推送、反馈两步合在一个提交：都改 index.ts 的 handle 和 im/stored，拆开需要部分暂存，收益不大。
- 「做了 n」目前只记录不改：im/stored 在 im/message 瀑布之前发出，插件在这里回复确认后，消息仍会进分派会话跑一轮。要拦住需要 ctx.on('im/message') 返回 {kind:'handled'}，留给下一步。
- 跟进任务：Job 多了一个架构稿里没有的字段 everyMinutes，因为推进 nextCheckAt 需要间隔。checkJob 的原因多一个 changed（基线已存在且摘要不同）；之前只有 baseline，日志分不清首次和变化。
- 跟进检查用插件自己的计时器（每分钟 tick + 按最早 nextCheckAt 的一次性定时），不走 schedule：每次检查都要先跑脚本再决定是否叫模型，schedule 只负责唤醒会话。唤醒失败时保留旧基线，下一次检查会再看到变化并重试。
- 预算暂停扫描把 active Job 的会话 id 一起算进去：唤醒调度指向这些会话，不暂停会在预算耗尽后继续跑。
- 生产安装踩坑：node_modules 下的 .ts 不能被 Node 类型剥离（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），改用 tsc 编译到 lib/。
- 宿主按包名缓存入口解析：同一包名从 src/index.ts 换成 lib/index.js 后，remove+add 仍去找旧路径（ENOENT），set_plugin 返回 application failed。没有重启宿主（本会话就跑在里面），改用 pnpm 别名 dsh-im-push-lib 安装才生效。
- schedule_create 工具的 new 目标固定用当前会话的预设，不能指定 agentPreset；验证用一个临时 seed 插件调 ctx.schedule.create 指定 im-push 预设。DTSTART 我自己漏了 T，误查了十分钟。
- schedule 工具 rrule 一行写错时报的错是 DTSTART 的 TZID 文案，与真实原因无关。
- 审查批 1（i01–i04）发现：ctx.im.send 的 content 传 {type:'message'} 不是 satori 元素会抛 invalid element child；Fragment 允许 string，改为直接传字符串。
- ctx.effect 回调无参、返回 disposer；没有 fx.onDispose。
- ImSendResult.error 只有英文句（adapter-qq errors.ts），平台数字码永不出现；deliver 的匹配改为英文句。
- ImMessage.chat 是 ImChat 对象，不是字符串：按 key 比较导致永远 unbound。
- 'agent/disposed' 不是 session 事件，宿主发的是 'session/disposed'。
- dsh-schedule 源码在 /opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-schedule/src，profile 的 node_modules 里没有。
- 隔离宿主已有真实 ImService，ctx.provide('im') 会报 service "im" has been registered；e2e 改为在实例上覆盖 chat/send。
- node --test 下未 unref 的 rollover 定时器让进程挂住。