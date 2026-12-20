// Isolated-host harness for follow jobs: keeps the real ImService and replaces only chat/send at the instance.
// Owner asks to watch something, a ptc session is told to call follow_create, the check script changes, the owner
// answers "做了 1". Every step is recorded in $DSH_HOME/stub-sent.jsonl.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
export const name = 'follow-stub'
export const inject = ['schedule', 'sessionController', 'im']
export function apply(ctx: any) {
  const home = process.env.DSH_HOME as string
  const out = home + '/stub-sent.jsonl'
  const rec = (r: unknown) => { try { appendFileSync(out, JSON.stringify({ ts: Date.now(), ...r as object }) + '\n') } catch {} }
  const key = 'stub:1|user:owner'
  const im = ctx.im
  const orig = { chat: im.chat, send: im.send }
  im.chat = (k: string) => ({ key: k })
  im.send = async (k: string, content: any, options: any) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content)
    rec({ event: 'send', key: k, op: options?.operationId, quote: options?.quote, text })
    return { status: 'confirmed' as const }
  }
  const inbound = (text: string) => {
    const message = { key: `stub|user:owner|${randomUUID()}`, seq: 1, chat: { key, platform: 'qq', id: 'user:owner' }, sender: { id: 'owner', self: false, platform: 'qq' }, content: [{ type: 'text', text }], text, addressed: true, time: Date.now(), via: 'platform' }
    rec({ event: 'inbound', text, messageKey: message.key })
    ctx.emit('im/stored', message)
  }
  const checks = home + '/im-push/checks'
  mkdirSync(checks, { recursive: true, mode: 0o700 })
  const script = checks + '/check.sh'
  writeFileSync(script, '#!/bin/sh\necho v1\n', { mode: 0o700 })
  ctx.effect(() => () => { im.chat = orig.chat; im.send = orig.send; rec({ event: 'restored' }) })
  setTimeout(() => inbound('盯着构建有没有失败，有结果告诉我'), 1500)
  setTimeout(() => {
    ctx.schedule
      .create({
        title: 'follow e2e',
        prompt: '调用 follow_create 工具建一个跟进任务：watch 填「构建有没有失败」，check 填 {"kind":"script","path":"check.sh"}，everyMinutes 填 1，end 不填。建完后只回复两个字母：ok',
        timing: { kind: 'after', after_seconds: 5 },
        target: { kind: 'new', create: { agentPreset: 'ptc', cwd: home } },
      })
      .then((r: any) => rec({ event: 'created', id: r?.id ?? r }))
      .catch((e: any) => rec({ event: 'error', step: 'create', error: String(e?.message ?? e) }))
  }, 3000)
  setTimeout(() => { writeFileSync(script, '#!/bin/sh\necho "BUILD FAILED: 3 tests broken in package foo"\n', { mode: 0o700 }); rec({ event: 'script-changed', to: 'failed' }) }, 100_000)
  // Lines appended to $DSH_HOME/stub-inbound.txt by the operator are delivered as owner messages, so "做了 1"
  // can be sent after the report has landed instead of on a fixed timer.
  const inbox = home + '/stub-inbound.txt'
  let seen = 0
  const timer = setInterval(() => {
    if (!existsSync(inbox)) return
    const lines = readFileSync(inbox, 'utf8').split('\n').filter(Boolean)
    for (; seen < lines.length; seen++) inbound(lines[seen])
  }, 2000)
  timer.unref()
  ctx.effect(() => () => clearInterval(timer))
}
