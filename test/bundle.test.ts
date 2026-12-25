import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, waitForIdentity } from '../src/index.ts'

function run(t: { after(f: () => void): void }, config: Record<string, unknown>, sources: unknown) {
  const home = mkdtempSync(join(tmpdir(), 'im-push-bundle-'))
  // The caller needs the home for asserting that nothing was written to it.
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
  return { ctx, log, home, dispose: () => dispose?.() }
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

test('waits for the connector to publish its sources before adopting the owner', async (t) => {
  // In a real host the im connector provides admission rules from its own async start-up, after this plugin applies.
  const h = run(t, {}, [])
  let calls = 0
  h.ctx.im.status = () => ({ sources: calls++ < 3 ? [] : [{ bot: 'qq:9', users: ['owner9'] }] })
  const seam = await apply(h.ctx, {})
  assert.ok(seam && typeof seam.wake === 'function')
  assert.match(h.log().find((l) => l.event === 'loaded').reason, /identity=auto /)
  h.dispose()
})

test('ambiguous rules refuse at once; missing or unmatched rules refuse after the wait', async (t) => {
  const a = run(t, {}, [{ bot: 'qq:1', users: ['o1'] }, { bot: 'qq:2', users: ['o2'] }])
  assert.throws(() => apply(a.ctx, {}), /cannot tell whom to push to: 2 bots match.*set "bot"/)
  const b = run(t, {}, [])
  await assert.rejects(Promise.resolve(apply(b.ctx, {})), /no dsh-im bot allows exactly one user/)
  const c = run(t, {}, [{ bot: 'qq:1', users: ['o1'] }])
  const cid = await waitForIdentity(c.ctx, { bot: 'qq:3' }, 'seed', 120)
  assert.ok('error' in cid)
  assert.match(cid.error, /no dsh-im bot with a single allowed user matches/)
  // A host whose im service has no status() yet (older host) behaves like an empty status.
  const d = run(t, {}, [])
  delete (d.ctx.im as any).status
  const did = await waitForIdentity(d.ctx, {}, 'seed', 120)
  assert.ok('error' in did)
  assert.match(did.error, /no dsh-im bot allows exactly one user/)
})

test('stops waiting when the plugin is dropped mid-wait', async (t) => {
  const h = run(t, {}, [])
  let calls = 0
  h.ctx.im.status = () => ({ sources: calls++ < 100 ? [] : [{ bot: 'qq:9', users: ['owner9'] }] })
  const pending = apply(h.ctx, {})
  const home = h.home
  // The host disables or reloads this plugin while the connector has not published anything yet.
  h.dispose()
  const outcome = await pending
  assert.equal(outcome, undefined, 'nothing is booted')
  assert.equal(existsSync(join(home, 'logs')), false, 'no log directory is ever created')
})

test('reports the latest error when no source ever shows up', async (t) => {
  const h = run(t, {}, [])
  h.ctx.im.status = () => ({ sources: [{ bot: 'qq:1', users: ['o1'] }] })
  const id = await waitForIdentity(h.ctx, { bot: 'qq:2' }, 'seed', 120)
  assert.ok('error' in id)
  assert.match(id.error, /no dsh-im bot with a single allowed user matches \(config: bot=qq:2\)/)
})

test('disabled stays a no-op even without an identity', (t) => {
  const h = run(t, {}, [])
  assert.equal(apply(h.ctx, { enabled: false }), undefined)
})

test('auto identity picks the bot whose every rule names the same single owner', (t) => {
  const h = run(t, {}, [
    { bot: 'qq:1', users: ['o1'] },
    // Same bot, a second rule that admits anyone: the first rule's user is not proven to be the only person admitted.
    { bot: 'qq:1' },
    { bot: 'qq:2', users: ['o2'] },
    { bot: 'qq:3', users: ['o3'] },
  ])
  // qq:1 is excluded, qq:2 and qq:3 remain: nothing can be chosen.
  assert.throws(() => apply(h.ctx, {}), /cannot tell whom to push to: 2 bots match.*set "bot"/)
  // Naming one of the clean bots picks its owner.
  const h2 = run(t, {}, [{ bot: 'qq:1', users: ['o1'] }, { bot: 'qq:1' }, { bot: 'qq:2', users: ['o2'] }])
  apply(h2.ctx, { bot: 'qq:2' })
  assert.match(h2.log().find((l) => l.event === 'loaded').reason, /identity=auto /)
  h2.dispose()
})