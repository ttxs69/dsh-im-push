# PROGRESS

- 2026-12-20 0.1.1：生产 profile 真实验证通过。05:59 静默期内一轮被 hold（quiet），06:00 去掉静默期并预置 boundTo 后，digest 与第二轮文本各发一条，宿主回执 confirmed。为什么现在做：隔离宿主没有 bot，发送路径只能在这里验。
- 2026-12-20 170f34a：审查批 2a（j01/j02/j03）Minor 全部落地：holder pid 校验、tmp 残留权限、日志 0600 + redact、unbound hint、retry gate、list 翻页、untracked-turn。为什么：这些是「现在没漏」而非「漏不了」的项，补齐后审查 2b 才能只看新问题。
- 2026-12-20 bf12127：j02/j03 Major 落地：boundTo 绑定到收件人 key、paid 轮不丢、token 按 step 取 max、pauseAll 认 new_once 与 session 目标、熔断/预算暂停可恢复。为什么：布尔 bound 改配置后失效；attempt 与 message 同 step 双计会高估。
- 2026-12-20 fb097c3：实现第一版 + 38 测试 + 隔离宿主 e2e 通过（HELLO-PUSH-1 confirmed）。
