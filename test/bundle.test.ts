import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../src/index.ts'

function run(t: { after(f: () => void): void }, config: Record<string, unknown>, sources: unknown) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-bundle-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  let dispose: (() => void) | undefined
  const ctx: any = {
    im: {
      chat: () => undefined,
      send: async () => ({ status: 'confirmed' }),
      status: () => ({ sources }),
    },
    get: () => undefined,
    tools: { register: () => () => {} },
    on: () => () => {},
    effect: (b: () => () => void) => {
      dispose = b()
      return dispose
    },
    config,
  }
  const log = () =>
    readFileSync(join(home, 'logs', 'im-push.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
  return { ctx, log, dispose: () => dispose?.() }
}

test('bundle defaults: empty config loads and adopts the one single-user bot', (t) => {
  const h = run(t, {}, [{ bot: 'qq:1', users: ['a', 'b'] }, { bot: 'lark:2', users: [] }, { bot: 'qq:9', users: ['owner9'] }])
  apply(h.ctx, {})
  const loaded = h.log().find((l) => l.event === 'loaded')
  assert.ok(loaded, 'loaded event written')
  assert.match(loaded.reason, /preset=im-push /)
  assert.match(loaded.reason, /identity=auto /)
  h.dispose()
})

test('explicit identity skips status and is reported as config', (t) => {
  const h = run(t, {}, [{ bot: 'qq:9', users: ['owner9'] }])
  h.ctx.im.status = () => {
    throw new Error('status must not be consulted when both values are configured')
  }
  apply(h.ctx, { bot: 'stub:1', ownerOpenId: 'owner' })
  assert.match(h.log().find((l) => l.event === 'loaded').reason, /identity=config /)
  h.dispose()
})

test('ambiguous or empty admission rules refuse to load', (t) => {
  const a = run(t, {}, [{ bot: 'qq:1', users: ['o1'] }, { bot: 'qq:2', users: ['o2'] }])
  assert.throws(() => apply(a.ctx, {}), /cannot tell whom to push to: 2 bots match.*set "bot"/)
  const b = run(t, {}, [])
  assert.throws(() => apply(b.ctx, {}), /no dsh-im bot allows exactly one user/)
  const c = run(t, {}, [{ bot: 'qq:1', users: ['o1'] }])
  assert.throws(() => apply(c.ctx, { bot: 'qq:3' }), /no dsh-im bot with a single allowed user matches/)
  // A host whose im service has no status() yet (older host) behaves like an empty status.
  const d = run(t, {}, [])
  delete (d.ctx.im as any).status
  assert.throws(() => apply(d.ctx, {}), /no dsh-im bot allows exactly one user/)
})

test('disabled stays a no-op even without an identity', (t) => {
  const h = run(t, {}, [])
  assert.equal(apply(h.ctx, { enabled: false }), undefined)
})
