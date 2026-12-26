# PROGRESS
- 2026-12-26：0.5.0 的 release 资产通过 e2e-inbound，46/46 行、exit 0、23 分钟（笔记 /Users/sarace/dev/research/personal-agent/notes/e2-inbound-release-0.5.0.md）。12-25 那次 FAIL 没有复现，同一包同一 key 重跑即过；当时的宿主日志没留下，原因未查明。生产 0.5.0 已于 12-25 17:01 loaded（identity=config）。
- 2026-12-25：bundle 0.5.0 身份解析时序修复（248f064）：apply 在「no dsh-im bot …」错误时轮询 status() 最多 3 秒等 connector 发布 source，隔离宿主日志 loaded identity=auto。225 测试。
- 2026-12-25：bundle 化（0.5.0，未发版）：dsh.bundle.patch + cordis.patch.yml 三行 + locale/icon/MIT；preset 默认 im-push；bot/ownerOpenId 缺省时从唯一单人 allowlist 的 im source 自动解析（resolveIdentity），多候选报错。227 测试通过；设计 DESIGN-v5-bundle.md；待审查与干净宿主验证。
- 2026-12-23：0.4.1 发版（a4acb66 build: lib、1f7485f chore(release): 0.4.1、tag v0.4.1，05:11:50 HKT loaded），修好的 release 脚本第一次真实 profile 实跑（0.4.0→0.4.1，tarball 在 ~/.cache，16 个文件与仓库比对相同）。0.4.0 tag 里的 lib 是旧的：39bd116 的计数修复没有随 lib 提交，从 HEAD 导出跑的是旧计数，a4acb66 补上。e2e 7b2 46/46 exit 0（1373.3 s）：场景 7 首次检查失败、7b 第一次成功后失败，都是 2 次失败一条通知、零 follow-wake、零模型轮，/follow stop n 一条回复；dailyLimit 12 下计数 3 条，旧规则 8 条。r9-count 审查 61bdb58.. 无 Blocker/Major，M1–M8 进 TODO。事故：04:12:18 f8-release-fix 把环境变量赋值写反，remove 打到了真实 profile，04:13:17 用 file:/tmp/dsh-im-push-0.4.0.tgz 装回；12 个依赖、41 个 config 名可解析，之后无异常，6 个 node_modules 目录的差异未查明。
- 2026-12-23：日上限只数主动推送（69ba8fa 测试、39bd116 修复）。e2e 7b 在默认 dailyLimit 6 下，owner 与 bot 的六次往来（回读与回复都计数）用完当天额度，follow-check skipped:limit、失败通知发不出、到零点前没有检查。deliver 加 requested（owner 消息开的 turn 的结尾、建任务的回读），不计 day.count，冷却照常锚；gate 的 send 决策带 requested，index 传下去。为什么：日上限是给主动推送的，gate 早已放行这些回复，计数却照样扣；与 owner 聊天不该停掉监控。单测 210 → 216。已随 0.4.1 发版（1f7485f）。
- 2026-12-23：DESIGN-v4 实现与审查修复，0.4.0 发版（4b535a8，tag v0.4.0；scripts/release.sh 以 RELEASE_LEVEL=minor 发出，生产 02:56 HKT loaded）。检查脚本失败不再唤醒任务会话，连续 2 次失败起每段连续失败发一条通知给 owner，走同一道门控，不受冷却压制（e2e 发现建任务的回读锚住冷却，通知要等 30 分钟）；修 r6 审查的 M-1（队列满挤掉通知后这段失败再也不通知）、m-1 到 m-3 和隐私、honesty 两条，单测 201 → 210。为什么：生产任务 7、8 的脚本连续超时，唤醒只换来道歉或沉默，白花 2,253 和 2,993 token。提交：379fa99 实现；审查修复 abffe66、d7501ba、ab0b6b3、f1fe7fa、50c7a85，测试 ca918a3、33e9809、aae3d45、e1799b8、e00819d；冷却豁免 85eaac3（测试 50cf5ed）；e2e 场景 7 7315096、404a48f；发版脚本 3e28421、5cb802d；文档 02592bb、e0ed71c、24a6315、38d380d、9ae8bfa；发版 0f2a13d、4b535a8。e2e 两次：v4b 33/35（两行失败是场景自身的缺陷，404a48f 修），v4c 35/35 exit 0，生产默认冷却 30 在生效。细节见 EVENTS 同日。
- 2026-12-22：0.3.10 的 cause 判类 e2e 25 pass / 0 fail exit 0（notes/e2-inbound-cause.md）；0.3.11（95c68bd）按 r5 审查把 failed 默认 cause 改 internal、ACTIVE_MAX 记 limit、非 ArgError 异常记 internal 事件，189 测试，生产 00:38:05 loaded。
- 2026-12-22：e2e 的判定改按 cause 字段（0.3.10，3e8c305、4eb894c）。help5（0787ebb）25 pass / 0 fail exit 0（notes/e2-inbound-help5.md）：建任务只回一条、空输出不唤醒、变化推 #1、自然语言关闭、/follow stop all 零轮、/help 含 /follow 且零轮、非 owner 建不了。

- 2026-12-22：真实入站 e2e（scripts/e2e-inbound.mjs，真实 adapter-qq + 假 QQ 网关 + 真实 ctx.im）跑到可判定。help3（d89fcce）24 pass / 0 fail，exit 0：孤点探针证实 im/before-send 丢弃；场景 6 `/help` 回执含 `/follow — …` 且分派零轮。help4 唯一失败是模型第一次 follow_create 写了没有 shebang 的脚本被拒（脚本首行必须是指向绝对路径的解释器）、重试 ok proof=live：把「第一次就被接受」归 precondition，plugin 行改为「被接受且 proof=live，且没有因 owner 证明失败被拒」，其余行全过（含场景 2/3/4/4b/5/6、6 条出站全给 owner、wire 0 条 /follow 进模型）。为什么：模型波动不该算插件 FAIL；caller 证明失败仍算 FAIL。
- 2026-12-21：`/help` 列出 `/follow`（0.3.9，766f586）。插件把 follow 注册进 ctx.commands 并随卸载注销；生产 profile 的 im-session-commands passthrough 加 follow（备份 cordis.patch.yml.bak-20261221-2305-help）。为什么：help() 只列 passthrough 里的注册命令，/follow 之前只被插件自己的 im/message 监听处理，/help 看不见它；IM 零模型路径不变。e2e 场景 6 在隔离宿主验证。
- 2026-12-21（提交「refactor: drop the owner word list」）：删掉 owner 文本词表（parseFeedback、im/message 拦截、feedbackAck），follow_cancel 加 feedback done|useless 与 all，回读末句「不想盯了直接说」，owner 自己消息开的 turn 免冷却。为什么：见 EVENTS 同日；单测 172 → 167，e2e 场景 4 改说「都取消吧」。e2e-inbound（E2E_PORT=3146，经 E2E_CREDENTIALS_FILE 取 key）19/19 PASS，exit 0；第一次跑查出 owner 收到两条同样的回复（renderer 一份、插件一份），修为插件所管会话的 turn 文本只有插件一个发送者（见 EVENTS 同日）。
- 2026-12-21：v3 实现审查（safety B1/M1、conform、taste）修复 8 项，分 8 个提交：task-preset 在 agent scope 盖掉 dsh-cua / file-reference 的两段；taskPreset 存在性校验与回退；pendingWake 先存后建调度；反馈正则；回读文案；预算耗尽通知；follow_report 未送达结束本轮；文档清理与 lib 重建。细节见 EVENTS 同日条目。
- 2026-12-21：唤醒轮次结算改为「沉默即成功」（follow-wake silent），失败只剩 tool-rejected / no-output；修掉每 5 分钟重复唤醒的模型开销。deliver 同 op 至多两次尝试、到达一次由测试钉住。
- 2026-12-20：v2 实现 0.2.0（3a7bd27）。模型用 follow_create 一次交上盯什么、检查方式、通知规则；follow_report 引用规则才推；建任务即发首报。设计 DESIGN-v2.md 经十路审查修订（a30bf02）；实现分三模块（fb8a644、06f0205、e67319f、803ad08）；实现审查第一批 Blocker 1 / Major 14 由 bf59214 修，验证 x1/x3 的 Major 8 由 3a7bd27 修。133 测试；隔离宿主闭环证据见 EVENTS。
- 2026-12-20：生产闭环验证完成（0.1.10，b73d14b）。建任务、变化唤醒、带编号推送、「做了 n」拦截四步都有真实 QQ 事件为证。
- 2026-12-20：0.1.7（6f68a98）唤醒提示带上脚本输出。为什么：真实推送证明模型在任务会话里重跑脚本会读到空结果（会话读不到 ~/dev），汇报与事实相反。90 测试；生产热重载 14:07:35，等下一次变化复验。
- 2026-12-20：0.1.5（071efe0）「做了 n」不进分派会话。im/message 瀑布头部加监听，回执送达才 handled。为什么：之前每条反馈都让分派会话多跑一轮约 2 万 token，还会再回一句。三路审查 Major 6 全修，90 测试；生产热重载 13:54:32，真实反馈待验证。
- 2026-12-20：审查修订第 6 组（工具描述与输出）。follow_create 描述补 follow vs schedule_create、checks 路径、model 花费、everyMinutes 建议；follow_list 中文本地时区、下次检查、失败次数、计时器状态。第 7 组文档收尾；TODO 记下四条不做的及理由。
- 2026-12-20：审查修订第 5 组（反馈）。「做了 n」对 active 任务也生效；编号错误有带引用的回复；回执走 deliver。为什么：k3 指出 active 任务无法用反馈关闭、回执绕过门控。

- 2026-12-20：审查修订第 4 组（脚本环境）。检查脚本只拿 PATH/HOME/LANG；README 写明 checks 目录的信任边界。顺手完成第 7 组文档：inject 示例补 tools、jobs.json 与事件清单、删空的「## 验证」、每次唤醒留一条已结束任务。为什么：k1 指出脚本会继承宿主全部环境变量（含 API key）。

- 2026-12-20：审查修订第 3 组（调用者）。follow_create 只认 owner IM 分派会话；active 上限 20；everyMinutes 按类型设下限；脚本可执行性与 args 边界；loadJobs 逐行校验并记 follow-drop。为什么：k3 指出任意 Web 会话或子代理都能借 owner 的 IM 消息建任务并推到 owner。

- 2026-12-20：审查修订第 2 组（预算与退避）。tick 开头看预算/熔断；脚本连续失败指数退避；唤醒失败也退避；until 到期在无变化和 reported 下关闭；不叠加唤醒；disposed 后不再 schedule.create；预算扫描不再每天一次。为什么：这些是 k2 里会让任务卡死或反复烧模型的三条路径。

- 2026-12-20：审查修订第 1 组（状态）。Job 只在推送成功时 reported；只有唤醒轮才算 Job 轮次；任务结束推「已停止盯」。为什么：三份审查都指出 skip 后任务卡死和 holder 轮误推，这两条在隔离宿主里就发生过（「#1 。」）。

- 2026-12-20：跟进任务隔离验证通过（建任务 → 脚本变化唤醒 → 推送「#1 」→「做了 1」关闭）。为什么现在做：五步代码只有单测，真实宿主暴露了三个假 ctx 测不出的问题（inject tools、全角句号、早到定时器不重挂），都已修并补测试。

- 2026-12-20 0.1.1：生产 profile 真实验证通过。05:59 静默期内一轮被 hold（quiet），06:00 去掉静默期并预置 boundTo 后，digest 与第二轮文本各发一条，宿主回执 confirmed。为什么现在做：隔离宿主没有 bot，发送路径只能在这里验。
- 2026-12-20 170f34a：审查批 2a（j01/j02/j03）Minor 全部落地：holder pid 校验、tmp 残留权限、日志 0600 + redact、unbound hint、retry gate、list 翻页、untracked-turn。为什么：这些是「现在没漏」而非「漏不了」的项，补齐后审查 2b 才能只看新问题。
- 2026-12-20 bf12127：j02/j03 Major 落地：boundTo 绑定到收件人 key、paid 轮不丢、token 按 step 取 max、pauseAll 认 new_once 与 session 目标、熔断/预算暂停可恢复。为什么：布尔 bound 改配置后失效；attempt 与 message 同 step 双计会高估。
- 2026-12-20 fb097c3：实现第一版 + 38 测试 + 隔离宿主 e2e 通过（HELLO-PUSH-1 confirmed）。
