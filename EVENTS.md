# EVENTS

## 2026-12-20
- 审查批 1（i01–i04）发现：ctx.im.send 的 content 传 {type:'message'} 不是 satori 元素会抛 invalid element child；Fragment 允许 string，改为直接传字符串。
- ctx.effect 回调无参、返回 disposer；没有 fx.onDispose。
- ImSendResult.error 只有英文句（adapter-qq errors.ts），平台数字码永不出现；deliver 的匹配改为英文句。
- ImMessage.chat 是 ImChat 对象，不是字符串：按 key 比较导致永远 unbound。
- 'agent/disposed' 不是 session 事件，宿主发的是 'session/disposed'。
- dsh-schedule 源码在 /opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-schedule/src，profile 的 node_modules 里没有。
- 隔离宿主已有真实 ImService，ctx.provide('im') 会报 service "im" has been registered；e2e 改为在实例上覆盖 chat/send。
- node --test 下未 unref 的 rollover 定时器让进程挂住。
