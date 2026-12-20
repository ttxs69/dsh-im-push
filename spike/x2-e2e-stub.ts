// x2-e2e driver for the isolated host (DSH_HOME=/tmp/im-push-v2-home, port 3139). Keeps the real ImService,
// the real satori intake, the real im/message waterfall and the real dispatcher; only replaces im.send on the
// instance so pushes land in $DSH_HOME/x2-sent.jsonl instead of a platform. Owner messages are lines appended to
// $DSH_HOME/x2-inbound.txt; each is delivered as a satori frame from bot stub:1, chat user:owner, sender owner.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
export const name = 'x2-e2e-stub'
export const inject = ['im', 'satori']
export function apply(ctx: any) {
  const home = process.env.DSH_HOME as string
  const rec = (r: unknown) => { appendFileSync(home + '/x2-stub.jsonl', JSON.stringify({ ts: Date.now(), ...(r as object) }) + '\n') }
  const toText = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(toText).join('') : c && typeof c === 'object' ? (c.text ?? (c.children ? toText(c.children) : '')) : ''
  const im = ctx.im
  const orig = im.send
  im.send = async (k: string, content: any, options: any) => {
    rec({ event: 'send', key: k, op: options?.operationId, quote: options?.quote, text: toText(content) })
    return { status: 'confirmed' as const }
  }
  const off = im.sources.provide({ id: 'x2', bot: 'stub:1', writable: true, store: 'all', dispatch: { agentPreset: 'ptc', provider: 'zai-coding-cn', model: 'glm-5.4', cwd: home + '/wd' } })
  rec({ event: 'provided', sources: im.sources.list().map((s: any) => s.id) })
  const bot: any = { id: 'stub:1', selfId: 'stub:1', platform: 'stub', adapter: 'stub', sn: 0, sid: 'stub:1', status: 1, user: { id: 'stub:1', name: 'stub' }, hidden: false, error: undefined, internal: null, callbacks: { dispatchButton: async () => {}, dispatchSelect: async () => {}, dispatchCheck: async () => {} } }
  ctx.satori.bots.push(bot)
  ctx.effect(() => () => { const i = ctx.satori.bots.indexOf(bot); if (i >= 0) ctx.satori.bots.splice(i, 1) })
  const inbound = (text: string) => {
    const id = randomUUID()
    rec({ event: 'inbound', text, id })
    const frame: any = {
      type: 'message', bot, event: { id },
      message: { id, chat: { id: 'user:owner', type: 'direct' }, sender: { id: 'owner', name: 'owner' }, content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: text }, children: [] }] }, mentions: { self: false, all: false, users: [] }, time: Date.now(), referrer: undefined },
    }
    try {
      const r: any = ctx.parallel ? ctx.parallel(frame, 'satori/receive', frame) : ctx.emit('satori/receive', frame)
      Promise.resolve(r).then(() => rec({ event: 'received', id }), (e: any) => rec({ event: 'receive-error', id, error: String(e?.stack ?? e) + (e?.errors ? ' :: ' + e.errors.map((x: any) => String(x?.stack ?? x)).join(' || ') : '') }))
    } catch (e: any) { rec({ event: 'receive-error', id, error: String(e?.stack ?? e) + (e?.errors ? ' :: ' + e.errors.map((x: any) => String(x?.stack ?? x)).join(' || ') : '') }) }
  }
  mkdirSync(home + '/wd', { recursive: true })
  const inbox = home + '/x2-inbound.txt'
  let seen = 0
  const timer = setInterval(() => {
    if (!existsSync(inbox)) return
    const lines = readFileSync(inbox, 'utf8').split('\n').filter(Boolean)
    for (; seen < lines.length; seen++) inbound(lines[seen])
  }, 1000)
  timer.unref()
  const probe = () => {
    const loader: any = ctx.get('loader')
    let settled = false
    Promise.resolve(loader?.await?.()).then(() => { settled = true; rec({ event: 'loader', settled: true }) }, (e: any) => { settled = true; rec({ event: 'loader', settled: true, error: String(e) }) })
    setTimeout(() => { if (!settled) rec({ event: 'loader', settled: false }) }, 3000).unref()
    try { rec({ event: 'status', held: im.intake?.held, draining: im.intake?.draining?.size, keys: Object.keys(im.intake ?? {}).join(','), status: JSON.stringify(im.status()).slice(0, 100) }) } catch (e: any) { rec({ event: 'status', error: String(e) }) }
  }
  setTimeout(probe, 8000).unref()
  const lg: any = im.intake?.ctx?.logger
  for (const level of ['warn', 'error']) if (lg?.[level]) { const o = lg[level].bind(lg); lg[level] = (...a: any[]) => { rec({ event: 'intake-log', level, text: a.map((x) => String(x?.stack ?? x)).join(' ').slice(0, 800) }); return o(...a) } }
  const probeTimer = setInterval(() => { probe(); try { const before = im.intake?.draining?.size; im.intake?.pump?.(); rec({ event: 'pump', before, after: im.intake?.draining?.size }) } catch (e: any) { rec({ event: 'pump', error: String(e) }) } }, 20000)
  probeTimer.unref()
  ctx.effect(() => () => { clearInterval(timer); im.send = orig; off() })
}
