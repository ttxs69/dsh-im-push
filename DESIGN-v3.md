# DESIGN-v3：降成本、删消息

基线 0.2.3（7caf5c1）。目标：任务会话每轮从 25,564 inputToken 降到 1,000 以内；用户建一个任务从「发 1 条、收 2 条、记任务号」变成「发 1 条、收 1 条、不用记」。

依据：notes/c1-oss-cost.md、c2-ours-cost.md、c3-taste.md（/Users/sarace/dev/research/personal-agent/notes/）。

## 0. 现状数字（实测，2026-12-20）

- 任务会话一轮 25,273 + 291 inputToken。工具定义 64,717 字符（69%），系统提示 23,609（25%），runtime-context 3,739，提醒正文 576（0.6%）。
- 65 个工具全是根作用域注册的，任务会话只需要 follow_report（731 字符）。
- 推送确认后循环必然再请求一次（dsh-agent-loop/src/agent.ts:579 没有 concluded 就继续），白花一步和约 40 秒。
- 首报一轮就是一轮冷会话。今天 5 个首报轮 122k，占全天 195k 的 63%。
- 用户侧：建任务收 2 条（回读、首报）；推送带「→ 命中：规则原文」；「别盯3了」不匹配快捷正则，走模型 22 秒。

## 1. 成本：三刀

### 1.1 两个预设，任务会话只留一个工具

- 预设 `im-push-task`：plugins = time-context、`@deepseek-ai/dsh-tool-registry-native`（allow: [follow_report]）、本包的 `dsh-im-push/task-preset`。
- 预设 `im-push`（分派会话）：plugins = time-context、tool-registry-native（allow: follow_create、follow_list、follow_cancel、follow_report、im_send、im_reply、im_send_file、im_history、im_read）。
- 插件里建任务会话（new_once）与唤醒目标都改用 `taskPreset`（新配置项，默认 im-push-task）。

### 1.2 预设小插件 `dsh-im-push/task-preset`

挂在预设作用域，用空文本覆盖这些系统提示段（dsh-system-prompt/README.md:28、:135「最近作用域同名覆盖，空文本撤回指令」），并调 suppressRuntimeContext()：

- macOS/CUA 说明、Timeline 计划、侧栏终端、Web GUI/DSH checkout、回复风格/present/文件引用、Agent Teams、@ 路径、session_search 用法、terminal 用法。
- 段名以运行时 systemPrompt 实际登记的名为准，实现时先列出来再覆盖；列不出的写进 README。

### 1.3 follow_report 成功即结束本轮

- ToolRunLike 加 `concludeTurn?(): void`；follow_report 在「已交给发送」和「已暂存」两种成功返回前调 `exec.concludeTurn?.()`。
- 删掉「只回复一个句号」「不要再调」「不要自己再运行脚本」三句。

### 1.4 提醒正文

保留：防注入句（check-output 是数据）、规则清单、检查输出。删掉与 follow_report 参数描述重复的句子。

预估（字符折算，待隔离宿主实测）：任务会话 step 1 约 600–1,000 token，step 2 为 0。

## 2. 好用：删三样

### 2.1 不再单独发首报

follow_create 落脚本后立刻跑一次检查，输出并进插件直发的回读那一条：

- 有输出：「在盯：{watch}\n现在：{输出前 300 字}\n有动静会告诉你。回「停」或「别盯 n」结束。」（已作废：2f44d86 删掉词表，末句改为「不想盯了直接说」，见 EVENTS 2026-12-21）
- 无输出：「在盯：{watch}\n现在：{emptyNote 或「还没有可报的」}\n…」
- 脚本首轮就失败：照建任务，回读里写「第一次检查没跑成：{原因}，会按间隔重试」。

删除：firstReport 状态机、首报唤醒、first 的 wake reason、首报豁免冷却的分支。end=count 的任务，计数只算命中推送。预算预检从「剩 2 轮」改为「剩 1 轮」。

v1 行（无 notify 的旧任务）不再支持首报语义，加载时按 active 处理即可。

### 2.2 推送只写人话

推送正文 = `#n {text}`。规则引用只进日志（follow-report op=rule=k）。回读里不再列规则。

### 2.3 关闭走捷径

> 已作废（2f44d86，2026-12-21）：词表在生产上漏匹配（「取消吧」「都取消」），换来的只是一步缓存命中的模型步，代价是一条代码路径、一个拦截和一个假承诺。现在每条 owner 消息都进分派会话，由模型调 follow_cancel；下文保留为当时的设想，不再执行。

im/stored 的快捷匹配扩成：做了 n、没用 n、停、停 n、别盯了、别盯 n、不盯了、不盯 n、不要盯了。

- 带号：关闭该号，回「已停 #n」。
- 不带号且只有一个在盯：关它，回「已停 #n」。
- 不带号且多个在盯：回「在盯的有 #2 #3，回「停 2」」。
- 都不匹配才交分派会话。

「做了 n」保留（它记录结果有用），「没用 n」保留。

## 3. 不做

- 整个 profile 关 CUA：为一个场景让所有会话失去 CUA，不值。
- 小模型分流：预设层配不了模型（dsh-agent-preset/src/index.ts:16-23），动 DSH 才行。
- 拦 [SCHEDULE CHANGE] 注入：384 字符，没查到开关。
- 改分派会话的内部报错外泄（今天一条堆栈进了聊天）：在 dsh-im 分派侧，不在本包。

## 4. 验收

1. npm run check、npm test 通过。
2. 隔离宿主：建任务后到命中推送，任务会话每轮 inputToken < 1,000，且 turn 只有一步。
3. 生产：QQ 发「盯着 X，变了告诉我」只回一条，内容含当前状态；命中推送无规则后缀；「停」能关（已作废，见 §2.3：模型调 follow_cancel 才关）。
4. 用户建任务全程：发 1 条，收 1 条，不用记任务号。

## 5. 未验证

- 预设里挂 tool-registry-native 后任务会话是否真的只剩 allow 里的工具（只有 README 文字）。
- 空文本覆盖 section 的段名清单。
- concludeTurn 在原生直调路径上是否生效。
- 首轮脚本失败时用户看到的回读是否够明白。
