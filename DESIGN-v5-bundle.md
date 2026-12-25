# DESIGN v5: dsh-im-push 作为可分享的 bundle

状态：实现完成，待审查与干净宿主验证。基线 0.4.1（d9e28a8），目标版本 0.5.0。

## 1. 目标与非目标

目标：另一个 DSH 用户通过 Plugin Manager / `dsh plugin add dsh-im-push` 装一个包，就有：
- 两个预设行（`im-push`、`im-push-task`，后者带 `dsh-im-push/task-preset`）和插件行 `im-push`；
- 插件行不需要手写 config：`preset` 默认 `im-push`，`bot` 与 `ownerOpenId` 从 `ctx.im.status().sources` 里「唯一且 allowlist 只有一个人」的 source 自动解析；
- Plugin Manager 里能看到标题、说明、图标；README 有安装与验证步骤。

非目标：自动创建机器人 / 改 dsh-im 的 connector；替用户决定 allowlist；替用户发版到 npm（无凭据，见 §8）；插件的多用户共享（一个插件实例仍只服务一个 owner）。

## 2. 为什么 (v0.4.1 的安装门槛)

0.4.1 只有 Host 入口，没有 bundle patch。新用户要：自己往 profile 的 `cordis.patch.yml` 写三行（两个 preset + 一行插件），并把 `bot`（`<platform>:<appId>`，不是 connector 存储里的 `bot-…`）和 32 位 `ownerOpenId` 手填进 config。`preset` 也是必填，手写错一个 id 插件就不加载。

## 3. bundle 内容

`package.json`：`exports` 加 `./icon`、`./locale/en.json`、`./locale/zh.json`、`./cordis.patch.yml`；`files` 加这些文件和 `LICENSE`；`dsh.bundle.patch = ./cordis.patch.yml`；`private` 去掉，`license: MIT`。

`cordis.patch.yml` 是 `- insert:` 三行，和 0.4.1 生产手写行同形状：
- `preset-im-push`：`@deepseek-ai/dsh-agent-preset`，id `im-push`，order 3，plugins：time-context、tool-registry-native（allow 9 个：follow_create / follow_list / follow_cancel / follow_report / im_send / im_reply / im_send_file / im_history / im_read）。
- `preset-im-push-task`：id `im-push-task`，order 3，plugins：time-context、tool-registry-native（allow 只有 follow_report）、`dsh-im-push/task-preset`。
- `im-push`：name `dsh-im-push`，inject [im, schedule, tools]，无 config。

`locale/en.json`、`locale/zh.json` 只写 meta.title 与 meta.description；无 detail（Plugin Manager 会用 bundle 目录里的 README）。
`icon.svg` 64×64 自绘（蓝渐变圆角方块 + 白气泡 + 向下箭头）。

## 4. 身份解析

`resolveIdentity(raw, status)`（src/config.ts）：
1. `bot` 与 `ownerOpenId` 都非空 → 原样采用，`auto: false`，不调用 `status()`。
2. 否则读 `ctx.im.status().sources`（读不到就当空）。只保留 `users` 长度恰为 1 的 source；若用户给了其中一个字段，按它过滤。
3. 剩下的 source 里 bot 与 user 各恰好一种 → `auto: true`，取这一对。
4. 否则报错并说清缺什么：没有单人白名单的 bot / 匹配到 N 个 bot 要设 `bot` / 匹配到 N 个 user 要设 `ownerOpenId`。错误串前缀 `im-push: cannot tell whom to push to:`，`apply` 时抛出。

`preset` 缺省用 `im-push`；给了但不是非空字符串仍报错（`im-push: config "preset" must not be blank; omit it to use the bundled preset`）。`enabled: false` 在身份解析之前直接返回。
loaded 事件 reason 带 `identity=auto|config`。

为什么只自动取「users 恰 1 人」：自动取到多人或空 allowlist（任何人）会把 owner 的推送发给别人或变成谁都能触发；多候选时要人明确选。显式配置永远优先，保持 0.4.1 行为不变。

## 5. 安装与验证

`dsh plugin --profile web add dsh-im-push`（或 tgz）。前提：profile 里有 dsh-im bundle 且已建好一个白名单只有自己的机器人（否则 `im` 服务/单人 source 不存在，插件 apply 报错并说明）。
装完 `~/.dsh/logs/im-push.jsonl` 的 loaded 行应含 `identity=auto`（或显式 config 时 `config`）。
要覆盖默认：profile `cordis.patch.yml` 写 `- id: im-push` + `config: {bot, ownerOpenId, quietHours, dailyLimit}`（patch 的 config 整块替换，不深合并，未写的用 DEFAULTS）。

## 6. 失败模式

- 没有 `im` 服务（没装 dsh-im bundle）：inject 不满足，插件不加载（Cordis 行为）。
- 有 im 但没有单人白名单 source：apply 抛 `cannot tell whom to push to: …`，插件失败但不影响其他插件；配好或显式配置后重新启用即可。
- 多 bot / 多 user 匹配：抛错，不猜。
- 从 0.4.1 手写配置升级到 0.5.0 bundle：0.4.1 的三行手写行与 bundle 的三行 id 相同，直接装会产生重复 id。升级前先从 profile `cordis.patch.yml` 删掉那三行。

## 7. 验证

- 单测：test/config.test.ts（身份解析）、test/bundle.test.ts（apply 走 resolveIdentity）。`npm test` 223 通过。
- 干净宿主：隔离 `DSH_HOME` → `dsh plugin --profile web add <tgz>` → `--dump-config` 看到三行由 bundle 带出 → 无 source 时 loaded 失败原因 → 放一个假的单人 im source（或假 `im_connector.json`）后 loaded `identity=auto`。见后续验证记录。

## 8. 未验证 / 风险

- `ctx.im.status().sources` 在 apply 那一刻是否已经有 connector 的 source：connector 在 `[Service.init]` 里 provide，和本插件 apply 的先后取决于 cordis 调度。干净宿主实测才算数；若为空，需改成懒解析或在 source 出现后重试。
- npm 发布：`npm whoami` 401，不能 `npm publish`。`gh` 已登录 ttxs69；是否公开到 GitHub / 换 npm token 由用户决定。
- Plugin Manager 的自动表单（settings）对空 config 的展示未验证。
