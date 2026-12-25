# dsh-im-push

把 DSH 里一个专用预设（agent preset）会话的最终文本，在代码级门控之后推到 owner 的 QQ。跟进任务的判断跑在另一个预设（默认 `im-push-task`）的会话里，建任务只花 owner 一条消息，任务一轮的输入控制在 1,000 token 以内（工具少、提醒短）。

为什么不是别的做法：无模型定时推送与 launchd + curl 等价，还多一个「宿主活着」的依赖，所以放弃；这里只做「有判断的推送」，判断由会话里的模型做，门控全部在代码里，不花 token。

## 安装（bundle）

本包还没发到 npm，所以先装本地包；发布后把下面的 tgz 路径换成 `dsh-im-push`。

1. 确认 DSH 版本：`dsh --version` 不低于 0.3.0-rc.4（本包声明 `engines.dsh: "^0.3.0-rc.4"`，更老的宿主会拒绝加载）。`dsh-schedule` 随 DSH 出厂，不用另装。
2. profile 里还没有 IM 时先装官方 IM bundle：`dsh plugin --profile web add @deepseek-ai/dsh-im-bundle@next`（2026-12-25 的 `next` 是 0.3.0-rc.5，与 0.3.0 线宿主配套；裸包名会装到 `latest` 0.2.x，不配套）。DSH 不随附 IM，缺了它本插件的 `inject: [im]` 不满足，不会加载也没有报错。
3. 在 DSH 的「机器人」页建一个机器人。访问范围必须是「仅我」：扫码创建并勾选「仅扫码者可以与它对话」，或建完后改成「仅我」。用 appId + secret 直接建的机器人默认所有人可聊，本插件会拒绝加载。
4. 取包并安装：`git clone <仓库地址> && cd dsh-im-push && npm install && npm pack`，再 `dsh plugin --profile web add ./dsh-im-push-0.5.0.tgz`（或在插件管理器里装这个 tgz）。新装的包带 `dsh.bundle`，DSH 会把它记为 bundle 并自动叠加它带的 `cordis.patch.yml`，不用手写任何行。
   从 0.4.x 升级：先 `dsh plugin --profile web remove dsh-im-push`，再 add。原地升级不会激活 bundle 层（DSH 的插件管理器只对新出现的依赖名检查 bundle），而且 0.4.x 手写的三行必须删掉：bundle 的行与它们合并后，`im-push` 行的 config 会被清空，变成空配置。
5. 看是否加载：`tail -1 ~/.dsh/logs/im-push.jsonl` 的 `loaded` 行应含 `identity=auto`（或 `identity=config`）。没有 `loaded` 行说明插件没加载或 apply 被拒，报错在宿主日志和插件管理器里，不在本插件的 jsonl 里。apply 被拒的两种常见原因：机器人访问范围不是「仅我」（`no dsh-im bot allows exactly one user`）；同一 bot 另有一条放行其他人的规则（`no dsh-im bot admits only one user`）。
6. 绑定：用 owner 账号私聊机器人发任意一条。绑定前一律不推。
7. 建任务：对机器人发「盯着 <仓库> 的 main，有新提交告诉我」。

空配置的适用范围：`preset` 默认 `im-push`；`bot` 与 `ownerOpenId` 都留空时，插件读 dsh-im 的准入规则，只采用「这个 bot 的每条规则都只准同一个人」的 bot。这个推导只对 QQ 单聊成立：dsh-im 里 QQ 单聊的 chat id 是 `user:<openid>`，插件用它拼出推送目标；飞书单聊的 chat id 是另一个值，所以飞书必须显式写 `bot` 与 `ownerOpenId`，且 `ownerOpenId` 填那个单聊会话的 chat id。

要固定身份、改阈值，在 `~/.dsh/profiles/web/cordis.patch.yml` 里按行 id 覆盖。只写要改的键，其余回落默认值；写出来的 `config` 整块替换 bundle 的 config（bundle 本来就没有 config，所以只影响你列出的键）：

```yaml
- id: im-push
  config:
    bot: qq:<appId>             # dsh-im 的 bot id：<platform>:<appId>，不是 im_connector.json 里的 bot-… 存储 id
    ownerOpenId: XXXX
    quietHours: "22:00-08:00"
    dailyLimit: 12
```

默认值：`quietHours` 无、`dailyLimit` 6、`timeZone` Asia/Hong_Kong；上面的样例值（22:00-08:00、12）不是默认值。完整默认值见「门控与默认值」。

## 手动装配（不用 bundle 时）

1. 声明两个预设：`im-push` 给推送会话，`im-push-task` 给跟进任务的判断会话。各自只挂需要的插件（例子：只挂 time-context，模型只回一句话）：

```yaml
- id: preset-im-push
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: im-push-task          # 跟进任务用；另一个照抄，id 改成 im-push
    plugins:
      - id: time-context
        name: '@deepseek-ai/dsh-time-context'
```

2. 装插件（`npm pack` 会先 `tsc` 编译到 `lib/`；宿主不能加载 `node_modules` 里的 `.ts`）。`bot` 与 `ownerOpenId` 必填（bundle 自动解析见上），`preset` 默认 `im-push`，`taskPreset` 默认 `im-push-task`：

```yaml
- id: im-push
  name: dsh-im-push
  inject: [im, schedule, tools]
  config:
    bot: qq:<appId>             # dsh-im 的 bot id：<platform>:<appId>，不是 im_connector.json 里的 bot-… 存储 id
    ownerOpenId: XXXX          # QQ 单聊：owner 的 openid；飞书：那个单聊会话的 chat id（不是 bots.<id>.owner 里的创建者 open_id）
    preset: im-push            # 只推这个预设的会话；默认就是 bundle 自带的 im-push
    taskPreset: im-push-task   # 跟进任务的判断会话用这个预设，默认 im-push-task；宿主不认识它时记 task-preset-missing 并改用 preset
```

预设 `im-push-task` 里挂的 `task-preset` 插件把任务会话用不到的 10 个提示段置空撤回：`timeline:planning`、`team:policy`、`context:file-reference`、`tool:pty`、`tool:pty-panel`、`tool:session-query`、`computer-use:dsh-cua`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface`。回滚到 0.2.x 需先删 jobs.json/state.json（version 2 不兼容）。其中 `computer-use:dsh-cua` 与 `context:file-reference` 由宿主插件在 `agent/created` 时注册到 agent 自己的作用域，比预设更近；`task-preset` 因此另外挂 `system-prompt/assemble` 瀑布（按作用域过滤到本预设的会话），在组装结果里直接去掉这 10 段，不依赖插件加载顺序。

3. 用 Web 的「任务」建一个定时任务，目标选「新建会话」+ 预设 `im-push`。会话里的 `schedule_create` 工具建的新会话固定用当前会话的预设，指定不了 `agentPreset`，所以不要用它建。盯一件事用下面的 `follow_create`，不要用 `schedule_create`：它建的任务也会出现在同一个 Web 任务列表里，每次唤醒留一条已结束的一次性（at）任务。

4. 先用这个 bot 给机器人发任意一条消息。收到 owner 的入站消息之前，插件一律不推（`unbound`）。

## 跟进任务

插件 `inject` 了 `schedule` 和 `tools`，所以只在带 dsh-schedule 的宿主里加载；headless 或没装 schedule 的 profile 不会加载它。cordis 规定访问 ctx.tools 必须先 inject，隔离验证时没 inject 的写法在真实宿主上报 `cannot get property "tools" without inject`，单测的假 ctx 测不出这一点。

owner 在聊天里说「盯着 X，有结果告诉我」，分派会话用 `follow_create` 建任务。只有 owner 私聊的 IM 分派会话能建：插件读调用会话最近一条用户消息，来源必须是 IM、聊天必须是 owner 私聊、正文必须是 owner 最近发的那条，其它会话（Web 页面、子代理、别的群）一律拒绝并在工具结果里说明。建任务不建会话、不花一轮：插件落好脚本后立刻跑一次检查，把输出（前 300 字；没输出就用 `emptyNote`，脚本没跑成就说「第一次检查没跑成：…，会按间隔重试」）并进它自己发的那条确认里（盯什么、现在怎样、怎么停），工具结果只给模型一句「已告知用户，不要再复述」。任务的会话在第一次需要叫模型时才用 `taskPreset` 新建（new_once），之后的唤醒都发给这个会话。同时进行（active）的任务最多 20 个。

`check` 是 `{ kind: 'script', path, args? }`（脚本必须是 `$DSH_HOME/im-push/checks/` 里的普通可执行文件，不接受符号链接逃逸；`args` 最多 16 个、每个 200 字符）或 `{ kind: 'model', question }`（每次检查都是一次模型调用，能用脚本就用脚本）。`everyMinutes`：script 型 5–1440，model 型 30–1440。`end` 是 `{ kind: 'result' }`（默认）、`{ kind: 'count', max }` 或 `{ kind: 'until', at }`。任务存在 `$DSH_HOME/im-push/jobs.json`，编号从 1 递增不复用。

脚本无 shell 运行，环境变量只有 `PATH`、`HOME`、`LANG`，其余一概不继承（没有 API key、没有 DSH 的变量）。脚本里跑 git 时，插件用 `GIT_CONFIG_*` 钉住会执行命令的配置项（`core.sshCommand`、`core.gitProxy`、`credential.helper`、`core.askPass`、`gpg.program` 等），再用环境变量 `GIT_ALLOW_PROTOCOL=file:http:https:ssh` 封掉 `git://`、`ext::` 这类会触发它们的传输，`GIT_SSH_COMMAND=/usr/bin/ssh`——仓库自己的 `.git/config` 对 `core.gitProxy` 这类项先于命令级配置生效，只靠配置项钉不住。钉不住的还有仓库自己 `.git/config` 里的 `diff.external`、`remote.*.uploadpack`、`alias.*`：脚本在不受信任的仓库里跑相应的 git 子命令时它们照样执行命令，所以检查脚本只在自己写的仓库里跑 git。注意反向的一条：有写文件工具的会话可以往 `checks/` 里写脚本，脚本以宿主用户身份执行，所以这个目录只给自己信任的会话用，不要把它开放给不信任的会话或群。

到点先跑脚本：输出（stdout+stderr 的 sha-256 前 16 位）没变只推进下一次检查时间，不打扰；变了才唤醒任务的会话叫模型判断，值得说才推（过门控，带 operationId，记事件），推送以「#n 」开头，不带规则后缀（命中的规则编号只记在日志 follow-report 的 op 里）：「#3 CI 连续红了 3 次」；`count` 型只数命中规则（rule ≥ 1）的推送；推送成功后工具替模型结束本轮，模型不用再回「。」；model 型每次到点都叫模型。脚本失败不叫模型，下一次检查按 2 倍指数退避（上限 6 小时），成功一次清零。连续 2 次失败起，插件用自己的话给 owner 发一条通知，每段连续失败只发一条：「#8 的检查连续 2 次没跑成（脚本超时），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 8。」通知走同一道门控和发送链，占当天推送额度的一条，不占任务自己的 2 条；静默期或当天额度用完时进合并队列；通知不受冷却限制，建任务时的回读刚推过也不压它（任务已经坏了，它不会有别的消息，通知一段只发一条）。被门控跳过的通知不发，下一次失败再试。队列里的通知到发出时任务已恢复或已关闭就丢，记 skip 行 reason=notice-stale。合并队列满 25 条时被挤掉的通知同样在下一次失败时重发。唤醒发出去 15 分钟会话还没轮到，就当作没醒：不计失败、不退避，下一次检查到点再试。任务自己结束时说原因：`result` 型就是命中那条推送；`count` 型推「#3 已推满 5 次，停止盯：<watch>」；`until` 型推「#3 到了 12/25，停止盯：<watch>」。owner 想停、说做完了、说结果没用，怎么说都行（「都取消吧」「不想盯了」「#2 没用」），插件不认词：每条 owner 消息都进分派会话，由模型调 `follow_cancel`（`n` 或 `all: true`，`feedback: done | useless` 记到任务行上）再回一句。插件自己只保证工具答得对：编号不存在回「没有 #n」，已关闭回「#n 已经关闭」，任务已汇报后带 feedback 只记反馈不重复关。回读末句是「不想盯了直接说」，插件不承诺任何「回某个词立刻停」的词：用自然语言说，任务只在分派会话的模型调了 `follow_cancel` 时才停；模型只回话没调工具，任务照跑，owner 想确认就用 `/follow list` 查。想不花一轮就停，用下面的命令。一轮里最多建 3 个任务，超过工具拒「本轮建的跟进任务已到上限」，下一轮再建。`follow_list` 用 owner 看得懂的中文列出进行中的任务和最近 3 条已结束的（盯着什么、多久查一次、下次什么时候、会推什么、今天推了几条），计时器只在停了的时候才提。

## 命令（不叫模型）

owner 私聊里以 `/follow` 开头的消息由插件直接处理，不进分派会话，一轮模型都不花；停、查、记反馈都走和 `follow_cancel` / `follow_list` 同一段代码，答的话一样。不分大小写。

| 发什么 | 回什么 |
|---|---|
| `/follow` | 用法（四行）；`/follow` 后面写了不认识的参数时先回「没看懂：<你写的内容>」再接用法；写错的命令不会交给模型。消息里除命令外还带图片、转发、引用或第二行文字时，同样回「没看懂」和用法，不猜 |
| `/follow list` | 在盯的任务和最近 3 条已结束的（同 `follow_list`），新的在前；放不下的已结束任务记「另有 N 个未显示」 |
| `/follow stop` | 只有一个在盯的任务就停掉它；没有任务或不止一个时回用法并列出编号 |
| `/follow stop n`、`/follow stop all` | 关 #n / 全部：「跟进任务 #n 已关闭」或「已关闭 #a #b」；已经关了的回「#n 已经关闭」，已出过结果的回「#n 已经结束（已出过结果）」；没有 #n 回「没有 #n」 |
| `/follow done n`、`/follow useless n` | 关 #n 并记下「做完了」/「结果没用」；已汇报过结果或已关闭的任务只记反馈，回「已记下：跟进任务 #n 做完了」（已关闭的加「（#n 已经关闭）」） |

命令回复是 owner 自己要的：不看静默期、冷却、日上限，也不按重复内容合并，也不占当天的推送条数（`day.count` 不加、冷却起点不动）；熔断打开时照常压着不发（任务照样关，熔断解除后的合并里带上这条）。别人发、群里发都不算命令，消息照常走。

`/help` 的回执里会列出 `/follow` 和一句说明。前提有两个：插件把 `/follow` 注册进 dsh 的 commands 注册表（Web 输入框也能补全），profile 的 `im-session-commands` 配置里把 `follow` 加进 `passthrough`（默认只有 `compact`，`/help` 只列 passthrough 里的注册命令）。IM 里的 `/follow` 仍由本插件的 `im/message` 监听先接走，不经过注册表里的处理器。

在 `@deepseek-ai/dsh-im@0.3.0-rc.4` 的 registry 版本里 `parseCommand` 只看 `content.children` 的首个子节点；QQ 适配器把文本包在 `<p>` 里，所以 `message.command` 是空的，`/help` 和 dsh-im-session-commands 的内置命令都不会命中。生产 profile 的 dsh-im 在 2026-12-19 本地打过 `flattenBlocks` 补丁（`src/intake.ts` 与 `lib/index.js`）才有这个字段；重装或升级如果覆盖了它，`/help` 又会退回模型，本插件的 `/follow` 还有文本兜底照常可用。e2e 的 preflight 在隔离 profile 里给 registry 版打同一个补丁（`applyLocalImPatch`），与生产一致。

## 门控与默认值

| 项 | 默认 | 含义 |
|---|---|---|
| quietHours | 无 | 形如 `22:00-08:00`，期间不发，攒到结束后合并成一条 |
| dailyLimit | 6 | 每天最多主动发 6 条（含重试）；你发消息后对你的回复、/follow 的回答、建任务的回读不占这个数 |
| cooldownMinutes | 30 | 两条推送至少间隔 30 分钟，期间的内容进合并 |
| maxChars | 1500 | 单条上限，超出截断并标「截断 N 字」 |
| dailyInputTokens | 200000 | 推送预设会话一天消耗的输入 token（未命中缓存部分）达到即停 |
| maxTurnsPerDay | 12 | 推送预设会话一天的 turn 数达到即停 |
| timeZone | Asia/Hong_Kong | 判断「今天」与静默时段用的时区 |

预算或熔断时暂停的是目标为 `preset` 或 `taskPreset` 的 active 定时任务；建任务只要还剩一轮预算。

- 定时任务的 `schedule.edit` 可能抛错（目标会话已归档或不存在）；插件逐条捕获，记 `edit-failed`，不会让宿主退出。
超预算或连续两次被平台拒收时，插件把所有目标为该预设的 active 定时任务改成暂停（`schedule.edit`），日志里记 `pause`；次日零点（预算）或 owner 再发消息（熔断）时恢复。超预算期间每一轮都重新扫描任务列表（同一时刻只扫一遍，id 去重）。

已知限制：热重载期间在途的暂停不会记入 state，这类任务要手动启用（日志里 `pause` 行带任务 id，可对照）；跨重载的在途发送成功后新实例不计数，每次重载最多少计一条；重载落在 turn 中间的那一轮记 `skip:untracked-turn`，不推。多个宿主共用同一个 `DSH_HOME` 时，第二个实例拒绝加载并记 error。

决策顺序：disabled → 静默（空或只有一个点）→ 预算 → 熔断 → 静默期 → 冷却 → 60 分钟内重复 → 日上限 → 未绑定 → 聊天记录不存在 → 发送。由 owner 自己那条消息开的 turn 跳过静默期、冷却和日上限（owner 醒着、刚写过），也不占日上限的计数；建任务的回读同样不占，所以与 owner 聊天不会用掉当天的推送额度；任务命中（follow_report）不是 owner 刚要的回复：静默期照常 hold、日上限照常 skip，只免冷却和 token 预算；`/follow` 命令的回复另外不受预算和 60 分钟内重复的判定（同一条 `/follow list` 问两次答两次）；熔断、未绑定、没有聊天记录照常拦。预算耗尽通知和脚本失败通知只免冷却，静默期照常 hold。

## 发送与重试

- 内容是纯文本字符串（satori Fragment 允许 string），不构造 markdown，宿主不会抓 file:/ 内链。
- `operationId` 是 `push:<session>:<turn>`，宿主按它幂等；同 id 不同内容返回 conflict。
- 发送结果只看宿主的英文句：拒收（`does not allow active messages` / `rejected messages from this bot` / …）、超长（`exceeds the platform length limit`）、限额（`quota exceeded` / `frequency limit exceeded` / `quota or frequency limit` / `rate limiting this bot`）。数字码（40034105 等）只出现在错误句内部，不作匹配依据。
- 普通失败或限额：60 秒后重试一次（`…:r1`）；超长：截半重试一次。dropped / partial / uncertain 不重试。
- 合并消息在这几个时刻发出：静默期结束、冷却结束、当天额度在本地零点重置、owner 自己发来消息（此时作为被动回复，不看静默期）。合并发送失败或结果不确定时，内容放回队列等下一次，不会丢；合并队列最多 25 条（活跃任务上限 20 + 5），满了丢最旧的。
- 连续两次拒收开熔断，直到 owner 再发一条消息进来；熔断解除后的合并以那条消息为引用（`quote`）发出，走被动回复。
- owner 发消息后 55 分钟内的发送都带 `quote`，走 QQ 被动回复窗口（60 分钟 / 4 条）；其余是主动消息，需要用户没关「主动消息」开关。

## 文件

- `$DSH_HOME/logs/im-push.jsonl`：每行一个事件，`ts` 是 epoch 毫秒。loaded / turn / send / result / retry / circuit / hold（reason=quiet|cooldown|circuit）/ digest / digest-dropped / truncated / budget / pause / resume / rollover / skip / hint / error；跟进任务：follow-create（ok|failed|script-syntax；failed 与 script-syntax 带 cause: caller|internal|input|limit|budget——前两者是插件要负责的，后三者是模型的调用或被配置的额度；ok 时带 proof: live|log：证明 owner 的证据是本实例亲眼看到的入站消息，还是回读会话日志）/ follow-drop（加载时丢弃的非法行）/ follow-check（outcome=failed 带 reason、failures、next；reason=skipped:budget|circuit|limit；零点 rollover 时每个任务一行 reason=day …）/ follow-wake（ok|failed|held）/ follow-report / follow-close / follow-cancel / follow-notice（job、outcome=send|hold|skip、failures；skip 带 reason）。skip 的 reason=notice-stale 是队列里的失败通知在发出前被丢，任务已恢复或已关闭；held-dropped 是合并队列满 25 条挤掉的条目，job 与 ts_of 指向被挤掉的那条。不含正文、openid、chat key。
- `$DSH_HOME/im-push/state.json`（0600，目录 0700）：当天主动推送计数（回复与命令答案不计）、最近 10 条、held、boundTo、circuitOpenAt、paused 任务 id、holder pid。损坏或被另一个活着的进程持有时拒绝加载并记 error，不猜预算。
- `$DSH_HOME/im-push/jobs.json`（0600）：跟进任务表。每个任务带：编号、状态（active / reported / closed）、origin（聊天 key、owner 那条消息的 key、时间、正文前 500 字）、watch、check（脚本路径和 args，或 model 型的问题）、everyMinutes、end、脚本输出基线、下次检查时间、任务会话 id、schedule id、连续失败次数 failures、连续脚本失败次数 checkFailures、failureNotified（这段连续失败已把通知交给门控）、failureStreak、最近一次脚本失败的时间与类型 lastFailure、结果和反馈的时间与消息 key。不含 openid。
- `$DSH_HOME/im-push/checks/`（0700）：检查脚本。

## 宿主侧留存

dsh-im 会把 bot 收发的每条消息明文写进 `~/.dsh/storages/im_messages.json`（保留 30 天），会话里的 agent 可用 `im_history` 读到。推送正文因此不只在本插件的 state 里，也在宿主的存储里；不想留下的内容不要让这个预设输出。

## 排障

日志在 `$DSH_HOME/logs/im-push.jsonl`，先看最后一行 `loaded`：它带 held 条数、熔断开关、被暂停的任务数。常用查询：

```sh
tail -1 ~/.dsh/logs/im-push.jsonl            # loaded：preset / identity / bound / held / circuit / pausedBudget / pausedCircuit / day
grep '"event":"skip"' ~/.dsh/logs/im-push.jsonl | tail -5   # 为什么没发：reason 字段
grep -E '"event":"(circuit|budget|pause|resume)"' ~/.dsh/logs/im-push.jsonl | tail -10
cat ~/.dsh/im-push/state.json | jq '{day, held: (.held|length), circuitOpenAt, paused}'
```

| 现象 | 看哪里 |
|---|---|
| 没有 `loaded` 行 | 插件没加载或 apply 被拒；报错在宿主日志与插件管理器里，不在本插件的 jsonl 里。常见原因：机器人访问范围不是「仅我」（`no dsh-im bot allows exactly one user`）、同一 bot 另有放行他人的规则（`no dsh-im bot admits only one user`）、DSH 版本低于 0.3.0-rc.4（engines 拒绝） |
| 一条都没发 | loaded 的 bound 是否 true；skip 的 reason：unbound / no-chat / quiet / budget / daily-limit（当天的主动推送额度已用完，回复不占） |
| 该来的没来 | turn 行的 reason（当天 token 与 turn 数）；pause 行（任务被暂停） |
| 发了但 QQ 没收到 | result 行 outcome：failed:refused（用户关了主动消息）/ failed:too-long / uncertain |
| 一直合并不发 | hold 行的 reason；digest-dropped 表示发失败已放回 |
| 任务一直没动静 | follow-check 行 outcome=failed 的 failures 与 next；follow-notice 行看通知发了、进了队列还是被跳过（skip 的 reason）；`/follow list` 的「已连续失败 n 次检查」 |

## 验证

`npm test`（tsc --noEmit、构建 lib、node --test，227 条；开发依赖只有 typescript 和 @types/node）。隔离宿主 e2e：

```sh
DSH_HOME=/tmp/im-push-home dsh web --patch spike/e2e.patch.yml --port 3139 --no-open
# ~15s 后看 /tmp/im-push-home/logs/im-push.jsonl 与 stub-sent.jsonl
```

spike/im-push-stub.ts 保留真实 ImService，只替换实例上的 chat/send，并发一条 owner 入站消息完成绑定。

走真实入站链路的 e2e（`npm run e2e:inbound`，scripts/e2e-inbound.mjs，约 20 分钟，会花模型的 token）：在隔离宿主（全新 DSH_HOME、`npm pack` 装本插件、`@deepseek-ai/dsh-im-bundle`）上挂真实的 `@deepseek-ai/cordis-plugin-im-adapter-qq`，baseUrl / tokenUrl 指向脚本自己起的假 QQ 平台（HTTP + WebSocket：HELLO / IDENTIFY / READY / C2C_MESSAGE_CREATE，REST 的 token、/gateway、/users/@me、/v2/users/<openid>/messages）。owner 的消息经真实 adapter → satori intake（ImIntake.receive）→ im/message 分派进 `im-push` 预设，出站全部经 ctx.im.send（im/before-send 照常运行）落到假平台被记录；ctx.im、分派器、adapter 都不是桩。不用 dsh-im-connector：它的 adapterConfig 不能把 baseUrl 指到假平台，所以准入规则（`im.sources.provide`，只认 owner）由脚本生成的小插件提供，形状与 connector 给的一样。分派会话自己的 turn 文本只有 output renderer 才会发布，已装的插件没有一个注册 renderer，所以脚本再生成一个小插件，经公开的 `ctx.im.outputs.register` 注册一个文本 renderer，准入规则的 dispatch 指向它（`output: e2e-text`）：分派会话回复的「.」于是真的被送到 `ctx.im.send`，`im/before-send` 在那里丢掉它。模型最后一轮写什么不受控（孤点、别的文本、空串都见过）：若它写了孤点，那份就是被丢的；若它什么都没写（`text === ''`），renderer 自己经同一个 `io.send` 发一个孤点做探针（每个宿主只探一次，只在这一种情况下探），场景 1 的丢弃行不押模型的最后一句。模型写了别的非空文本时不算孤点，相关行记 null（不判），不会把模型的文本算到插件头上。场景 4 里分派会话真回复一句时，renderer 的那份也丢（插件管着的会话由插件经门控发，只发一次），断言 owner 恰好收到一条。

断言：①「帮我盯 …，每 5 分钟查一次」follow-create 被接受且事件带 `proof: live`；每条失败的 follow-create 事件带 `cause`，`caller` / `internal` 是插件要负责的，`input` / `limit` / `budget` 是模型的调用或被配置的额度（插件侧失败算 plugin FAIL，模型侧算 precondition，整轮记 INCONCLUSIVE、exit 2），会话日志里分派会话的第一个 tool call 就是 `follow_create`，分派会话回复的孤点在 im/before-send 被丢弃（插件日志恰好一条 `send op=turn-text outcome=dropped`），owner 只收到一条回读（DESIGN-v3 §2.1 格式）；②检查输出在基线之后变空 → 不唤醒、不推；③输出变化 → 一次唤醒、一轮、一条「#n …」；④owner 回一句旧词表从不匹配的话（「都取消吧」）→ 分派会话调 follow_cancel 关任务（follow-cancel 事件 reason 以 by-model 开头）、owner 收到恰好一条回复（这一轮是 owner 要的，不受冷却门控）；④b owner 再建一次任务，然后发 `/follow stop all` → 插件自己关任务（follow-cancel 事件 reason `by-command`）、owner 收到恰好一条「已关闭 #n」、分派会话自此零轮（宿主停下后会话日志里也没有一条带 `/follow` 的用户消息：命令没到过模型）；⑤别的用户发同样的话建不了任务；⑥owner 发 `/help` → 回执里有 `\/follow — …` 一行、分派会话零轮（e2e 的 patch 给 `im-session-commands` 配了 passthrough `[compact, follow]`）。⑦owner 让模型盯一个不存在的文件（每 5 分钟查一次）→ 模型写的检查脚本读不到文件、驱动跑一遍退出码非零；回读只有一条，写「现在：第一次检查没跑成：脚本报错（退出码非零），会按间隔重试」；第二次失败在建任务 5 分钟后到，owner 收到恰好一条「#4 的检查连续 2 次没跑成（脚本报错（退出码非零）），先放慢重试。想换个查法回我一句，不想盯了发 /follow stop 4。」，没被冷却压住（e2e 不再覆盖 cooldownMinutes，生产默认 30 分钟在生效）；整段没有一条 follow-wake，建任务那一轮之后零模型轮、没有新会话；jobs.json 的 checkFailures 2、failureNotified true、下次检查在通知后 10 分钟；`/follow stop 4` 回恰好一条「跟进任务 #4 已关闭」，分派会话零轮。它证明的是：脚本失败不叫模型，通知走真实的门控和发送链并且免冷却。⑦b 是第一次检查成功、之后文件被删的任务：第一次回读的现在行是当时读到的内容（这次是「PRESENT v1: scenario 7b」），之后每次检查都失败，第 2 次失败在建任务 10.0 分钟后发一条同格式的通知（#3），jobs.json 的 failureStreak 1；同样零 follow-wake、零模型轮、没有新会话，`/follow stop 3` 回「跟进任务 #3 已关闭」一条、零分派轮。0.4.0 的 v4c 只有 ⑦：35 行、9 条出站（回读、推送、回复、回读、命令回复、/help 回复、失败任务的回读、失败通知、/follow stop 3 的回复），全部发给 owner，不看时间窗，晚到的重试或第二条推送在这里被判。0.4.1 的 7b2 加上 ⑦b：46 行、1373.3 秒、exit 0，12 条出站（回读 4、推送 1、「都取消吧」的回复 1、/help 回复 1、/follow 命令回复 3、失败通知 2），5 轮模型全来自 IM，全部发给 owner。套件把 dailyLimit 设成生产值 12：按现在的规则整场只有 3 条发送计数（场景 ③ 的推送和两条失败通知）；回读、owner 开的 turn 的结尾文本、/follow 与 /help 的回答不计数（旧规则会数 8 条）。表分两组：`plugin` 行是插件做了什么；`precondition` 行是模型写出的东西（检查脚本读 E2E home 下的文件、`sh -n`、单行 `cat`，文件清空后驱动自己跑一遍脚本、stdout 为空，场景 ⑦ 的脚本读 missing.txt、文件不存在时驱动跑一遍退出码非零，分派 turn 以孤点结尾，或模型没给文本、renderer 的探针给了孤点；模型第一次 follow_create 就被接受，没有因自己写错脚本被拒），`plugin` 行依赖它们。`plugin` 行失败才是 FAIL，退出 1；`plugin` 行全过而 `precondition` 行失败或没跑到时记 INCONCLUSIVE，退出 2：换模型、改话术、模型波动都会落到这里，重跑即可，它不说明插件坏了。驱动中途抛错（等超时、宿主没起来）记一条失败的 `plugin` 行，退出 1，不落 INCONCLUSIVE。每条断言打印一行证据，末尾先出表再写报告；每条退出路径（含 Ctrl-C、SIGHUP，退出 130；第二次信号不会截断清理）都停宿主、停网关、删 DSH_HOME。

```sh
ZAI_CODING_CN_API_KEY=… npm run e2e:inbound
# E2E_PORT=3141 E2E_GW_PORT=3142 E2E_HOME=/tmp/im-push-inbound-home E2E_KEEP=1 E2E_SKIP_CHECK=1
# E2E_NOTES=<path.md>  把断言表、每轮 token 用量（会话日志）、出站消息、REST 记录写成一份报告
```

key 只从启动它的环境来（`E2E_API_KEY_ENV` 可换名字），不落盘、不打印；shell 里没有时可以 `E2E_CREDENTIALS_FILE=<DSH 凭据文件>` 让驱动把 `refs:` 里那一条读进自己的环境（只在内存里）。检查脚本由模型写：驱动对它做两道门（`sh -n` 能解析；是单行 `cat`，输出即文件内容），过不了 `sh -n` 时场景 ②③ 跑不了，表里记 NOT RUN，整场按 INCONCLUSIVE 退出 2。清空文件后驱动用任务记录的解释器再跑一遍脚本：stdout 不为空（脚本自带状态文件时会这样）则场景 ② 的 `plugin` 行不判，整场同样 INCONCLUSIVE，不让「空输出不算变化」在没被执行的情况下空过。

## 发版

发版只走 `scripts/release.sh`，平时跑 `npm run release`：它把构建装进正在跑的 profile，`--verify` 证明宿主加载了这个构建。顺序：`lib/` 之外有未提交改动就拒绝启动（`uncommitted changes outside lib/: commit or remove them first`）；`npm test`；`lib/` 有改动就提交 `build: lib`；然后由 git 定步骤：`refs/tags/v<当前版本>` 指向 HEAD 就是这个构建已经 bump 过，这时逐文件比对包发出的每个文件（`npm pack --dry-run --json` 列出的 `lib/*.js`、`package.json`、README）与 profile 里安装的那份的 sha-256，相同就按日志报告（`already released x.y.z`，或还没 loaded 时提示重载）退出 0，不相同就把 tagged 的构建重装一遍、不再 bump；没有 tag 才走 `npm version`（提交 `chore(release): x.y.z`，打 tag `vx.y.z`；`v<下一版本>` 已存在、或版本号不是 `x.y.z`，都在提交前拒绝）；`npm pack` 到 `~/.cache/dsh-im-push/`（profile 的 package.json 和 lockfile 钉住这个路径，包要留着）后 `dsh plugin --profile web add` 装进 profile；再比对一次，写标记 `/tmp/dsh-im-push-release.json`（丢了重跑会重建）。

| 用法 | 做什么 |
|---|---|
| `scripts/release.sh` | 上面整条。`RELEASE_LEVEL` 选版本位：`patch`（默认）、`minor`、`major` |
| `RELEASE_DRY_RUN=1 scripts/release.sh` | 同样的检查，然后只打印计划（会 bump 到哪个版本、会装哪个包），不提交、不 bump、不安装、不写标记（`--verify` 也一样） |
| `scripts/release.sh --verify` | 等已安装构建的 `loaded` 日志行（最多 240 秒），再确认其后第一条 task-preset 事件 outcome=ok；通过打印 `installed version x.y.z is live` |

脚本做不了的一步是重载：装完后用 plugin_manager 把 include:im-push 先 false 再 true（工具会答 restart-required / unmanaged-plugin，以 `~/.dsh/logs/im-push.jsonl` 的 loaded 行为准），再跑 `scripts/release.sh --verify`。重跑是幂等的，每一步从 git 和 profile 的实际状态推出来，不记上一次跑到哪：tag 在 HEAD、profile 里是这份文件且 loaded 行比它的文件新，就打印 `already released x.y.z` 退出 0；`--verify` 失败后重跑会重新读日志，不会再要一次重载。`DSH_HOME`（默认 `~/.dsh`）、`DSH_PROFILE`（默认 `web`）、`RELEASE_MARKER` 可改默认值。

0.4.1 是修好的脚本第一次在真实 profile 上跑：`RELEASE_LEVEL=patch npm run release` 从 0.4.0 走到 0.4.1，先提交 a4acb66 build: lib，再提交 1f7485f chore(release): 0.4.1 并打 tag v0.4.1；tarball 落在 `~/.cache/dsh-im-push/dsh-im-push-0.4.1.tgz`，装进 profile 的 16 个文件与仓库相同，重载后 `--verify` 打印 installed version 0.4.1 is live（05:11:50 HKT）。`lib/` 跟着提交走：src 改了而 lib 没重建时，从 HEAD 导出的副本跑的是旧代码（0.4.0 的 39bd116 之后 lib 还是旧的计数，a4acb66 才补上）。
