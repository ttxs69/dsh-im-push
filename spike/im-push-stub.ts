// Isolated-host harness: keeps the real ImService, replaces only its transport (chat/send) at the instance,
// emits one inbound im/stored from the owner so the plugin binds, schedules one task, records sends.
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
export const name = 'im-push-stub'
export const inject = ['schedule', 'sessionController', 'im']
export function apply(ctx: any) {
  const out = process.env.DSH_HOME + '/stub-sent.jsonl'
  const rec = (r: unknown) => { try { appendFileSync(out, JSON.stringify({ ts: Date.now(), ...r as object }) + '\n') } catch {} }
  const im = ctx.im
  const orig = { chat: im.chat, send: im.send }
  im.chat = (key: string) => (key === 'stub|user:owner' ? { key } : undefined)
  im.send = async (key: string, content: any, options: any) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content)
    rec({ key, op: options?.operationId, text, stringContent: typeof content === 'string' })
    return { status: 'confirmed' as const }
  }
  rec({ patched: typeof orig.send })
  ctx.effect(() => () => { im.chat = orig.chat; im.send = orig.send; rec({ restored: true }) })
  setTimeout(() => {
    ctx.emit('im/stored', { key: `stub|user:owner|m${randomUUID()}`, seq: 1, chat: { key: 'stub|user:owner', platform: 'qq', id: 'user:owner' }, sender: { id: 'owner', self: false, platform: 'qq' }, content: [{ type: 'text', text: 'hi' }], text: 'hi', addressed: true, time: Date.now(), via: 'platform' })
    rec({ emittedInbound: true })
  }, 1000)
  setTimeout(() => {
    ctx.schedule
      .create({ title: 'im-push e2e', prompt: 'Reply with exactly this text and nothing else: HELLO-PUSH-1', timing: { kind: 'after', after_seconds: 8 }, target: { kind: 'new', create: { agentPreset: 'im-push' } } })
      .then((r: any) => rec({ created: r?.id ?? r }))
      .catch((e: any) => rec({ error: String(e?.message ?? e) }))
  }, 3000)
}
