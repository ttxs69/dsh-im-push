# EVENTS

## 2026-12-20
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
