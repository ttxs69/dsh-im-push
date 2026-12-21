# EVENTS

## 2026-12-21
- 删掉 owner 文本的词表（parseFeedback：做了 n / 没用 n / 停 / 停 n / 别盯了 / 不盯了 / 不要盯了 / 取消…）、im/message 瀑布头部的拦截、feedbackAck / ACK_WAIT_MS、follow-feedback(-ack) 事件。为什么：生产上 owner 写「取消吧」和「都取消」，两条都不匹配，都进了分派会话，模型用 follow_cancel 正确关掉了任务。词表换来的只是一个缓存命中的模型步（约 550–750 token），代价是一条代码路径、一个拦截、一组测试和一个假承诺（「回「停」结束」）。现在每条 owner 消息都进分派会话，模型是唯一的意图读者；follow_cancel 加 `feedback: done | useless` 和 `all: true`，任务行照旧记反馈；回读末句改为「不想盯了直接说」。第一次跑改后的 e2e 发现 owner 收到两条一样的回复：e2e 把分派会话放在插件自己的预设上并注册了 renderer，于是 renderer 发一份、插件 handle() 经门控又发一份；生产里分派会话不在该预设上（日志里分派会话从没有 turn 事件），所以生产没见过。修法是让插件管的会话只有一个发送者：im/before-send 对无 operationId、会话归插件管的 turn 文本一律丢弃（原来只丢孤点）。顺带的行为变更：分派会话里由 owner 自己那条消息开的 turn 不再受冷却门控（之前只给 follow_report 推送和预算耗尽通知 requested:true，于是关任务后的回复会被扣 30 分钟）；其它没被 owner 要的 turn 照旧。单测 172 → 167（删 7 条词表测试，加 2 条）；e2e 场景 4 改为 owner 说「都取消吧」。
- 审查 fb56af0（notes/rev-node-ext.md、rev-e2e-honest2.md m1）后修：(1) M1 扩展名判定不看词法上下文，CommonJS 脚本在注释或字符串里写了 `import ` 就落 `.mjs`，`node --check` 照样放行，首次运行 `require is not defined`，且 follow_create 没有拒绝文本可改。现在 `isEsm()` 先把注释和字符串/模板字面量抹成空白再判：行首 static `import`（非 `import(`）、`import.meta`、行首 `export` 任一 → `.mjs`；否则源码里有 `await` 且没有 `require(` / `module` / `exports`（顶层 await 只有 ESM 才合法）→ `.mjs`；其余 `.cjs`。规则写进了 follow_create 的 description，模型自己能选对风格。(2) N4 syntaxCheck 连续 spawn 两次同一解释器，第一个没人等也没人杀；删掉，只 spawn 一次。(3) N2 removeScript 遇到 `job-N.<ext>` 是目录时不再抛 EISDIR，任何 unlink 失败都不抛：rollback、closeJob、closeByFeedback 三条关闭路径不会因删脚本失败而中断（index.ts 原有的 catch 保留，不再触发）。(4) m1 `proof: live|log` 原来靠 index.ts 里一份共享可变 `callerProof` 包住 emit，follow_report / follow_cancel 也调 caller 会覆盖它；现在 `proof` 是 `CallerVerdict` ok 分支的可选字段，由 index.ts 的 caller 返回，follow.ts 在 follow-create ok 事件上原样发出，事件字段名和取值不变。(5) N1 更正上条「旧行写着 job-N.run 就照跑 .run」：只对 shell 旧行成立；node/python 旧行（path `job-N.run`）运行时照样报 ERR_UNKNOWN_FILE_EXTENSION，需要重建任务，不做迁移（生产上没有这种行）。测试补了反例（注释、字符串、模板字面量里的 import；顶层 await）、`job-N.mjs` 落地后被改 → checkJob 拒跑、坏参数后 checks 目录为空、目录名占位不抛、proof 事件。172/172。
- e2e 诚实性（审查 notes/r1-e2e-honesty.md）：14/14 全绿时，三处 0.3.1 修复里有两处其实没被证明。「孤点丢弃」从未触发：已装插件没有一个注册 IM output renderer，分派会话的 turn 文本根本不会被发布，断言条件里也没有 `dropped`。「活记录证明」回退后照样全绿：follow-create 事件不记走的哪条路。改法：(1) 驱动再生成一个小插件，经公开的 `ctx.im.outputs.register` 注册文本 renderer，准入规则的 dispatch 指向它；场景 ① 现在要求 renderer 确实被递到「.」、插件日志恰好一条 `send op=turn-text outcome=dropped`、出站恰好一条。(2) follow-create ok 事件带 `proof: live|log`，e2e 断言 `live`。(3) 假网关启动之后的全部流程进同一个 try/finally，SIGINT/SIGTERM 也清理，表先打印再写报告，finally 里每步各自 try。(4) 表分 `plugin` / `precondition` 两组：plugin 行失败才是 FAIL（退出 1），只有 precondition 行失败或没跑到记 INCONCLUSIVE（退出 2），它不说明插件坏了。实测（glm-5.4，端口 3143）：15/15 PASS，exit 0。变异检查：在 /tmp 的副本里把 im/before-send 的丢弃条件改成永假（仓库不动），同一条 e2e 有 3 行 plugin FAIL（turn-text 事件 0 条、「。」被发布、出站 2 条），exit 1。两次运行结束后都没有监听端口，DSH_HOME 已删。
- e2e 入站测试（f09b2b0）发现：模型写的脚本多了一个引号，第一次运行退出 0 于是建了任务，第二次运行退出 2，任务以 script-failed 唤醒并退避 10 分钟，owner 还以为有人在盯。根因是首次运行只看退出码，一个语法坏掉的脚本也可能碰巧跑成。改法：写完脚本、首次运行之前用它的解释器只做语法检查（无 shell、白名单 env、10 秒），失败就删脚本、撤任务行、不记首次检查，拒绝文本带解释器 stderr 前 300 字；解释器不在表内直接拒绝，不静默跳过。事件 follow-create outcome=script-syntax reason=<kind> <解释器 basename>。
  - 审查 r2（下午）查出三处门禁本身的问题，均先补复现测试再修：① 解释器表按 realpath 的 basename 精确查，`/opt/homebrew/bin/python3` 解析成 `python3.15`，正确脚本被当成「不受支持」拒绝；现在按家族归一（`python[\d.]*`→python3、`node\d*`→node，bash/sh/zsh 仍精确，`syntaxInterpreter`），symlink 同样受益。② `node --check` 对 `.run` 扩展名直接报 `ERR_UNKNOWN_FILE_EXTENSION`，node 脚本从门禁上线起一个都过不了；现在 node 走 `{stdin}`，把脚本字节经 `/dev/stdin` 喂给 `--check`，由 node 自己判 CJS/ESM。③ `rollback()` 不落盘：allocateJob 到检查结束之间最长 10 秒，别的任务此时 `save()` 会把半成品行写进 jobs.json，重启后跑成 script-failed；现在 `rollback()` 末尾 `deps.save()`（选它而不是「检查通过前不入 jobs」：一行，且不改 allocateJob 的语义；内存里那 10 秒内 follow_list 仍看得到该行，已知、未处理）。另修：定时器回调置 `timedOut`，stderr 非空也判 timeout；python 改 `ast.parse(open(sys.argv[1],'rb').read())`，遵守 coding 声明和 BOM；检查定时器 `unref`。**未修、待定**：运行时本身跑不了 node 脚本——`runScript` 按 shebang exec，等于 `node job-N.run`，同样报 `ERR_UNKNOWN_FILE_EXTENSION`；门禁放行后任务会在首次检查以脚本报错失败。
  - node 检查脚本跑不了（上条「未修、待定」）：`runScript` 按 shebang exec `job-N.run`，等于 `node job-N.run`，报 `ERR_UNKNOWN_FILE_EXTENSION`。修法：落地扩展名由解释器家族决定（`scriptFile(n, interpreter, source)`）——bash/sh/zsh 仍 `.run`；node 有 static `import`、`import.meta` 或 `export` 落 `.mjs`，否则（`require`、动态 `import()`）落 `.cjs`；python 落 `.py`。行里原本就存 `check.path`，运行、完整性校验、载入校验都按它走，所以不加字段：旧行写着 `job-N.run` 就照跑 `.run`。不在运行时从 shebang 推导，因为 `removeScript(dir, n)`（follow.ts 的 rollback、index.ts 的 closeByFeedback）手上没有行，它改为把 `job-N.{run,mjs,cjs,py}` 都试删一遍。`jobScriptPath` 多两个参数，src/follow.ts 跟着改一行（在本次写入范围之外，已告知 lead）。语法门禁没动：node 仍经 `/dev/stdin` 喂 `--check`。实测（node v26.15.0）`node --check x.cjs` 遇 `import` 只在 stderr 警告、退出 0，`--check x.mjs` 遇 `require` 也过，所以门禁判不了模式不匹配；这里靠「扩展名跟着语法走」避免，残余：CommonJS 脚本的注释或字符串里出现 `import ` 会被判成 ESM 落 `.mjs`，运行时 `require` 未定义。
  - 顺带看到、未修：`syntaxCheck` 起了两次子进程（第一次 detached、stdio 全 ignore、没人等也没人杀），超时用例里那个 `sleep 20` 的假解释器会留下一个 20 秒的孤儿进程。
- 15:24 0.3.1（b3fe77f）修三处首测问题。14:58 owner 在 QQ 建任务，第一次 follow_create 被拒「这个会话还没有用户消息」：会话日志在消息到达 20 秒后仍读不到那条 IM 消息，原因没查明；现在先用本实例在 session/event 里看到的 IM 消息做调用者证明，读日志只是退路。15:09 天气任务被空输出唤醒：建任务那次的「首次记录」成了基线，之后脚本按约定不输出，摘要不同就被当成变化，模型花 2,218t 后只能填规则 0 被拒；现在已有基线后的空输出算「无变化」并成为新基线。14:59:03 QQ 多收到一条「.」：分派会话按工具说明回句点，被回合正文渲染器发出；现在 im/before-send 丢弃 owner 聊天里不带 operationId 且正文只有句点的发送。另：check.source 指引要求取不到数据时 stderr 加非零退出。

- e2e 成本 bug：不命中的变化唤醒后模型回一段非句号文本、不调 follow_report，wakeTurn 记 no-tool-call 失败并恢复旧基线，于是每 5 分钟再唤醒一次（每 5 分钟一轮模型）。根因是把「没调工具」当失败，而任务预设的 allowlist 里只有 follow_report，模型没别的可调——沉默就是它的结论。改法：有文本且未被拒 = silent 成功；失败只剩 tool-rejected 与空轮 no-output。顺带核实 deliver：failed 只在非 refused/dropped/uncertain/partial 时重试一次（op 加 :r1），测试用新增 seam skipWaits 跳过 60s。
- task-preset 只有 8 段生效（v3-e2e 隔离宿主实测）：dsh-cua（dsh-cua/lib/index.js:3273 起）和 dsh-file-reference-local（lib/index.js:338-366）在 agent/created 里用 agent.ctx.inject(['systemPrompt']) 把 computer-use:dsh-cua（16,679 字）和 context:file-reference（407 字）注册到 agent scope，预设 scope 的空段被更近的 scope 盖住。dsh-system-prompt 的规则是「nearest scope wins, then latest registration」。改法：task-preset 监听 agent/created，setImmediate 后在 agent.ctx 上注册同样的空段（我们的预设子插件挂得晚，同 scope 后注册者胜；晚一拍是为了不依赖 serial 监听里的先后）。没选「比较 inspectCompositions 的预设 id」：agent/created 沿 scope 链向上冒泡，只有本预设的 agent 会送到这个插件。
- taskPreset 不存在时的死循环：dsh-schedule 的 new_once 不校验预设，运行时 agent-preset-registry retain 抛 agent-preset/not-found 只记 warn，job.sessionId 已存下；之后每次唤醒都走 session 目标并报 target Session does not exist，wakeFailed 无限退避。改法：加载时 ctx.get('agentPresets').resolve（服务存在才问），not-found 记 task-preset-missing 改用 preset；create 返回 not-found 时回退一次；会话 turnsRan 为 0 且唤醒送不到时清掉 sessionId/scheduleId。turnsRan 由 wakeTurn 记，否则分不清「死预留」和「跑过的会话」。
- 预算耗尽通知要 poke 计时器：blocked 状态下计时器按 BLOCKED_POLL_MS（1s）轮询，但进入 blocked 前它可能已按下一个 nextCheckAt（一小时后）睡下，handle 里的 budget:over 不叫醒它。加 pokeTimer?.()；日推送额度用完那一条同理。这条通知是真实推送，计入 day.count，只是免过 gate。
- follow_report 未送达（held/dropped/failed）之前不结束本轮，模型会再试一次再花一步；现在一律 concludeTurn，not-job-session 除外（它不是该任务的会话，模型改对会话还有戏，也不置 reportCalled）。

## 2026-12-20
- 19:15 生产验证命中规则后的推送（Job 4）。当天预算只剩 1 轮，从 QQ 建任务走不完三步，所以停用插件后直接写 jobs.json 和 checks/job-4.run，任务会话用 session_bridge_create(agentPreset im-push) 建，firstReport 记 delivered 跳过首报。检出变化 → 唤醒 → 模型只调一次 follow_report(rule=1) → 19:16:02 QQ confirmed。三个子代理交叉核对（notes/z1-evidence.md、z2-session.md、z3-limits.md）逐项一致。带出：一轮 25k token 里 94% 是工具定义和系统提示；推送后的尾步被记成 skip follow-closed（标签错，已改 follow-tool-reported）；follow_report 不查调用者。
- 2026-12-20 18:17 生产首测 0.2.0：QQ 一句话建任务 39 秒，回读与首报各一条；首报因 text-too-long 被拒两次（整轮 25,519 token）。18:36 「别盯3了」21 秒关闭任务。
- 2026-12-20 修复（4870eee）：follow_report 超长改为截断发出，切点至少保留 100 字，先 scrub 后截，硬切不劈代理对。发现：脚本首轮输出与之后「有变化」的输出相同时不会唤醒，我用改状态文件的办法没能验证推送路径。
- 18:17 生产任务 3（~/.dsh/logs/im-push.jsonl）：模型连续两次把 follow_report.text 写超 200 字，两次被 text-too-long 整体拒绝，每次多花一步，整轮 25,519 token，第三次才过。拒绝换不来更短的文本，只换来重试。改为超过上限时按句子边界截断后照发，事件记 truncated:true，只有超过 3 倍（600 字）才拒绝。想给 schema 加 maxLength 做不到：dsh-tools 的 StringValueSchemaSpec 只有 enum/const，编译时对其它键报 `is not supported by the value schema DSL`。同一次给 follow_create 的 check.source 指引补了三条（本地/远端两个状态值、状态文件放 /tmp 或 $TMPDIR、不输出 secret）。
- 17:47–17:53 隔离宿主跑通 v2 闭环（DSH_HOME=/tmp/im-push-v2-home，端口 3139，stub 驱动）：建任务 3.9 秒内收到首报；两次到点检查输出不变，零轮零推送；脚本输出出现 BUILD FAILED 后唤醒一轮，模型 follow_report 引用规则，推送「#1 … → 命中：<规则原文>」；「别盯了 1」关闭、删 checks/job-1.run、回执、消息被拦截没进会话。未覆盖：model 型检查、「做了 n」分支、命中规则但没推送的句号场景。
- v2 实现审查抓到的三类问题（已修）：(1) 唤醒失败没有超时，重载后任务可静默卡十小时；(2) git 配置注入——仓库本地 core.sshCommand/gitProxy/credential.helper 会在只读检查里执行命令，先钉 GIT_CONFIG_* 不够，改为 GIT_ALLOW_PROTOCOL=file:http:https:ssh 加 GIT_SSH_COMMAND；(3) 脚本超时只杀直接子进程，带 & 的脚本留下孤儿并被当成成功，改为杀进程组并报 timeout。
- 回读原来让模型转述工具返回，手机上收到的是模型的复述，紧接着又一秒后一条首报。改成插件直发一条确认（任务号、盯什么、怎么改、怎么停），工具只回「已告知用户，不要再复述」。
- 15:10:46 用户在 QQ 回「做了 2」：im/stored 关闭任务 2，回执 15 字 confirmed（feedback:2:<ts>），1.3 秒后 im/message 瀑布记 intercepted，消息没有进分派会话。至此整条链路在生产走通：手机一句话建任务 → 定时跑脚本、变了才叫模型 → 推「#n」→「做了 n」关闭。
- 0.1.10：审查 n1-review 发现 blocked 时早触发计时器以 0ms 自旋（blocked 的 tick 不推进 nextCheckAt，armEarly 再按「已过期」重挂），实测每秒 848 次；0.1.7 起就有，加了 limit 后每天额度用完都会出现。改为 blocked 时每秒轮询，poke 立即 tick。补 index 层接线测试（额度用完 → 不跑脚本、一行 skipped:limit）。
- 0.1.9：每日推送额度用完后仍会唤醒任务会话，模型跑完一轮才在推送时被 daily-limit 拦下（14:37，turn 2 白花 734 token）。改 tick 的 blocked 判定加 limit：额度用完时不检查也不唤醒，记一行 skipped:limit；额度恢复后的第一次检查仍能检出这期间的变化。当天 6 条额度是被测试和探针用掉的，生产配置先把 dailyLimit 提到 12。
- QQ 入站从 13:34 起收不到消息，用户发了两次都没进宿主；期间出站（14:05 推送）正常，到网关 101.91.19.174:443 的 TCP 一直是 ESTABLISHED。14:23:50 把 include:im-connector-qq 关再开（热生效，无重启），socket 新建，用户下一条消息 14:25:51 即入站。原因未查明：适配器自带心跳与僵尸检测（cordis-plugin-im-adapter-qq/src/ws.ts:126,219-229，未收到 HEARTBEAT_ACK 判僵尸），所以不是静默半开连接，更像是网关侧会话有效但不投递；宿主 stdout 日志自 12-19 15:14 起无新行，没法看 RESUME/重连记录。可用的处置手段：重连该插件。
- 第一条真实推送内容是错的（0.1.5，14:05）：任务 #1 推「dev-dirty.sh 现在输出为空，所有仓库都干净」，实际三个仓库共 7 处未提交。读了任务会话日志：唤醒提示只说「脚本输出变了」，模型自己重跑脚本，它的会话读不到 ~/dev（git 的报错被 2>/dev/null 吞掉），拿到空输出就照实汇报。0.1.7 把插件跑出的脚本输出（截断 1,500 字）放进唤醒提示，并写明不要自己重跑。教训：任务会话有文件策略，插件在宿主侧拿到的事实要随提示交给它，不能让模型再取一次。0.1.6 带着一个失败的单测发了版：截断只在 checkJob 里，测试直接调 wakePrompt；0.1.7 在 wakePrompt 里也截断。
- 「做了 n」改为在 im/message 瀑布里结算（8a7dde6、b144171、c63dba2，0.1.5）：prepend 监听对回执已送达的那条消息返回 handled，分派会话不再为它花一轮。审查改掉三处：回执 operationId 原来固定 feedback:n，同一任务第二次反馈会被宿主当重放而不发，消息又被吞，owner 两头没回应，改为 feedback:n:<ts>；原来不等回执就 handled，回执被 gate 拦下时消息白丢，改为送达才 handled；等回执上限 5 秒，因为每个聊天一次只排一条消息，等 deliver 的 60 秒重试会挡住后面的 /stop。重载或重投后内存标记会丢，改为按「这条消息关闭了哪个任务」识别。三路审查 Blocker 0、Major 6，全修。
- 第一条真实 QQ 请求没建出任务，两个原因，隔离宿主都测不到：(1) 工具 output.render 的签名是 (args, value)，插件写成 (value)，于是模型拿到的「结果」是自己的入参 JSON，拒绝原因被吞掉；(2) 分派会话在 IM 消息之后还会收到 skill-catalog、time-context 两条 user/message，调用者校验取「最后一条 user/message」就取到了时钟。改为取最后一条 source.kind==='im' 的消息，拒绝时写 follow-create failed 事件；真实宿主把 <im-chat /> 和 <im-message> 用空格隔开而不是换行，正则放宽并让夹具与真实形状一致。
- 生产对照发现调用者校验在真实宿主上必然拒绝：读了分派会话的真实日志（~/.dsh/sessions/--Users-sarace-dev--/im-e7760eb…/session.v4.jsonl.zstd），user/message 的 content 是文本片段数组，正文外面包着 `<im-chat … />` 和 `<im-message seq from time>…</im-message>`；测试夹具用的是单个字符串且没有 im-message 包装，所以隔离宿主和单测都没暴露。imChatHeader 改为接受片段数组并剥掉 im-message，夹具改成真实形状。
- 审查修订 5（反馈）：「做了 n」原来只匹配 reported，active 的任务要等它先推一条才能关，不合 owner 直觉；改成 active 也匹配。回执原来绕过 deliver 直接 ctx.im.send，不过门控也不记事件，现在统一走 deliver。im/message 瀑布拦截「做了 n」不做：im/stored 已覆盖 owner 私聊，瀑布里拿不到可靠的 chat key（见 TODO）。
- 审查修订 4（脚本环境）：execFile 改传最小 env（PATH、HOME、LANG），其余不继承。没有把 checks 白名单做进 config：先把「目录只给信任的会话用」写进 README，等真有第二个不可信会话再做（见 TODO）。
- 审查修订 3（调用者）：宿主里 user/message 的 data.id 不是 IM 消息 key（dsh-im 用 deliveryMessageId 另算），所以 origin.messageKey 只能从 im/stored 记下的 owner 最近一条消息取；据此把「正文等于 owner 最近一条」也作为发送者证明，对不上就拒绝。everyMinutes 下限定 script 5 / model 30，因为 model 型每次检查都是一次模型调用。
- 审查修订 2（k2 预算组）：退避公式定为 间隔 × 2^(failures−1)，因为第一次失败已经正常唤醒了一次，第二次失败再等一个间隔就是「两倍」。until 到期的 active 任务在 tick 开头和 reported 一起关闭，不再多跑一次脚本。计时器测试里 execFile 偶尔要 300ms 以上才退出，等待改成轮询到结果而不是固定 sleep。
- 审查修订 1（k2 B1/M6/M7、k3 第 3 条）：Job 原来在轮次一结束就置 reported，gate 若 skip 就再也不会重查；改为只在 send 或 hold 时置 reported。Job 会话的所有轮次都会被 tracker 跟踪，之前 holder 轮的非静默文本会被当成结果推出去；改为只有 wakePending 里有编号的轮次才算唤醒轮。jobForSession 改为任何状态都匹配，这样关闭后的迟到轮能被识别并丢弃，而不是当作预设自己的输出推出去。apply() 返回 {wake(n)} 作为测试接缝，因为 wakePending 是闭包内部状态。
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
- 隔离验证（DSH_HOME=/tmp/im-push-follow，port 3141，spike/follow.patch.yml + spike/follow-stub.ts，假 im 只覆盖 chat/send，真实 schedule 与模型）。四条证据：工具出现在 ptc 会话里并建成 #1（插件日志 im-push.jsonl:3 follow-create ok）；脚本改成 BUILD FAILED 后下一次 tick 唤醒（im-push.jsonl:6 follow-wake reason=changed，nextCheckAt+200ms 的早到定时器生效）；推送文本「#1 构建失败了：…」（stub-sent.jsonl:4）；回「做了 1」后 Job closed、feedback done、quote 回执 confirmed（im-push.jsonl:11-12，jobs.json）。
- 隔离踩坑 1：插件 inject 没写 tools 时真实宿主报 `cannot get property "tools" without inject`，单测的假 ctx 测不出。inject 改为 [im, schedule, tools]。
- 隔离踩坑 2：holder 轮模型回的是全角「。」，被当成结果推了「#1 。」。静默判定改为空、"."、"。" 三种（gate.ts isQuietText）。
- 隔离踩坑 3：早到定时器只在 tick 之后重挂，加载时没有 Job 就永远不再挂，新建 Job 只能等 60 秒网格，第一次检查落到了脚本改动之后。follow_create 建成后调 stop.poke() 重挂；单测补「计时器启动后再建 Job 也在自己的 nextCheckAt 检查」。
- 未核实项 (a)：插件用 ctx.tools.register 注册的 follow_* 不用改预设就出现在 ptc 会话的工具表里。条件：工具 host 为 independent（不绑机器），插件 inject 了 tools，并且建任务时要能从 exec.agent.session 拿到 owner 消息（插件看过 owner 在本聊天发过话）。
- 未核实项 (b)：schedule.create 请求字段 title / prompt / timing（{kind:'at', at: ISO} 或 {kind:'after', after_seconds}）/ target（{kind:'new_once', create:{agentPreset, cwd}}、{kind:'session', sessionId}、{kind:'new', create:{…}}），第二、三个参数 actorSessionId 和 signal；返回 {id, title, prompt, timing, target, status}，new_once 的 target 里带 sessionId。隔离宿主上三种目标都跑通。
- 未核实项 (c)：im/stored 是 emit，在入库时发，早于分派，return 值没人看；分派走的是 `im/message` waterfall（ctx.on('im/message', (event, next) => ImOutcome)）。要让「做了 n」不进分派会话，要在 im/message 监听里匹配到 reported 的 Job 时直接返回 {kind:'handled', by:'im-push'}，不调 next()。隔离 stub 直接 emit im/stored，没有分派器，所以这次没有观测到「做了 1」跑分派轮；生产行为未验证，留给下一步。
- 隔离观测：推送 quote 的是最近一条 owner 消息（这里是「做了 1」之前的「盯着…」或反馈本身），Job 推送 quote 的是 state.inbound 而不是 Job.origin.messageKey，待定是否改。
## 2026-12-20 DESIGN-v3：任务一轮 <1,000 inputToken，建任务只收一条

- 基线：任务会话一轮 25,273 inputToken，工具定义占 69%、系统提示 25%。改法：任务判断跑在独立预设 `taskPreset`（默认 im-push-task，由预设侧裁工具），插件建任务会话与唤醒目标都用它；暂停预算任务时同时扫 `preset` 和 `taskPreset`。
- 删首报状态机（Job.firstReport、pendingWake reason=first、首报冷却豁免）。follow_create 改为落脚本后立刻跑一次检查，输出并进插件自己发的回读；首轮脚本失败照建任务，回读说明会重试。jobs.json / state.json 升 version 2，旧文件加载时迁移，firstReport 字段丢弃。
- follow_report 成功后调 exec.concludeTurn()：以前循环总在推送后再请求一轮，模型回「。」白花一轮。提醒正文删掉「只回复一个句号」「不要再调」「不要自己再运行脚本」和与 follow_report 参数描述重复的句子。
- 推送正文去掉「→ 命中：<规则>」后缀，规则编号只记日志；count 型只数命中规则的推送。
- 快捷关闭：「停」「别盯了」「不盯了」「不要盯了」带编号直接关；不带编号只盯一件也关，盯多件回「在盯的有 #2 #3，回「停 2」」。这些由插件在 im/stored 直接处理，不进分派会话。
- 偏离设计：设计写 follow_create 时就 new_once 建任务会话；实现改为第一次需要叫模型时才建。理由：建任务那一刻不花宿主的会话配额，脚本一直没变化的任务永远不会产生会话；回读由插件直接发，不依赖会话。代价是 Job.sessionId 在第一次唤醒前为空，pauseAll 扫不到它（它也还没有 schedule 任务）。
- 回执文案以 src/index.ts 为准：「已记下：跟进任务 #n 做完了」「已记下：跟进任务 #n 的结果没用」「已停 #n」「#n 已经关闭了」「现在没有在盯的任务」。

## 2026-12-21 入站链路 e2e：真实 adapter + 假 QQ 网关

- 缺口：0.3.1 的三处修复（follow_create 的调用者证明改读会话事件里的 IM 消息、基线后变空的输出不算变化、分派会话的「.」在 im/before-send 丢弃）只有单测，scripts/e2e-v3.mjs 的桩绕过了真实分派器。新增 scripts/e2e-inbound.mjs（
> dsh-im-push@0.3.1 e2e:inbound
> node scripts/e2e-inbound.mjs

[   0.0s] fatal: Error: port 3142 is busy
    at startGateway (file:///Users/sarace/dev/dsh-im-push/scripts/e2e-inbound.mjs:227:41)
    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)
    at async main (file:///Users/sarace/dev/dsh-im-push/scripts/e2e-inbound.mjs:474:3)）：隔离宿主上挂真实的 ，baseUrl / tokenUrl 指向脚本自己起的假 QQ 平台（token、/gateway、WebSocket HELLO/IDENTIFY/READY/C2C_MESSAGE_CREATE、/v2/users/<openid>/messages）；owner 消息走 adapter → satori → ImIntake.receive → im/message 分派进 im-push 预设，出站全部经 ctx.im.send。五条断言全部通过（建任务第一次工具调用 ok、只一条回读、变空不唤醒、变化一唤醒一轮一条推送、「停」不进分派会话、陌生用户建不了任务）。\n- 为什么不挂 dsh-im-connector：它给 adapter 的 adapterConfig（dsh-im-connector-qq/src/platform.ts）只有 appId/secret/sandbox/markdown/keyboard/stream，没有 baseUrl / tokenUrl，真 connector 跑起来会去连 api.sgroup.qq.com。所以准入规则改由脚本生成的小插件  提供，形状与 connector 给的一样（chats 空、users 只认 owner、dispatch 指向 im-push 预设）。connector 那一段（凭据存储、bot 启停）仍未在隔离宿主上跑过。\n- 发现 1（插件 bug，未修）：follow_create 接受了一个后面分支不能解析的脚本——模型写的 echo 行多了一个引号，首跑在基线分支就返回、exit 0，建任务 ok；第二次检查走到变化分支 exit 2，follow-wake reason=script-failed，再往后 follow-check reason=exit 2 退避 10 分钟。建议：src/jobs.ts 落脚本前跑 ，不过就拒绝并回原因。e2e 驱动先加了一道  门。\n- 发现 2（驱动设计）：0.3.1「变空不算变化」只覆盖检查脚本的**输出**为空。模型倾向写状态文件 diff 脚本，文件清空时它输出「原为 X，现为空」——不是空输出，是合法的变化推送。要让场景 ② 成立，检查脚本必须是单行 cat（输出即文件内容），owner 话术改成这样并加了一道「单行 cat」门。\n- 踩坑：驱动数「场景 ② 之后的 turn」时用任务建立时刻做窗口，把分派会话自己的那一轮（话术回复，已丢弃）算了进去；改成从清空文件那一刻起数。假平台被动回复带 msg_id（引用入站消息）与 msg_seq 递增，adapter 的 passive 票据逻辑在 e2e 里走通；真实 QQ 的被动回复窗口（c2c 60 分钟、4 条）语义未核实。\n- 凭据：模型的 key 只从环境来；shell 里没有时驱动可以用 E2E_CREDENTIALS_FILE 把 DSH 凭据文件  里那一条读进自己的进程环境，只在内存里。\n

## 2026-12-21 入站 e2e 的诚实性复审（rev-e2e-honest2）

- 复审结论：没有 Blocker；3 个 Major 会让坏掉的修复被报成 INCONCLUSIVE 或空过。逐条改在 scripts/e2e-inbound.mjs：
- M1 驱动中途抛错时 catch 先置 1、再被 report() 的 INCONCLUSIVE 覆盖成 2：等 follow-wake、等推送超时这类最该 FAIL 的回退被写成「重跑」。现在 catch 里先记一条失败的 `plugin` 行 `[fatal] every scenario ran to its end`，退出 1。模型造成的 follow-create 失败（消息以 `follow-create failed:` 开头）也走这一行：按指派不区分，FAIL。
- M2 场景 ② 只以 `sh -n` 为门：模型写带状态文件的脚本时，清空文件后脚本照常打印一行，reason=same、无唤醒，行空过。现在清空后驱动用 jobs.json 里的解释器跑一遍脚本，stdout 非空记为 precondition 失败，场景 ② 的 `plugin` 行不判（INCONCLUSIVE）。
- M3 整场没有出站总数：晚到的重试、digest、第二条推送只出现在报告里。加最后一行 `[last]`：假网关共 3 条、全是 `users:${OWNER}`。只在场景 ③ 跑过且分派 turn 以孤点结尾时判，否则 NOT RUN。
- m2 「FIRST tool call」没断言：report() 读分派会话日志后加一行，`turns[0].tools[0] === 'follow_create'`。`proof` 字段的名字和取值不动。
- m3 只处理 SIGINT/SIGTERM：加 SIGHUP 和 uncaughtException；第一次信号后处理器换成空操作，第二次 Ctrl-C 不再截断清理。
- m5 会话 id 截 8 位对 `session-…` 形式的任务会话只会打出 `session-`：统一经 `sid()` 去掉前缀再截。
- 跑了一次 e2e 的结果见 research/personal-agent/notes/e2-inbound.md 新表。
