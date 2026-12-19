// Spike v2: create a schedule task that opens a new session with preset "im-push", then observe its events.
import { appendFileSync } from 'node:fs'

export const name = 'im-push-spike'
export const inject = ['sessions', 'schedule']

type Ev = { type: string; seq?: number; time?: number; data?: any }

const LOG = process.env.IM_PUSH_SPIKE_LOG ?? '/tmp/im-push-spike.jsonl'
function log(rec: Record<string, unknown>) {
  appendFileSync(LOG, JSON.stringify(rec, (_k, v) => (typeof v === 'string' && v.length > 300 ? v.slice(0, 300) + '…' : v)) + '\n')
}

export function apply(ctx: any) {
  log({ t: 'boot', at: new Date().toISOString(), hasSchedule: !!ctx.schedule })
  ctx.on('agent/created', (_agent: any, payload: any) => {
    log({ t: 'agent/created', payloadKeys: Object.keys(payload ?? {}) })
  })
  ctx.on('session/event', (session: any, event: Ev) => {
    const d = event.data ?? {}
    const base = { id: session?.id, seq: event.seq, turn: d?.turn, preset: session?.header?.agentPreset, origin: session?.header?.origin, parent: session?.header?.parentSession }
    switch (event.type) {
      case 'turn/start':
        log({ ...base, t: 'turn/start', header: session?.header })
        break
      case 'user/message':
        if (d?.source?.kind === 'user' || d?.source?.kind === 'schedule') log({ ...base, t: 'user/message', source: d?.source, text: (d?.content ?? []).map((x: any) => x?.text).join('|').slice(0, 200) })
        break
      case 'assistant/message': {
        const c = d?.message?.content
        const text = Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => x?.text).join('') : ''
        log({ ...base, t: 'assistant/message', step: d.step, interrupted: d.interrupted, textLen: text.length, text: text.slice(0, 200), usage: d.usage })
        break
      }
      case 'turn/end':
        log({ ...base, t: 'turn/end', reason: d.reason })
        break
    }
  })
  const keepAlive = setInterval(() => {}, 1000)
  ctx.effect(() => () => clearInterval(keepAlive))
  if (!ctx.schedule) return
  ;(async () => {
    try {
      const r = await ctx.schedule.create({
        title: 'im-push spike',
        prompt: 'Reply with exactly the word PONG and nothing else.',
        timing: { kind: 'after', after_seconds: 8 },
        target: { kind: 'new', create: { agentPreset: 'im-push' } },
      })
      log({ t: 'schedule/create', result: r })
    } catch (e: any) {
      log({ t: 'schedule/create-error', message: String(e?.message ?? e), stack: String(e?.stack).slice(0, 400) })
    }
  })()
}
