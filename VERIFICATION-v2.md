# 0.2.2 验证记录

日期 2026-12-20。生产宿主 18:43:31 热重载到 0.2.2（d90bae4），`~/.dsh/logs/im-push.jsonl` 的 loaded 行为证。

## 单测与类型检查

`npm run check` 与 `npm test`：138 通过。覆盖建任务参数校验、首报、规则引用、201–600 字截断（句末、逗号、硬切、代理对）、预算与熔断对任务会话生效、脚本失败退避、until、在途不叠加、调用者限制。

## 生产已验（Job 3）

| 步骤 | 时间 | 证据（im-push.jsonl） |
|---|---|---|
| 一句话建任务 | 18:17:33 | follow-create outcome=ok job=3，session-e6c8f2ad… |
| 建任务即回读 | 18:17:33 | send op=follow-create:3:… chars=140 |
| 首报唤醒 | 18:17:33 | follow-wake reason=first outcome=first 1/3 |
| 首报发出 | 18:17:52 | 前两次 rejected text-too-long，第三次 follow-report chars=137 outcome=send |
| 首报一轮开销 | 18:18:00 | turn completed:25519t，day 169629/200000t turns 11/12 |
| 输出没变就不叫模型 | 18:32:44 | 检查跑了，无 follow-wake，无 send |
| 自然语言关闭 | 18:36:10 | follow-cancel job=3 reason=by-model，18:36:19 回「已关闭 #3」 |

## 未验

- 命中规则后的真实推送。Job 3 的脚本把本地与远端 main 共用一个状态文件，我改状态文件后输出没变，所以没触发。指引已在 0.2.2 改成各自比较各自回写，但没有新任务证明模型照做。
- 拒收、限额、超长、预算暂停：只有单测。

## 下一步

明天预算重置后建一个会真变化的任务（例如盯某仓库的远端 main），从另一台机器推一个提交，看是否收到带规则引用的推送。