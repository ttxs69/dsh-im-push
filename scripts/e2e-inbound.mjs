#!/usr/bin/env node
// The REAL inbound path, end to end on an isolated host: the owner's message enters through the real
// @deepseek-ai/cordis-plugin-im-adapter-qq (gateway WebSocket + REST) from a fake QQ gateway the driver runs on
// E2E_GW_PORT, goes through the real satori intake (dsh-im ImIntake.receive), the real im/message waterfall and
// dispatcher into the im-push preset, and every outbound message leaves through ctx.im.send (im/before-send runs)
// to the fake gateway's REST endpoint, where the driver records it.
//
// Not stubbed: ctx.im, the intake, the dispatcher, im/before-send, the adapter. Stubbed: the QQ platform (a local
// HTTP + RFC 6455 server that speaks HELLO / IDENTIFY / READY / DISPATCH / HEARTBEAT and answers the REST routes the
// adapter calls). The real dsh-im-connector is not used: its adapterConfig cannot point baseUrl / tokenUrl at a fake
// (platform.ts adapterConfig), so the adapter is mounted as a patch row and the admission rule is provided by a tiny
// generated plugin with the same shape the connector gives im.sources.provide.
//
// Scenarios (each prints one evidence line, the table at the end is the verdict):
//   1. owner asks 「帮我盯 …，每 5 分钟查一次」 → follow-create accepted, proven by the live IM record (proof=live);
//      a script the model got wrong is a precondition, not a plugin failure. exactly ONE outbound message (the read-back
//      of DESIGN-v3 §2.1): the dispatch session's lone-dot turn text reaches im/before-send and is dropped there. follow_create is the session's first tool call (session log).
//   2. the check output goes empty after the first run → no follow-wake, no turn (lastCheckReason=same).
//   3. the check output changes → follow-wake → one turn → one outbound 「#n …」 push.
//   4. the owner answers 「都取消吧」 (no word list ever had it) → the dispatch session closes the job through follow_cancel, one reply.
//   4b. the owner asks for the job again, then sends `/follow stop all` → the plugin's im/message listener answers before the
//      dispatcher: follow-cancel reason by-command, one reply 「已关闭 #n」, ZERO dispatch turns since that message.
//   5. the same request from another user → no job (the admission rule names the owner only).
//   6. `/help` lists `/follow`, at no model turn.
//   7. a job on a file that never exists → the read-back says 第一次检查没跑成; the 2nd failed check is ONE notice to the owner
//      (连续 2 次没跑成 … /follow stop n) that the production cooldown (30 min; the suite sets none) does not hold; no follow-wake,
//      no turn, the next check backed off; `/follow stop n` closes it with one reply 「跟进任务 #n 已关闭」. A check script that
//      hides the error (`|| true`) is a precondition row; the plugin rows behind it are not run.
//   7b. a job whose FIRST check succeeds (the file exists; the normal read-back) and whose script fails only after the driver
//      removes the file: a LATER failed check wakes nothing (no follow-wake, no turn, no new session — 0.3.11 woke the model once
//      here), the 2nd failed check is ONE notice naming the failure kind, jobs.json has checkFailures 2 / failureStreak 1, and
//      `/follow stop n` closes it. Its job is created before 7's and stopped after it: both alive at once, every count keyed by #n.
//      The suite sets dailyLimit 12 (the production value). Under the current rule only unsolicited pushes count (3 here: the push of
//      scenario 3 and the two failure notices); the default 6 would fit too. It did not under the old rule, which also counted the
//      read-backs and the replies to the owner (8): the notices were skipped as daily-limit and the timer slept until midnight.
//   Last: the whole run published exactly twelve messages, all to the owner (fake gateway REST, no time window).
//
// Steps: npm run check → npm pack → fresh DSH_HOME → dsh plugin add <bundle> <tarball> → one patch (deploy
// fragments, the real QQ adapter row pointed at the fake gateway, the admission-rule plugin, im-push, the provider)
// → fake gateway → dsh web on E2E_PORT → scenarios → table → host and gateway stopped, DSH_HOME deleted.
//
// A dispatch session's own turn text is published only by an IM output renderer, and no installed plugin registers one. So
// the driver generates a second tiny plugin that registers a text renderer through ctx.im.outputs (the public registry), and
// the admission rule names it as the source's dispatch output. The dispatch turn's text is thereby really offered to
// ctx.im.send, where im/before-send runs.
//
// Verdict: the table has `plugin` rows (what the plugin did) and `precondition` rows (what the model wrote, which the plugin
// rows depend on). A failing plugin row exits 1. When every plugin row passed but a precondition row failed or was not run,
// the run is INCONCLUSIVE and exits 2: it says nothing about the plugin, rerun it. A fatal error (a wait that timed out,
// a host that did not start) is recorded as a failed plugin row and exits 1. Ctrl-C cleans up and exits 130.
//
// Needs the provider key in this process's environment (ZAI_CODING_CN_API_KEY, or E2E_API_KEY_ENV's name). It
// reaches the host through the environment only: never written to disk, never printed. A shell that lacks it may
// point E2E_CREDENTIALS_FILE at a DSH credentials file: the driver reads the `refs:` entry into its own environment
// (memory only) and nothing else. Nothing leaves the machine:
// the adapter's baseUrl / tokenUrl are the fake gateway, so no request goes to api.sgroup.qq.com.
//
//   ZAI_CODING_CN_API_KEY=… node scripts/e2e-inbound.mjs
//   E2E_PORT=3141 E2E_GW_PORT=3142 E2E_HOME=/tmp/im-push-inbound-home E2E_KEEP=1 E2E_SKIP_CHECK=1 \
//   E2E_NOTES=/Users/sarace/dev/research/personal-agent/notes/e2-inbound-run.md

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOME = process.env.E2E_HOME ?? '/tmp/im-push-inbound-home'
const PORT = Number(process.env.E2E_PORT ?? 3141)
const GW_PORT = Number(process.env.E2E_GW_PORT ?? 3142)
const PROVIDER = process.env.E2E_PROVIDER ?? 'zai-coding-cn'
const MODEL = process.env.E2E_MODEL ?? 'glm-5.4'
const KEY_ENV = process.env.E2E_API_KEY_ENV ?? 'ZAI_CODING_CN_API_KEY'
const NOTES = process.env.E2E_NOTES ?? '/Users/sarace/dev/research/personal-agent/notes/e2-inbound-run.md'
const KEEP = process.env.E2E_KEEP === '1'
const SKIP_CHECK = process.env.E2E_SKIP_CHECK === '1'
// E2E_INSTALL=link installs the repo path (whatever lib/ holds now) instead of packing it: harness debugging only.
const LINK = process.env.E2E_INSTALL === 'link'
// E2E_TARBALL=<path.tgz> installs an existing npm pack tarball (a build that was green earlier) instead of packing.
const TARBALL = process.env.E2E_TARBALL
const IM_BUNDLE = process.env.E2E_IM_BUNDLE ?? '@deepseek-ai/dsh-im-bundle@0.3.0-rc.4'
// The fake application. The adapter's bot id is `qq:${APP_ID}`; the owner's chat is `user:${OWNER}`.
const APP_ID = 'e2e-app'
const BOT_ID = `qq:${APP_ID}`
const OWNER = 'owner-o'
const STRANGER = 'stranger-o'
const GW_BASE = `http://127.0.0.1:${GW_PORT}/`
const E2E = join(HOME, 'e2e')
// What the job's check reads: the driver changes this file between checks, never the script's bytes.
const VALUE = join(E2E, 'value.txt')
const VALUE_BASE = 'baseline v1'
const VALUE_CHANGED = 'CHANGED v2: build failed in package foo'
/** The test renderer's log: one record per turn it was offered, with what the send answered. */
const OUTPUT_LOG = join(E2E, 'turn-text.jsonl')
const PLUGIN_LOG = join(HOME, 'logs', 'im-push.jsonl')
const JOBS_FILE = join(HOME, 'im-push', 'jobs.json')
const T0 = Date.now()
const driverLog = []
/** One row per assertion: { scenario, group, assertion, evidence, pass }. group is plugin or precondition; pass null: not run. */
const rows = []

const log = (step, msg) => {
  const line = `[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${step}: ${msg}`
  console.log(line)
  driverLog.push(line)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readText = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const readJsonl = (p) => readText(p).split('\n').flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
/** Record one assertion of a group (plugin or precondition). A failed or skipped one is printed at once; the verdict comes at the end. */
function check(scenario, group, assertion, pass, evidence) {
  const state = pass === null ? null : Boolean(pass)
  rows.push({ scenario, group, assertion, pass: state, evidence })
  log(state === null ? 'not run' : state ? 'pass' : 'FAIL', `[${scenario}/${group}] ${assertion} — ${evidence}`)
  return state
}

/** Poll until fn returns a truthy value; throws otherwise. */
async function waitFor(fn, { timeoutMs, label, everyMs = 1000 }) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    let last
    try { last = await fn() } catch (e) { last = undefined; log('wait', `${label}: probe error ${e?.message ?? e}`) }
    if (last) return last
    await sleep(everyMs)
  }
  throw new Error(`timeout after ${timeoutMs / 1000}s waiting for ${label}`)
}

function portFree(port) {
  return new Promise((r) => {
    const s = createServer()
    s.once('error', () => r(false))
    s.listen(port, '127.0.0.1', () => s.close(() => r(true)))
  })
}
const httpStatus = (port) => new Promise((r) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => { res.resume(); r(res.statusCode ?? 0) })
  req.on('error', () => r(0))
})

function run(cmd, args, { cwd = ROOT, env = process.env } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}\n${(r.stdout + r.stderr).slice(-3000)}`)
  return r
}

/** A deploy/ fragment without comments and blank lines: the insert list's entries (4-space indented), verbatim. */
const fragment = (file) => {
  const lines = readText(join(ROOT, 'deploy', file)).split('\n').filter((l) => !l.startsWith('#') && l.trim() !== '')
  if (lines[0]?.trim() !== '- insert:') throw new Error(`deploy/${file} does not start with - insert:`)
  const body = lines.slice(1).join('\n')
  if (!body.trim()) throw new Error(`deploy/${file} has no entries`)
  return body
}

// ---------------------------------------------------------------------------------------------------------------------
// The fake QQ platform: the REST routes the adapter calls plus one gateway WebSocket (RFC 6455, text frames only).

const GW = {
  server: null,
  socket: null, // the live gateway connection
  seq: 0,
  ready: false,
  identifies: 0,
  resumes: 0,
  heartbeats: 0,
  inbound: 0,
  /** Every REST request: { ts, method, path, auth, body }. */
  rest: [],
  /** Every message the host published through the adapter: { ts, kind, openid, body }. */
  sends: [],
}

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const readBody = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => { s += c }); req.on('end', () => r(s)) })

/** One unmasked server frame (text or control). */
function wsSend(conn, op, payload = '') {
  if (!conn || conn.destroyed) return
  const data = Buffer.from(payload)
  const head = data.length < 126 ? Buffer.from([0x80 | op, data.length]) : Buffer.concat([Buffer.from([0x80 | op, 126]), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(data.length); return b })()])
  conn.write(Buffer.concat([head, data]))
}
const wsJson = (conn, frame) => wsSend(conn, 0x1, JSON.stringify(frame))

/** Every complete frame in the buffer (client frames are masked per RFC 6455); leaves the partial tail in place. */
function wsFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk])
  const out = []
  for (;;) {
    const b = state.buf
    if (b.length < 2) break
    const op = b[0] & 0x0f
    const masked = (b[1] & 0x80) !== 0
    let len = b[1] & 0x7f
    let off = 2
    if (len === 126) { if (b.length < 4) break; len = b.readUInt16BE(2); off = 4 }
    else if (len === 127) { if (b.length < 10) break; len = Number(b.readBigUInt64BE(2)); off = 10 }
    if (masked) off += 4
    if (b.length < off + len) break
    const payload = Buffer.from(b.subarray(off, off + len))
    if (masked) { const mask = b.subarray(off - 4, off); for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3] }
    state.buf = b.subarray(off + len)
    out.push({ op, payload })
  }
  return out
}

function gwReady(conn) {
  GW.seq += 1
  wsJson(conn, { op: 0, s: GW.seq, id: 'ready-1', t: 'READY', d: { session_id: 'sess-e2e-1', user: { id: 'e2e-bot', username: 'e2e-bot', bot: true } } })
  GW.ready = true
  log('gateway', `READY sent after ${GW.identifies} IDENTIFY / ${GW.resumes} RESUME`)
}

function gwFrame(conn, { op, payload }) {
  if (op === 0x8) { wsSend(conn, 0x8); conn.end(); if (GW.socket === conn) { GW.socket = null; GW.ready = false } return }
  if (op === 0x9) { wsSend(conn, 0xA, payload); return }
  if (op !== 0x1) return
  let frame
  try { frame = JSON.parse(payload.toString('utf8')) } catch { return }
  if (frame.op === 2) {
    GW.identifies += 1
    log('gateway', `IDENTIFY token=${String(frame.d?.token ?? '').replace(/[A-Za-z0-9_-]{8,}/g, '…')} intents=${frame.d?.intents} shard=${JSON.stringify(frame.d?.shard)}`)
    gwReady(conn)
  } else if (frame.op === 6) {
    GW.resumes += 1
    wsJson(conn, { op: 0, s: GW.seq, t: 'RESUMED', d: {} })
    if (!GW.ready) gwReady(conn)
  } else if (frame.op === 1) {
    GW.heartbeats += 1
    wsJson(conn, { op: 11, d: null })
  } else log('gateway', `unexpected client op ${frame.op}`)
}

/** One C2C message from a platform user, delivered as a DISPATCH on the live gateway connection. */
function deliver(openid, text) {
  if (!GW.socket) throw new Error('the adapter has no gateway connection')
  GW.inbound += 1
  GW.seq += 1
  const frame = { op: 0, s: GW.seq, id: `evt-${GW.inbound}`, t: 'C2C_MESSAGE_CREATE', d: { id: `msg-in-${GW.inbound}`, author: { id: openid, user_openid: openid, username: openid }, content: text, user_openid: openid, timestamp: Date.now() } }
  wsJson(GW.socket, frame)
  log('gateway', `delivered ${openid}: ${JSON.stringify(text).slice(0, 80)} (evt-${GW.inbound})`)
  return `evt-${GW.inbound}`
}

async function startGateway() {
  if (!(await portFree(GW_PORT))) throw new Error(`port ${GW_PORT} is busy`)
  GW.server = http.createServer(async (req, res) => {
    const url = new URL(req.url, GW_BASE)
    const body = await readBody(req)
    const auth = req.headers.authorization ?? ''
    const path = url.pathname
    const rec = (extra = {}) => GW.rest.push({ ts: Date.now(), method: req.method, path, auth: auth ? 'QQBot …' : '', body, ...extra })
    if (req.method === 'POST' && path === '/app/getAppAccessToken') { rec(); return json(res, 200, { access_token: 'e2e-access-token', expires_in: '7200' }) }
    if (req.method === 'GET' && path === '/gateway') { rec(); return json(res, 200, { url: `ws://127.0.0.1:${GW_PORT}/ws` }) }
    if (req.method === 'GET' && path === '/users/@me') { rec(); return json(res, 200, { id: 'e2e-bot', username: 'e2e-bot', union_openid: 'union-e2e-bot', avatar: '' }) }
    const m = /^\/v2\/(users|groups)\/([^/]+)\/messages$/.exec(path)
    if (m && req.method === 'POST') {
      let parsed = {}
      try { parsed = JSON.parse(body) } catch {}
      const openid = decodeURIComponent(m[2])
      GW.sends.push({ ts: Date.now(), kind: m[1], openid, body: parsed, auth })
      const id = `ROBOT-${GW.sends.length}`
      rec({ id })
      log('gateway', `REST send #${GW.sends.length} to ${m[1]}:${openid} msg_type=${parsed.msg_type} msg_id=${parsed.msg_id ?? '-'} seq=${parsed.msg_seq ?? '-'}`)
      return json(res, 200, { id, timestamp: new Date().toISOString() })
    }
    if (m && req.method === 'DELETE') { rec(); return json(res, 200, {}) }
    rec({ unknown: true })
    json(res, 404, { code: 404, message: 'e2e gateway: unknown route' })
  })
  GW.server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.setNoDelay(true)
    const conn = socket
    const state = { buf: Buffer.alloc(0) }
    GW.socket = conn
    log('gateway', 'gateway socket opened')
    socket.on('error', (e) => log('gateway', `socket error ${e.message}`))
    socket.on('close', () => { log('gateway', 'gateway socket closed'); if (GW.socket === conn) { GW.socket = null; GW.ready = false } })
    socket.on('data', (chunk) => { for (const f of wsFrames(state, chunk)) gwFrame(conn, f) })
    wsJson(conn, { op: 10, d: { heartbeat_interval: 20000 } })
  })
  await new Promise((r) => GW.server.listen(GW_PORT, '127.0.0.1', r))
  log('gateway', `fake QQ platform listening on ${GW_BASE} (gateway ws://127.0.0.1:${GW_PORT}/ws)`)
}

function stopGateway() {
  if (GW.socket) { try { wsSend(GW.socket, 0x8); GW.socket.destroy() } catch {} }
  if (GW.server) { GW.server.closeAllConnections?.(); GW.server.close() }
  log('cleanup', `gateway stopped: ${GW.rest.length} REST requests, ${GW.sends.length} published messages, ${GW.identifies} IDENTIFY, ${GW.heartbeats} heartbeats`)
}

/** The text of an outbound body: QQ text mode carries `content`; markdown carries `markdown`. */
const bodyText = (s) => typeof s.body?.content === 'string' ? s.body.content : s.body?.markdown ? JSON.stringify(s.body.markdown) : JSON.stringify(s.body)
const sid = (id) => String(id).replace(/^session-/, '').slice(0, 8)
const sendsTo = (openid, since = 0, until = Infinity) => GW.sends.filter((s) => s.kind === 'users' && s.openid === openid && s.ts >= since && s.ts < until)
// The outbound messages of one job: every text a job produces names it as #n (「#n」 in the read-back, "#n 的检查" in a notice,
// "#n 已关闭" in a reply), so two jobs alive at once (scenarios 7 and 7b) can be counted apart.
const forJob = (list, job) => list.filter((o) => new RegExp(`#${job}(?!\\d)`).test(bodyText(o)))

// ---------------------------------------------------------------------------------------------------------------------
// The admission rule, with the shape the connector gives im.sources.provide (dsh-im-connector sourceOf): the bot, the
// owner as the only admitted user, writable, stored, dispatched to the im-push preset. It does not touch im.send.
const DISPATCH = { agentPreset: 'im-push', provider: PROVIDER, model: MODEL, output: 'e2e-text' }
const SOURCE = `import { mkdirSync } from 'node:fs'
export const name = 'e2e-qq-source'
export const inject = ['im']
const DISPATCH = __DISPATCH__
const BOT = __BOT__
const OWNER = __OWNER__
export function apply(ctx) {
  const home = process.env.DSH_HOME
  mkdirSync(home + '/wd', { recursive: true })
  const off = ctx.im.sources.provide({ id: 'e2e-qq', bot: BOT, users: [OWNER], writable: true, store: 'all', dispatch: { ...DISPATCH, cwd: home + '/wd' } })
  ctx.effect(() => () => off())
}
`.replace('__DISPATCH__', JSON.stringify(DISPATCH)).replace('__BOT__', JSON.stringify(BOT_ID)).replace('__OWNER__', JSON.stringify(OWNER))

// The test renderer, registered through the public registry (ctx.im.outputs.register). At the end of a turn it offers the turn's
// text to ctx.im.send, exactly where im/before-send runs, and records both the text and the answer.
const OUTPUT_PLUGIN = `import { appendFileSync } from 'node:fs'
export const name = 'e2e-text-output'
export const inject = ['im']
const LOG = __LOG__
export function apply(ctx) {
  let probed = false
  const off = ctx.im.outputs.register({
    id: 'e2e-text',
    begin(activity, io) {
      let settled = false
      return {
        update() {},
        async end(a) {
          if (settled) return
          settled = true
          const text = a.segments.filter((s) => s.kind === 'text').map((s) => s.text).join('').trim()
          const record = (extra) => appendFileSync(LOG, JSON.stringify({ ts: Date.now(), session: a.session.sessionId, turn: a.turn, ...extra }) + '\\n')
          record({ offered: text })
          const result = text ? await io.send(text) : { status: 'skipped' }
          record({ sent: text, status: result.status, dropped: result.dropped === true })
          // The model's last text varies (a lone dot on some runs, nothing on others). To exercise the drop without
          // depending on it: when the model offered no text at all, this renderer offers one lone dot through the
          // same io.send. One probe per host, decided on the first turn that ends here.
          if (!probed) {
            probed = true
            if (text === '') {
              const dot = await io.send('.')
              record({ probe: '.', status: dot.status, dropped: dot.dropped === true })
            }
          }
        },
      }
    },
  })
  ctx.effect(() => () => off())
}
`.replace('__LOG__', JSON.stringify(OUTPUT_LOG))

function writePatch() {
  return [
    '# generated by scripts/e2e-inbound.mjs — isolated host only',
    // New entries go under one `insert:` list (top-level `- id:` only patches entries that already exist).
    '- insert:',
    fragment('im-push.patch.yml'),
    fragment('im-push-task.patch.yml'),
    '    - id: e2e-qq-adapter',
    "      name: '@deepseek-ai/cordis-plugin-im-adapter-qq'",
    '      isolate:',
    '        http: im',
    '      config:',
    `        appId: ${APP_ID}`,
    '        secret: e2e-secret',
    `        baseUrl: ${GW_BASE}`,
    `        tokenUrl: ${GW_BASE}app/getAppAccessToken`,
    '        markdown: false',
    '        keyboard: false',
    '        stream: false',
    '    - id: e2e-qq-source',
    `      name: ${JSON.stringify(join(HOME, 'e2e-qq-source.mjs'))}`,
    '      inject: [im]',
    '    - id: e2e-text-output',
    `      name: ${JSON.stringify(join(HOME, 'e2e-text-output.mjs'))}`,
    '      inject: [im]',
    '    - id: im-push',
    "      name: 'dsh-im-push'",
    '      inject: [im, schedule, tools]',
    '      config:',
    `        bot: '${BOT_ID}'`,
    `        ownerOpenId: ${OWNER}`,
    '        preset: im-push',
    '        taskPreset: im-push-task',
    // The production value (~/.dsh/profiles/web/cordis.patch.yml); the suite mirrors production. Counted sends in this run, 3, all
    // unsolicited: the push of scenario 3 and the two failure notices (7 and 7b go out cooldown-free but not requested). Read-backs,
    // the end text of owner-triggered turns and the /follow, /help replies spend none of the limit (deliver.ts: only an unsolicited
    // push counts). The old rule counted the first six sends before the notices (read-back, push, cancel reply, read-back, two more
    // read-backs): at the default 6 the gate skipped both notices as daily-limit and the timer slept until midnight.
    '        dailyLimit: 12',
    '        timeZone: Asia/Hong_Kong',
    '',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    `      ${PROVIDER}:`,
    '        models:',
    `          - id: ${MODEL}`,
    `            name: ${MODEL}`,
    '            contextWindow: 1000000',
    '            maxTokens: 131072',
    '            input:',
    '              - text',
    `        apiKeyEnv: ${KEY_ENV}`,
    '- id: agent-default-model',
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    `    provider: ${PROVIDER}`,
    `    model: ${MODEL}`,
  ].join('\n')
}

function preflight() {
  if (!process.env[KEY_ENV]) throw new Error(`${KEY_ENV} is not set; the isolated host takes the provider key from the launching environment`)
  if (SKIP_CHECK || LINK) log('preflight', 'npm run check skipped')
  else {
    const r = spawnSync('npm', ['run', 'check'], { cwd: ROOT, encoding: 'utf8' })
    log('preflight', `npm run check exited ${r.status}`)
    if (r.status !== 0) throw new Error(`npm run check exited ${r.status}; the workspace does not compile yet\n${(r.stdout + r.stderr).slice(-2000)}`)
  }
  return portFree(PORT).then((free) => {
    if (!free) throw new Error(`port ${PORT} is busy`)
    rmSync(HOME, { recursive: true, force: true })
    mkdirSync(E2E, { recursive: true })
    writeFileSync(VALUE, VALUE_BASE + '\n')
    const pkg = join(HOME, 'pkg')
    mkdirSync(pkg)
    let target = ROOT
    if (TARBALL) log('preflight', `E2E_TARBALL: installing ${TARBALL}`)
    else if (!LINK) {
      run('npm', ['pack', '--pack-destination', pkg])
      const tgz = readdirSync(pkg).find((f) => f.endsWith('.tgz'))
      if (!tgz) throw new Error('npm pack produced no tarball')
      log('preflight', `tarball ${tgz}`)
      target = TARBALL ?? join(pkg, tgz)
    } else log('preflight', 'E2E_INSTALL=link: installing the repo path, not a tarball')
    const env = { ...process.env, DSH_HOME: HOME }
    const add = run('dsh', ['plugin', '--profile', 'web', 'add', IM_BUNDLE, target], { env })
    log('preflight', (add.stdout + add.stderr).trim().split('\n').slice(-3).join(' | '))
    applyLocalImPatch()
  })
}

// Production's @deepseek-ai/dsh-im 0.3.0-rc.4 carries a local patch (not in the registry copy): parseCommand
// sees through the message/p containers the QQ adapter emits, so a plain QQ text message gets a message.command.
// Without it /help and /follow only reach the text fallback. The isolated profile gets the same patch so the
// e2e exercises the same intake the user does.
function applyLocalImPatch() {
  const libFile = join(HOME, 'profiles', 'web', 'node_modules', '@deepseek-ai', 'dsh-im', 'lib', 'index.js')
  const before = readFileSync(libFile, 'utf8')
  const callSite = 'const children = flattenBlocks(content.children);'
  if (!before.includes(callSite)) {
    const sig = 'function parseCommand(content, selfId) {\n\tconst children = content.children;'
    if (!before.includes(sig)) throw new Error('dsh-im lib/index.js no longer matches the parseCommand shape the local flattenBlocks patch expects')
    const after = before.replace(sig, 'function flattenBlocks(children) {\n\treturn children.flatMap((child) => child.type === "message" || child.type === "p" ? flattenBlocks(child.children) : [child]);\n}\nfunction parseCommand(content, selfId) {\n\tconst children = flattenBlocks(content.children);')
    if (!after.includes(callSite)) throw new Error('local dsh-im patch did not apply')
    // Sibling + rename: writeFileSync could write through a pnpm hardlink into the shared store.
    writeFileSync(libFile + '.im-push-patch.tmp', after)
    renameSync(libFile + '.im-push-patch.tmp', libFile)
    log('preflight', 'dsh-im local flattenBlocks patch applied to the isolated profile (same as production)')
  } else log('preflight', 'dsh-im local flattenBlocks patch already present')
  // Production's copy was hand-patched in place and nothing re-applies it on install. Say so loudly when it is gone:
  // the e2e would otherwise stay green on a patch production no longer has.
  const prodFile = join(homedir(), '.dsh', 'profiles', 'web', 'node_modules', '@deepseek-ai', 'dsh-im', 'lib', 'index.js')
  try {
    if (!readFileSync(prodFile, 'utf8').includes(callSite)) log('preflight', 'WARNING: production dsh-im no longer carries the flattenBlocks patch; /help and slash commands in QQ rely on it')
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e // unreadable is not the same as absent
    /* no production install on this machine: only the isolated copy is checked */
  }
}

function startHost() {
  writeFileSync(join(HOME, 'e2e-qq-source.mjs'), SOURCE)
  writeFileSync(join(HOME, 'e2e-text-output.mjs'), OUTPUT_PLUGIN)
  const patch = join(HOME, 'e2e.patch.yml')
  writeFileSync(patch, writePatch())
  // The --patch overlay is applied before bundle layers: a top-level `- id: im-session-commands` there
  // cannot reach the bundle's entry (probed 2026-12-21; the dump still showed only `compact`). The
  // profile's own cordis.patch.yml is applied after every bundle layer, so the passthrough lives there.
  writeFileSync(join(HOME, 'profiles', 'web', 'cordis.patch.yml'), [
    '# generated by scripts/e2e-inbound.mjs — isolated profile only',
    '- id: im-session-commands',
    '  config:',
    '    passthrough: [compact, follow]',
    '',
  ].join('\n'))
  const env = { ...process.env, DSH_HOME: HOME }
  const composed = run('dsh', ['--patch', patch, '--profile', 'web', '--dump-config'], { env }).stdout
  for (const needle of ['im-push-task', 'agent-default-model', 'im-adapter-qq', 'e2e-qq-source', 'e2e-text-output', 'follow_report', `baseUrl: ${GW_BASE}`]) if (!composed.includes(needle)) throw new Error(`composed config lacks ${needle}`)
  if (/api\.sgroup\.qq\.com|bots\.qq\.com/.test(composed)) throw new Error('composed config names the production QQ platform')
  if (!/id: im-session-commands[\s\S]{0,240}?\n\s+- follow\b/.test(composed)) throw new Error('composed config does not pass follow through im-session-commands')
  log('host', `composed config ${composed.length} chars, ${composed.split('\n').length} lines`)
  const logFd = openSync(join(HOME, 'host.log'), 'w')
  const child = spawn('dsh', ['web', '--patch', patch, '--port', String(PORT), '--no-open'], { cwd: HOME, env, stdio: ['ignore', logFd, logFd] })
  host = { child, exit: null, stopped: false }
  child.on('exit', (code, signal) => { host.exit = { code, signal } })
  return host
}

/** Stop the host and wait for its port. Logs and returns when the port stays busy: the cleanup that follows goes on. */
async function stopHost() {
  if (!host || host.stopped) return
  host.stopped = true
  if (!host.exit) {
    host.child.kill('SIGTERM')
    for (let i = 0; i < 40 && !host.exit; i++) await sleep(250)
    if (!host.exit) { host.child.kill('SIGKILL'); await sleep(1000) }
  }
  const free = await waitFor(() => portFree(PORT), { timeoutMs: 15_000, label: `port ${PORT} free`, everyMs: 500 }).then(() => true, () => false)
  log('cleanup', `host exited ${JSON.stringify(host.exit)}, port ${PORT} ${free ? 'free' : 'STILL BUSY'}`)
}

/** One session's events, decoded from its session.v4.jsonl.zstd. */
function sessionEvents(sessionId) {
  const root = join(HOME, 'sessions')
  for (const slug of existsSync(root) ? readdirSync(root) : []) {
    const file = join(root, slug, sessionId, 'session.v4.jsonl.zstd')
    if (!existsSync(file)) continue
    return zstdDecompressSync(readFileSync(file)).toString('utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
  }
  return []
}
const sessionIds = () => (existsSync(join(HOME, 'sessions')) ? readdirSync(join(HOME, 'sessions')).flatMap((slug) => readdirSync(join(HOME, 'sessions', slug))) : [])

const textOf = (m) => typeof m === 'string' ? m : Array.isArray(m?.content) ? m.content.map((c) => c.text ?? '').join('') : ''

/** Per turn: steps, per-step usage (max over attempts), tool calls, prompt sizes, tools offered. */
function tabulate(events) {
  const header = events.find((e) => e.type === 'session') ?? {}
  const turns = []
  let cur
  for (const e of events) {
    const d = e.data ?? {}
    if (e.type === 'turn/start') { cur = { turn: d.turn, steps: 0, usage: {}, tools: [], headerTools: null, systemChars: 0, userChars: 0, end: null, texts: [], imInbound: 0 }; turns.push(cur); continue }
    if (!cur) continue
    if (e.type === 'step/start') { cur.steps++; cur.usage[d.step] = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 } }
    else if (e.type === 'assistant/message') {
      const s = (cur.usage[d.step] ??= { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 })
      if (d.usage) for (const k of Object.keys(s)) s[k] = Math.max(s[k], d.usage[k] ?? 0)
      for (const c of d.message?.content ?? []) if (c.type === 'text' && c.text) cur.texts.push(c.text)
    }
    else if (e.type === 'tool/call') cur.tools.push(d.name)
    else if (e.type === 'request/header' && !cur.headerTools) { cur.headerTools = (d.header?.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean) }
    else if (e.type === 'system/message') cur.systemChars += textOf(d.message).length
    else if (e.type === 'user/message') { cur.userChars += textOf(d).length; if (d.source?.kind === 'im') cur.imInbound++ }
    else if (e.type === 'turn/end') cur.end = d.reason
  }
  return { header, turns }
}

function usageTable(sessions) {
  const out = ['| session | preset | turn | steps | step | inputTokens | cacheRead | output | tool calls | end |', '|---|---|---|---|---|---|---|---|---|---|']
  for (const [id, s] of sessions) {
    for (const t of s.turns) {
      const steps = Object.keys(t.usage).sort((a, b) => a - b)
      const tools = t.tools.join(', ') || '–'
      const end = t.end?.kind ?? JSON.stringify(t.end)
      if (steps.length === 0) out.push(`| ${sid(id)} | ${s.header.agentPreset ?? '?'} | ${t.turn} | ${t.steps} | – | – | – | – | ${tools} | ${end} |`)
      for (const st of steps) { const u = t.usage[st]; out.push(`| ${sid(id)} | ${s.header.agentPreset ?? '?'} | ${t.turn} | ${t.steps} | ${st} | ${u.inputTokens} | ${u.cacheReadTokens} | ${u.outputTokens} | ${tools} | ${end} |`) }
    }
  }
  return out.join('\n')
}

const DOT_ONLY = /^[.。．…]*$/
const READBACK_RE = /^在盯：(.+)，每 (\d+) (分钟|小时)查一次\n现在：.+\n有动静会以「#(\d+)」开头发你。不想盯了发 \/follow stop \d+$/
// The owner's words for a failure kind (follow.ts failureText): the 7b notice row checks the kind jobs.json recorded against the text.
const FAILURE_TEXT = { timeout: '脚本超时', ENOENT: '找不到脚本或解释器', 'script modified': '脚本在开始前被改过，没跑', '退出码非零': '脚本报错（退出码非零）', 'output-limit': '脚本输出超过上限' }

const pluginEvents = () => readJsonl(PLUGIN_LOG)
// What the scenarios found: job number and sessions, for the table and the report.
let n, n2, n7, n7b, dispatchSession, taskSession
// The host this run started; the cleanup stops it from any exit path, signals included.
let host
const tableOf = () => ['| group | # | assertion | evidence | verdict |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.group} | ${r.scenario} | ${r.assertion} | ${r.evidence.replace(/\|/g, '\\|')} | ${r.pass === null ? 'NOT RUN' : r.pass ? 'PASS' : 'FAIL'} |`)].join('\n')

// E2E_CREDENTIALS_FILE=<path>: read KEY_ENV's `refs:` entry of a DSH credentials file into this process's
// environment when the variable is absent. Memory only: the value is never written or printed.
function loadKeyFromCredentials() {
  if (process.env[KEY_ENV] || !process.env.E2E_CREDENTIALS_FILE) return
  const refs = readText(process.env.E2E_CREDENTIALS_FILE).split('\nrecords:')[0]
  const m = new RegExp('^\\s*' + KEY_ENV + ':\\s*(\\S+)\\s*$', 'm').exec(refs)
  if (m) { process.env[KEY_ENV] = m[1]; log('preflight', KEY_ENV + ' read from E2E_CREDENTIALS_FILE into the environment (not written, not printed)') }
}

async function main() {
  loadKeyFromCredentials()
  try {
    await startGateway()
    await preflight()
    host = startHost()
    log('host', `GET / → ${await waitFor(() => httpStatus(PORT), { timeoutMs: 120_000, label: 'host to answer HTTP', everyMs: 2000 })}`)
    // The adapter connects at boot: token, /gateway, WebSocket, HELLO, IDENTIFY, READY.
    await waitFor(() => GW.ready, { timeoutMs: 120_000, label: 'the adapter to IDENTIFY and receive READY', everyMs: 1000 })
    const tokenCalls = GW.rest.filter((r) => r.path === '/app/getAppAccessToken')
    check('wire', 'plugin', 'the adapter fetched a token, then /gateway, then opened the gateway WebSocket', tokenCalls.length >= 1 && GW.rest.some((r) => r.path === '/gateway' && r.auth.startsWith('QQBot ')) && GW.identifies === 1, `${tokenCalls.length} token call(s), ${GW.rest.filter((r) => r.path === '/gateway').length} /gateway (auth ${GW.rest.find((r) => r.path === '/gateway')?.auth ?? 'none'}), ${GW.identifies} IDENTIFY, READY ${GW.ready}`)

    const jobs = () => (JSON.parse(readText(JOBS_FILE) || '{}').jobs ?? [])
    const jobOf = (n) => jobs().find((j) => j.n === n)
    const turnsOf = (session) => pluginEvents().filter((e) => e.event === 'turn' && e.session === session)

    // ---- Scenario 1: the owner's request through the real inbound path ------------------------------------------------
    // The script must be a plain cat, so that the check's OUTPUT is the file's content: emptying the file then
    // empties the output (scenario 2), which is the 0.3.1 case. A script that prints "changed from A to B" never
    // has an empty output and is a different job (seen on 2026-12-21, run 2: the model added a state file).
    const OWNER_TEXT = `帮我盯 ${VALUE} 这个文件的内容有没有变化，每 5 分钟查一次。检查脚本只能是一行 cat ${VALUE}，输出就是文件内容本身，不要加状态文件或任何别的逻辑。文件内容跟上次不一样就推给我，最多推 3 次。`
    const s1 = Date.now()
    deliver(OWNER, OWNER_TEXT)
    const creates = () => pluginEvents().filter((e) => e.event === 'follow-create')
    const created = await waitFor(() => {
      const last = creates().at(-1)
      if (!last) return false
      if (last.outcome !== 'ok') throw new Error(`follow-create failed: ${last.reason}`)
      return last
    }, { timeoutMs: 300_000, label: 'follow-create ok' })
    n = created.job
    // The dispatch session is the one whose turn carried the follow_create call: the first turn the plugin saw after the request.
    dispatchSession = await waitFor(() => pluginEvents().find((e) => e.event === 'turn' && e.ts >= s1)?.session, { timeoutMs: 120_000, label: 'the dispatch session turn to end' })
    await waitFor(() => { const t = turnsOf(dispatchSession); return t.length >= 1 && Date.now() - t.at(-1).ts > 6000 }, { timeoutMs: 120_000, label: 'dispatch turn end + 6s', everyMs: 2000 })
    const job = jobOf(n)
    const createEvents = creates()
    const createEventsText = `${createEvents.length} follow-create event(s): ${createEvents.map((c) => c.outcome + (c.cause ? ` {${c.cause}}` : '') + (c.proof ? ` proof=${c.proof}` : '') + (c.reason ? ` (${c.reason})` : '')).join(', ') || 'none'}`
    const failedCreates = createEvents.filter((e) => e.outcome !== 'ok')
    // Every refusal of follow_create carries its cause (EventRecord.cause): caller / internal are the plugin's to answer
    // for; input / limit / budget are the model's own call or a configured cap: a precondition, not a plugin fault.
    const CAUSES = ['caller', 'internal', 'input', 'limit', 'budget']
    const pluginRefused = failedCreates.filter((e) => e.cause === 'caller' || e.cause === 'internal' || !CAUSES.includes(e.cause))
    const modelRejected = failedCreates.filter((e) => ['input', 'limit', 'budget'].includes(e.cause))
    check('1', 'plugin', `follow-create was accepted and proven by the live IM record (proof=live); no refusal came from the plugin (cause caller, internal, or no cause recorded)`, created.proof === 'live' && pluginRefused.length === 0, `${createEventsText}${pluginRefused.length > 0 ? ` — ${pluginRefused.length} plugin-side refusal(s)` : ''}`)
    check('1', 'precondition', `the model's first follow_create call was accepted (no model-side rejection before job #${n})`, modelRejected.length === 0, modelRejected.length === 0 ? 'no model-side rejection' : `${modelRejected.length} rejection(s): ${modelRejected.map((c) => c.reason).join(' | ').slice(0, 300)}`)
    // What the renderer offered for the dispatch session: its own turn text, as the model wrote it. The plugin rows below
    // judge the drop only when that was a lone dot; any other text is the model's doing, not a plugin failure.
    // The one-message row does not depend on it: a turn that already sent the read-back says nothing more, whatever its last text was.
    const offered = readJsonl(OUTPUT_LOG).filter((e) => e.session === dispatchSession && e.sent !== undefined)
    const loneDot = offered.length === 1 && offered[0].sent !== '' && DOT_ONLY.test(offered[0].sent)
    const dotProbe = readJsonl(OUTPUT_LOG).find((e) => e.session === dispatchSession && e.probe === '.')
    const dotExercised = loneDot || dotProbe !== undefined
    const whenLoneDot = (pass) => (dotExercised ? pass : null)
    const sent = offered.filter((o) => !o.dropped && o.status !== 'skipped').length
    const dropped = pluginEvents().filter((e) => e.event === 'send' && e.op === 'turn-text')
    const out1 = sendsTo(OWNER, s1)
    const readback = out1.length === 1 ? READBACK_RE.exec(bodyText(out1[0])) : null
    check('1', 'precondition', 'a lone dot was offered to ctx.im.send by the renderer path (the model wrote one, or the renderer probe did when the model text was empty)', dotExercised, `${offered.length} turn text(s) offered${offered.map((o) => ` (${JSON.stringify(o.sent.slice(0, 40))}, ${o.status}${o.dropped ? ' dropped' : ''})`).join('')}; probe: ${dotProbe ? `${dotProbe.status}${dotProbe.dropped ? ' dropped' : ''}` : 'not used'}`)
    check('1', 'plugin', 'im/before-send dropped that turn text: exactly one send event op=turn-text outcome=dropped, and it was not published', whenLoneDot(dropped.length === 1 && dropped.every((e) => e.outcome === 'dropped' && e.session === dispatchSession) && sent === 0), `${dropped.length} turn-text send event(s)${dropped.map((d) => ` (${d.outcome}, session ${sid(d.session)})`).join('') || 'none'}; offered ${offered.length}, published ${sent}`)
    check('1', 'plugin', 'exactly ONE outbound message to the owner (the read-back; no 「.」, no second message)', out1.length === 1 && !DOT_ONLY.test(bodyText(out1[0]).trim()), `${out1.length} message(s) to ${OWNER} since the request${out1.map((o) => ` — ${JSON.stringify(bodyText(o).slice(0, 60))}`).join('')}`)
    check('1', 'plugin', 'the read-back text matches DESIGN-v3 §2.1 (在盯 / 现在 / 有动静会以「#n」开头)', whenLoneDot(Boolean(readback) && Number(readback[4]) === n && Number(readback[2]) === job?.everyMinutes), readback ? `在盯：${readback[1]}，每 ${readback[2]} ${readback[3]}查一次; now-line present; #${readback[4]}` : `text ${JSON.stringify(out1[0] ? bodyText(out1[0]).slice(0, 120) : '(none)')}`)
    const checkScript = job?.check?.path ? readText(job.check.path.startsWith('/') ? job.check.path : join(HOME, 'im-push', 'checks', job.check.path)) : ''
    check('1', 'precondition', `the check reads a file under the E2E home (${VALUE})`, job?.check?.kind === 'script' && checkScript.includes(VALUE), `check ${job?.check?.kind} ${job?.check?.path ?? ''}: ${JSON.stringify(checkScript.slice(0, 160))}`)
    // The script is the model's. One whose changed-branch does not parse passes at creation (the baseline run exits
    // before that branch) and then fails every later check: seen on 2026-12-21 (stray quote → exit 2 → script-failed
    // wake). Recorded here as its own row; scenarios 2 and 3 cannot mean anything behind it.
    const checkPath = job?.check?.path?.startsWith('/') ? job.check.path : join(HOME, 'im-push', 'checks', job?.check?.path ?? '')
    const parses = spawnSync('sh', ['-n', checkPath], { encoding: 'utf8' })
    const scriptParses = check('1', 'precondition', 'the generated check script parses (sh -n)', parses.status === 0, parses.status === 0 ? 'sh -n ok' : `sh -n exited ${parses.status}: ${(parses.stderr || '').trim().split('\n')[0]}; script: ${checkPath}`)
    const scriptLines = checkScript.split('\n').filter((l) => !l.startsWith('#!') && !l.trim().startsWith('#') && l.trim() !== '')
    const plainCat = scriptLines.length === 1 && /^cat\s+\"?\S+\"?$/.test(scriptLines[0]) && scriptLines[0].includes(VALUE)
    check('1', 'precondition', 'the check script is a plain cat of the file (its output is the file content)', plainCat, `${scriptLines.length} line(s): ${JSON.stringify(scriptLines.join(' / ').slice(0, 200))}`)

    const baselineAt = job.lastCheckAt ?? created.ts
    const intervalMs = job.everyMinutes * 60_000
    const lastCheck = () => jobOf(n)?.lastCheckAt ?? 0
    let ran3 = false
    if (!scriptParses) {
      check('2', 'plugin', 'an empty output after the baseline is not a change: no follow-wake, no follow-check, no turn, no outbound', null, 'not run: the check script does not parse (row above), every later check would be script-failed')
      check('3', 'plugin', 'a changed output wakes the job once: one follow-wake, one turn, one outbound 「#n …」 push', null, 'not run: the check script does not parse (row above)')
    } else {
    // ---- Scenario 2: the output goes empty after the first run → nothing happens -------------------------------------
    // The first run (at creation) was the baseline; the next check is one interval later.
    writeFileSync(VALUE, '')
    // Scenario 2 judges jobs.ts's "an empty output is not a change" only if the check's output really is empty now. Run the
    // script the way the job does and look at its stdout: a script with a state file still prints a line after the file is
    // emptied (seen on 2026-12-21, run 2), and its row below would pass without that code path ever running.
    const dry = scriptParses ? spawnSync(job.check.interpreter, [...(job.check.args ?? []), checkPath], { encoding: 'utf8' }) : null
    const emptyOut = check('2', 'precondition', 'run by the driver on the emptied file, the check script prints nothing (stdout is empty)', dry ? dry.status === 0 && dry.stdout === '' : null, dry ? `exited ${dry.status}, stdout ${JSON.stringify(dry.stdout.slice(0, 80))}, stderr ${JSON.stringify(dry.stderr.slice(0, 80))}` : 'not run: the check script does not parse (row above)')
    const s2At = Date.now()
    log('scenario2', `value.txt emptied; waiting for the next check (interval ${job.everyMinutes}m)`)
    await waitFor(() => lastCheck() > baselineAt + 1000, { timeoutMs: intervalMs + 120_000, label: 'scenario 2: the next check to run', everyMs: 5000 })
    await sleep(10_000)
    const wakes2 = pluginEvents().filter((e) => e.event === 'follow-wake' && e.job === n)
    const checks2 = pluginEvents().filter((e) => e.event === 'follow-check' && e.job === n)
    // turns after the file was emptied: the dispatch session's own turn (scenario 1) ended before that
    const turns2 = pluginEvents().filter((e) => e.event === 'turn' && e.ts > s2At)
    const out2 = sendsTo(OWNER).filter((o) => o.ts > lastCheck() - 1000)
    check('2', 'plugin', 'an empty output after the baseline is not a change: no follow-wake, no follow-check, no turn, no outbound', emptyOut === false ? null : emptyOut && jobOf(n)?.lastCheckReason === 'same' && wakes2.length === 0 && checks2.length === 0 && turns2.length === 0 && out2.length === 0, `lastCheckReason=${jobOf(n)?.lastCheckReason}; follow-wake ${wakes2.length}; follow-check ${checks2.map((c) => c.reason).join(', ') || 'none'} (reason=same is only recorded on the job); turns since: ${turns2.length}; outbound since: ${out2.length}`)

    // ---- Scenario 3: the output changes → wake → one turn → one push -------------------------------------------------
    const s3 = Date.now()
    writeFileSync(VALUE, VALUE_CHANGED + '\n')
    log('scenario3', 'value.txt changed; waiting for the next check')
    const wake = await waitFor(() => pluginEvents().find((e) => e.event === 'follow-wake' && e.job === n && e.op !== undefined && e.ts >= s3) ?? false, { timeoutMs: intervalMs + 120_000, label: 'scenario 3: follow-wake', everyMs: 5000 })
    taskSession = wake.session
    await waitFor(() => { const t = turnsOf(taskSession); return t.length >= 1 && Date.now() - t.at(-1).ts > 8_000 }, { timeoutMs: 300_000, label: 'scenario 3: the task turn to end', everyMs: 3000 })
    await waitFor(() => sendsTo(OWNER, s3).length >= 1, { timeoutMs: 60_000, label: 'scenario 3: the push', everyMs: 2000 })
    await sleep(5_000)
    const wakes3 = pluginEvents().filter((e) => e.event === 'follow-wake' && e.job === n && e.op !== undefined && e.ts >= s3)
    const turns3 = turnsOf(taskSession).filter((t) => t.ts >= s3)
    const out3 = sendsTo(OWNER, s3)
    const reports = pluginEvents().filter((e) => e.event === 'follow-report' && e.job === n && e.ts >= s3)
    check('3', 'plugin', 'a changed output wakes the job once: one follow-wake, one turn, one outbound 「#n …」 push', wakes3.length === 1 && turns3.length === 1 && out3.length === 1 && bodyText(out3[0]).startsWith(`#${n}`), `follow-wake ${wakes3.length} (reason ${wakes3[0]?.reason}); turns of ${sid(taskSession)}: ${turns3.length}; follow-report ${reports.map((r) => r.outcome ?? '').join(', ') || 'none'}; outbound: ${out3.map((o) => JSON.stringify(bodyText(o).slice(0, 80))).join(' | ') || 'none'}`)
    log('scenario3', `job #${n} after the push: status ${jobOf(n)?.status}, end ${JSON.stringify(jobOf(n)?.end)}`)
    ran3 = true
    }

    // ---- Scenario 4: the owner stops in words no word list had → the dispatch session reads it, follow_cancel closes the job, one reply -------
    const STOP_TEXT = '都取消吧'
    const s4 = Date.now()
    deliver(OWNER, STOP_TEXT)
    const cancel = await waitFor(() => pluginEvents().find((e) => e.event === 'follow-cancel' && e.job === n && e.ts >= s4) ?? false, { timeoutMs: 240_000, label: 'scenario 4: follow-cancel', everyMs: 1000 })
    await waitFor(() => { const t = turnsOf(dispatchSession).filter((x) => x.ts >= s4); return t.length >= 1 && Date.now() - t.at(-1).ts > 8_000 ? t : false }, { timeoutMs: 240_000, label: 'scenario 4: the dispatch turn to end', everyMs: 2000 })
    await waitFor(() => sendsTo(OWNER, s4).length >= 1, { timeoutMs: 60_000, label: 'scenario 4: the reply', everyMs: 1000 })
    await sleep(10_000)
    const turns4 = turnsOf(dispatchSession).filter((x) => x.ts >= s4)
    const out4 = sendsTo(OWNER, s4)
    const held4 = pluginEvents().filter((e) => e.event === 'hold' && e.ts >= s4)
    check('4', 'plugin', `「${STOP_TEXT}」 (no stop word) closes job #${n} through follow_cancel`, jobOf(n)?.status === 'closed' && typeof cancel.reason === 'string' && cancel.reason.startsWith('by-model'), `status ${jobOf(n)?.status}; follow-cancel reason ${cancel.reason}`)
    check('4', 'plugin', `the owner gets one reply to 「${STOP_TEXT}」: one dispatch turn, one outbound, not held by the cooldown`, turns4.length === 1 && out4.length === 1 && bodyText(out4[0]).trim() !== '' && !held4.length, `dispatch turns since: ${turns4.length}; outbound: ${out4.map((o) => JSON.stringify(bodyText(o).slice(0, 60))).join(' | ') || 'none'}; held: ${held4.length}`)
    const dropped4 = pluginEvents().filter((e) => e.event === 'send' && e.op === 'turn-text' && e.outcome === 'dropped' && e.ts >= s4)
    check('4', 'plugin', 'the renderer\'s copy of that reply is dropped (the plugin is the one sender): one turn-text drop after the request', dropped4.length === 1, `turn-text drops since the request: ${dropped4.length}`)
    // ---- Scenario 4b: the owner stops by command → the plugin answers, no model turn --------------------------------------
    // The job of scenario 4 is closed, so a second one goes through the model first. Then `/follow stop all`: the plugin's
    // im/message listener runs ahead of the dispatcher (dsh-im-session-commands passes /follow through), so the dispatch
    // session gets no turn for it; the session log is checked for it after the host stops (the wire row in report()).
    const s4a = Date.now()
    deliver(OWNER, OWNER_TEXT)
    const created2 = await waitFor(() => {
      const last = creates().at(-1)
      if (!last || last.ts < s4a) return false
      if (last.outcome !== 'ok') throw new Error(`follow-create failed: ${last.reason}`)
      return last
    }, { timeoutMs: 300_000, label: 'scenario 4b: follow-create ok', everyMs: 1000 })
    n2 = created2.job
    await waitFor(() => { const t = turnsOf(dispatchSession).filter((x) => x.ts >= s4a); return t.length >= 1 && Date.now() - t.at(-1).ts > 8_000 ? t : false }, { timeoutMs: 240_000, label: 'scenario 4b: the create turn to end', everyMs: 2000 })
    await waitFor(() => sendsTo(OWNER, s4a).length >= 1, { timeoutMs: 60_000, label: 'scenario 4b: the read-back', everyMs: 1000 })
    await sleep(10_000)
    const CMD_TEXT = '/follow stop all'
    const s4b = Date.now()
    deliver(OWNER, CMD_TEXT)
    const cancel2 = await waitFor(() => pluginEvents().find((e) => e.event === 'follow-cancel' && e.job === n2 && e.ts >= s4b) ?? false, { timeoutMs: 60_000, label: 'scenario 4b: follow-cancel', everyMs: 500 })
    await waitFor(() => sendsTo(OWNER, s4b).length >= 1, { timeoutMs: 60_000, label: 'scenario 4b: the reply', everyMs: 1000 })
    await sleep(15_000)
    const turns4b = turnsOf(dispatchSession).filter((x) => x.ts >= s4b)
    const out4b = sendsTo(OWNER, s4b)
    const held4b = pluginEvents().filter((e) => (e.event === 'hold' || e.event === 'skip') && e.ts >= s4b)
    check('4b', 'plugin', `「${CMD_TEXT}」 closes job #${n2} by command: follow-cancel reason by-command`, jobOf(n2)?.status === 'closed' && cancel2.reason === 'by-command', `status ${jobOf(n2)?.status}; follow-cancel reason ${cancel2.reason}`)
    check('4b', 'plugin', `the owner gets exactly one reply to 「${CMD_TEXT}」: 「已关闭 #${n2}」, not held, nothing skipped`, out4b.length === 1 && bodyText(out4b[0]).trim() === `已关闭 #${n2}` && !held4b.length, `${out4b.length} outbound: ${out4b.map((o) => JSON.stringify(bodyText(o).slice(0, 60))).join(' | ') || 'none'}; held/skipped: ${held4b.length}`)
    check('4b', 'plugin', `ZERO dispatch turns since 「${CMD_TEXT}」: the plugin consumed the message before the dispatcher`, turns4b.length === 0, `dispatch turns since: ${turns4b.length}`)
    // ---- Scenario 5: another user cannot create a job --------------------------------------------------------------
    const s5 = Date.now()
    const sessionsBefore = sessionIds().length
    deliver(STRANGER, OWNER_TEXT)
    await sleep(45_000)
    const creates5 = creates().filter((e) => e.ts >= s5)
    const turns5 = pluginEvents().filter((e) => e.event === 'turn' && e.ts >= s5)
    const out5 = sendsTo(STRANGER, s5)
    check('5', 'plugin', `the same request from another user (${STRANGER}) creates no job: no follow-create, no turn, no session, no outbound`, creates5.length === 0 && turns5.length === 0 && sessionIds().length === sessionsBefore && out5.length === 0, `follow-create ${creates5.length}; turns ${turns5.length}; sessions ${sessionIds().length} (before ${sessionsBefore}); outbound to ${STRANGER}: ${out5.length}`)

    // ---- Scenario 6: /help lists /follow ---------------------------------------------------------------------------
    // dsh-im-session-commands answers /help from the built-ins plus ctx.commands entries whose name is in its
    // passthrough list. The plugin registers /follow there and the e2e patch adds follow to passthrough.
    const s6 = Date.now()
    deliver(OWNER, '/help')
    let helpOut
    try { helpOut = await waitFor(() => sendsTo(OWNER, s6).find((o) => bodyText(o).includes('可用命令')) ?? false, { timeoutMs: 90_000, label: 'scenario 6: the /help reply', everyMs: 500 }) } catch (e) { helpOut = undefined }
    const helpText = helpOut ? bodyText(helpOut) : ''
    check('6', 'plugin', '`/help` lists `/follow` with a description (registered in ctx.commands, named in the im-session-commands passthrough config)', /^\/follow — \S/m.test(helpText), JSON.stringify(helpText.slice(0, 500)))
    const turns6 = turnsOf(dispatchSession).filter((x) => x.ts >= s6)
    check('6', 'plugin', '`/help` costs no model turn', turns6.length === 0, `dispatch turns since /help: ${turns6.length}`)
    // ---- Scenario 7b: the first check succeeds, a LATER one fails → one notice, no wake, no turn; both failure jobs alive at once --
    // The change has two halves. Scenario 7 shows the notice for a job that never ran; it cannot show that a LATER failure wakes
    // nothing, because a job whose first check failed never reached the old wake-once path (0.3.11 follow.ts:505 sets failures=1
    // at creation). So here the owner watches a file that exists: the first check runs and the read-back is the normal one; then
    // the driver removes the file and the next two checks fail (non-zero exit, the reason on stderr). The second hands ONE notice
    // that names the failure kind, nothing wakes the model, and `/follow stop n` closes the job. The job is created BEFORE scenario
    // 7's and stopped after it: both are alive at once and the suite gains one interval, not three. Every count here is keyed by
    // the job's number (#n in each of its texts), and job #n7's own create turn (its request follows this job's read-back) is the
    // one turn and the one end-text skip allowed after this job's create turn.
    const PRESENT = join(E2E, 'present.txt')
    writeFileSync(PRESENT, 'PRESENT v1: scenario 7b\n')
    const PRESENT_TEXT = `盯着 ${PRESENT} 的内容，每 5 分钟查一次，有变化告诉我。检查脚本只能是一行 cat ${PRESENT}，文件读不到就让它报错（非零退出、原因写到 stderr），不要加 || true、兜底输出、状态文件或任何别的逻辑。`
    const s7b = Date.now()
    const sessionsBefore7b = sessionIds().length
    deliver(OWNER, PRESENT_TEXT)
    let created7b
    try {
      created7b = await waitFor(() => {
        const last = creates().at(-1)
        if (!last || last.ts < s7b) return false
        if (last.outcome !== 'ok') return false // a refusal waits here for a retry; the row below lists every create event
        return last
      }, { timeoutMs: 300_000, label: 'scenario 7b: follow-create ok', everyMs: 1000 })
    } catch (e) { log('scenario7b', `no job: ${e?.message ?? e}`) }
    let loud7b = null
    let createTurn7b = 0
    let unless7b = (assertion) => check('7b', 'plugin', assertion, null, 'not run: no job was created (precondition row)')
    const notRun7b = 'not run: the check script does not fail loudly (precondition row)'
    if (created7b) {
    n7b = created7b.job
    await waitFor(() => { const t = turnsOf(dispatchSession).filter((x) => x.ts >= s7b); return t.length >= 1 && Date.now() - t.at(-1).ts > 8_000 ? t : false }, { timeoutMs: 240_000, label: 'scenario 7b: the create turn to end', everyMs: 2000 })
    await waitFor(() => sendsTo(OWNER, s7b).length >= 1, { timeoutMs: 60_000, label: 'scenario 7b: the read-back', everyMs: 1000 })
    await sleep(10_000)
    const creates7b = creates().filter((e) => e.ts >= s7b)
    const pluginRefused7b = creates7b.filter((e) => e.outcome !== 'ok' && (e.cause === 'caller' || e.cause === 'internal' || !CAUSES.includes(e.cause)))
    check('7b', 'plugin', `follow-create accepted job #${n7b} and proven by the live IM record (proof=live); no plugin-side refusal (cause caller, internal, or no cause recorded)`, created7b.proof === 'live' && pluginRefused7b.length === 0, `${creates7b.length} follow-create event(s): ${creates7b.map((c) => c.outcome + (c.cause ? ` {${c.cause}}` : '') + (c.proof ? ` proof=${c.proof}` : '') + (c.reason ? ` (${c.reason})` : '')).join(', ')}${pluginRefused7b.length > 0 ? ` — ${pluginRefused7b.length} plugin-side refusal(s)` : ''}`)
    const out7bA = forJob(sendsTo(OWNER, s7b), n7b)
    const readback7b = out7bA.length === 1 ? READBACK_RE.exec(bodyText(out7bA[0])) : null
    const j7b0 = jobOf(n7b)
    check('7b', 'plugin', `the first check SUCCEEDED: exactly one outbound for job #${n7b} since the request, the normal read-back (在盯 / 现在 / 有动静会以「#${n7b}」开头, no 没跑成) whose 现在 line shows the file's content; the job records no failure yet`, out7bA.length === 1 && Boolean(readback7b) && Number(readback7b[4]) === n7b && bodyText(out7bA[0]).includes('PRESENT v1') && !(j7b0?.checkFailures > 0) && !j7b0?.lastFailure, `${out7bA.length} message(s) of job #${n7b} since the request${out7bA.map((o) => ` — ${JSON.stringify(bodyText(o).slice(0, 90))}`).join('')}; checkFailures ${j7b0?.checkFailures ?? 0}, failureStreak ${j7b0?.failureStreak ?? 0}`)
    createTurn7b = turnsOf(dispatchSession).filter((x) => x.ts >= s7b).at(-1)?.ts ?? s7b
    // The driver runs the generated script itself, before and after removing the file: its exit status is the evidence, not the model's claim.
    const job7b = jobOf(n7b)
    const scriptPath7b = job7b?.check?.path ? (job7b.check.path.startsWith('/') ? job7b.check.path : join(HOME, 'im-push', 'checks', job7b.check.path)) : ''
    const script7b = scriptPath7b ? readText(scriptPath7b) : ''
    const run7b = () => (job7b?.check?.kind === 'script' && scriptPath7b ? spawnSync(job7b.check.interpreter, [...(job7b.check.args ?? []), scriptPath7b], { encoding: 'utf8' }) : null)
    const dry7b = run7b()
    check('7b', 'precondition', `the generated check script reads present.txt and, run by the driver while the file is present, exits 0 and prints the content`, dry7b ? script7b.includes(PRESENT) && dry7b.status === 0 && dry7b.stdout.includes('PRESENT v1') : null, `script ${scriptPath7b}: ${JSON.stringify(script7b.slice(0, 240))}; driver run on the present file: exit ${dry7b?.status}, stdout ${JSON.stringify((dry7b?.stdout ?? '').slice(0, 80))}`)
    rmSync(PRESENT)
    const dry7bGone = run7b()
    const silent7b = dry7bGone !== null && dry7bGone.status !== 0 && dry7bGone.stderr.trim() === ''
    loud7b = check('7b', 'precondition', `after the driver removed present.txt, the script run by the driver fails loudly: non-zero exit with the reason on stderr (the notice names the kind)`, dry7bGone ? dry7bGone.status !== 0 && dry7bGone.stderr.trim().length > 0 : null, `driver run on the removed file: exit ${dry7bGone?.status}${dry7bGone?.status === 0 ? ' — SWALLOWS the error: the checks keep passing, so this job can never produce a notice' : ''}${silent7b ? ' — silent: nothing on stderr' : ''}, stderr ${JSON.stringify((dry7bGone?.stderr ?? '').slice(0, 120))}`)
    // The plugin rows of the second half mean something only behind a script that really fails.
    unless7b = (assertion, pass, evidence) => check('7b', 'plugin', assertion, loud7b === true ? pass : null, loud7b === true ? evidence : notRun7b)
    } else {
    check('7b', 'precondition', `the model created a job for the present file (follow-create ok after 「${PRESENT_TEXT.slice(0, 24)}…」)`, false, `follow-create since the request: ${creates().filter((e) => e.ts >= s7b).map((c) => `${c.outcome}${c.reason ? ` (${c.reason})` : ''}`).join(', ') || 'none'}`)
    check('7b', 'plugin', 'scenario 7b ran to its end', null, 'not run: no job was created (precondition row)')
    }
    // ---- Scenario 7: the check never runs → one notice to the owner, no model turn, the job stays stoppable --------------------
    // A job on a file that never exists. The first run fails, so the read-back says so at creation (第一次检查没跑成); the
    // second failed check hands ONE notice to the gate (follow-notice outcome send: 连续 2 次没跑成 … /follow stop n), nothing
    // wakes the model, the next check is backed off, and `/follow stop n` still closes the job with one reply.
    // A script that hides the error (cat missing.txt || true) passes its first run and is a different job: a precondition row
    // states the script text and fails there; the plugin rows behind it are not run. The driver runs the script itself on the
    // missing file: its exit status is the row's evidence, not the model's claim.
    // cooldownMinutes is not set (the production default 30): the read-back anchors the cooldown and the notice follows one
    // interval later; it must still go out (the failure notice is cooldown-exempt), which the notice row proves on the real pipeline.
    const MISSING = join(E2E, 'missing.txt')
    const MISSING_TEXT = `盯着 ${MISSING} 的内容，每 5 分钟查一次，有内容告诉我。检查脚本只能是一行 cat ${MISSING}，文件不存在就让它报错，不要加 || true、兜底输出、状态文件或任何别的逻辑。`
    const s7 = Date.now()
    const sessionsBefore7 = sessionIds().length
    deliver(OWNER, MISSING_TEXT)
    let created7
    try {
      created7 = await waitFor(() => {
        const last = creates().at(-1)
        if (!last || last.ts < s7) return false
        if (last.outcome !== 'ok') return false // a refusal waits here for a retry; the row below shows every create event
        return last
      }, { timeoutMs: 300_000, label: 'scenario 7: follow-create ok', everyMs: 1000 })
    } catch (e) { log('scenario7', `no job: ${e?.message ?? e}`) }
    let noticeSent = false
    if (created7) {
    n7 = created7.job
    await waitFor(() => { const t = turnsOf(dispatchSession).filter((x) => x.ts >= s7); return t.length >= 1 && Date.now() - t.at(-1).ts > 8_000 ? t : false }, { timeoutMs: 240_000, label: 'scenario 7: the create turn to end', everyMs: 2000 })
    await waitFor(() => sendsTo(OWNER, s7).length >= 1, { timeoutMs: 60_000, label: 'scenario 7: the read-back', everyMs: 1000 })
    await sleep(10_000)
    const creates7 = creates().filter((e) => e.ts >= s7)
    const pluginRefused7 = creates7.filter((e) => e.outcome !== 'ok' && (e.cause === 'caller' || e.cause === 'internal' || !CAUSES.includes(e.cause)))
    check('7', 'plugin', `follow-create accepted job #${n7} and proven by the live IM record (proof=live); no plugin-side refusal (cause caller, internal, or no cause recorded)`, created7.proof === 'live' && pluginRefused7.length === 0, `${creates7.length} follow-create event(s): ${creates7.map((c) => c.outcome + (c.cause ? ` {${c.cause}}` : '') + (c.proof ? ` proof=${c.proof}` : '') + (c.reason ? ` (${c.reason})` : '')).join(', ')}${pluginRefused7.length > 0 ? ` — ${pluginRefused7.length} plugin-side refusal(s)` : ''}`)
    const job7 = jobOf(n7)
    const scriptPath7 = job7?.check?.path ? (job7.check.path.startsWith('/') ? job7.check.path : join(HOME, 'im-push', 'checks', job7.check.path)) : ''
    const script7 = scriptPath7 ? readText(scriptPath7) : ''
    const dry7 = job7?.check?.kind === 'script' && scriptPath7 ? spawnSync(job7.check.interpreter, [...(job7.check.args ?? []), scriptPath7], { encoding: 'utf8' }) : null
    const swallows = dry7 !== null && dry7.status === 0
    const notRun7 = 'not run: the check script swallows the error or is not a script (precondition row)'
    const errorKept = check('7', 'precondition', `the generated check script reads missing.txt and, run by the driver while the file is missing, exits non-zero (the error is not swallowed)`, dry7 ? script7.includes(MISSING) && dry7.status !== 0 : null, `script ${scriptPath7}: ${JSON.stringify(script7.slice(0, 240))}; driver run on the missing file: exit ${dry7?.status}${swallows ? ' — SWALLOWS the error: the first check passes, so this job can never produce a notice' : ''}, stderr ${JSON.stringify((dry7?.stderr ?? '').slice(0, 120))}`)
    // The plugin rows below mean something only behind a script that really fails.
    const unless7 = (assertion, pass, evidence) => check('7', 'plugin', assertion, errorKept === true ? pass : null, errorKept === true ? evidence : notRun7)
    const out7a = sendsTo(OWNER, s7)
    const readback7 = out7a.length === 1 ? bodyText(out7a[0]) : ''
    const READBACK_FAILED_RE = /^在盯：.+\n现在：第一次检查没跑成：.+\n有动静会以「#\d+」开头发你。不想盯了发 \/follow stop \d+$/
    unless7('exactly ONE outbound after the request, the read-back, and its 现在 line says 第一次检查没跑成 … 会按间隔重试', out7a.length === 1 && READBACK_FAILED_RE.test(readback7) && readback7.includes(`「#${n7}」`), `${out7a.length} message(s) to ${OWNER} since the request${out7a.map((o) => ` — ${JSON.stringify(bodyText(o).slice(0, 90))}`).join('')}`)
    const createTurn7 = turnsOf(dispatchSession).filter((x) => x.ts >= s7).at(-1)?.ts ?? s7
    // The notice is the 2nd failed check, one interval after creation: seven minutes from the request at the most.
    let noticeOut
    if (errorKept !== false) {
      // Seven minutes from the job's creation: the second failed check is one interval (5 min) after the first.
      try { noticeOut = await waitFor(() => sendsTo(OWNER, s7).find((o) => /连续 2 次没跑成/.test(bodyText(o))) ?? false, { timeoutMs: Math.max(60_000, 420_000 - (Date.now() - created7.ts)), label: 'scenario 7: the failure notice (连续 2 次没跑成)', everyMs: 5000 }) } catch (e) { log('scenario7', `no notice: ${e?.message ?? e}`) }
    }
    noticeSent = Boolean(noticeOut)
    await sleep(5_000)
    const out7b = sendsTo(OWNER, s7)
    const checks7 = pluginEvents().filter((e) => e.event === 'follow-check' && e.job === n7 && e.ts >= s7)
    const notices7 = pluginEvents().filter((e) => e.event === 'follow-notice' && e.job === n7 && e.ts >= s7)
    const wakes7 = pluginEvents().filter((e) => e.event === 'follow-wake' && e.job === n7 && e.ts >= s7)
    const turns7 = pluginEvents().filter((e) => e.event === 'turn' && e.ts > createTurn7)
    // From one second after the create turn's end: the create turn's own end text is skipped there (plugin-sent-this-turn: the
    // plugin already sent the read-back in that turn); what must not be held or skipped is the notice that follows.
    const held7 = pluginEvents().filter((e) => (e.event === 'hold' || e.event === 'skip') && e.ts > createTurn7 + 1_000)
    const noticeMin = noticeOut ? ((noticeOut.ts - created7.ts) / 60_000).toFixed(1) : '-'
    unless7(`within 7 minutes of the job's creation ONE outbound to the owner carries the notice (连续 2 次没跑成 and /follow stop ${n7}); it came ${noticeMin} min after the creation`, Boolean(noticeOut) && noticeOut.ts - created7.ts <= 420_000 && out7b.length === 2 && bodyText(noticeOut).includes(`/follow stop ${n7}`), `${out7b.length} outbound since the request (read-back + notice expected): ${out7b.map((o) => `${((o.ts - s7) / 60_000).toFixed(1)}min ${JSON.stringify(bodyText(o).slice(0, 80))}`).join(' | ') || 'none'}; follow-check: ${checks7.map((c) => `${c.outcome ?? c.reason}×${c.failures}`).join(', ') || 'none'}`)
    unless7(`the log has exactly one follow-notice for job #${n7}, outcome send, at the 2nd failed check (failures=2); nothing held or skipped after the create turn`, notices7.length === 1 && notices7[0].outcome === 'send' && notices7[0].failures === 2 && held7.length === 0, `follow-notice: ${notices7.map((x) => `${x.outcome}${x.reason ? ` {${x.reason}}` : ''} failures=${x.failures}`).join(', ') || 'none'}; held/skipped since the request: ${held7.map((h) => `${h.event}${h.reason ? ` {${h.reason}}` : ''}`).join(', ') || 'none'}`)
    unless7('the failed checks wake nothing and spend no turn: no follow-wake for the job, no turn after the create turn, no new session', wakes7.length === 0 && turns7.length === 0 && sessionIds().length === sessionsBefore7, `follow-wake ${wakes7.length}; turns after the create turn: ${turns7.length}; sessions ${sessionIds().length} (before the request ${sessionsBefore7})`)
    const j7 = jobOf(n7)
    const gap7 = j7?.nextCheckAt && noticeOut ? (j7.nextCheckAt - noticeOut.ts) / 60_000 : NaN
    unless7(`jobs.json row #${n7}: checkFailures >= 2, failureNotified true, status active, nextCheckAt at least 9 minutes after the notice`, Boolean(j7) && j7.checkFailures >= 2 && j7.failureNotified === true && j7.status === 'active' && gap7 >= 9, `checkFailures ${j7?.checkFailures}, failureNotified ${j7?.failureNotified}, status ${j7?.status}, nextCheckAt ${Number.isNaN(gap7) ? 'no notice to measure from' : `${gap7.toFixed(1)} min after the notice`}; lastFailure ${JSON.stringify(j7?.lastFailure ?? null).slice(0, 120)}`)
    // ---- The owner stops it by command: the plugin answers, the job closes, nothing else leaves ------------------------------------
    const STOP7 = `/follow stop ${n7}`
    const s7b = Date.now()
    deliver(OWNER, STOP7)
    const cancel7 = await waitFor(() => pluginEvents().find((e) => e.event === 'follow-cancel' && e.job === n7 && e.ts >= s7b) ?? false, { timeoutMs: 60_000, label: 'scenario 7: follow-cancel', everyMs: 500 })
    await waitFor(() => sendsTo(OWNER, s7b).length >= 1, { timeoutMs: 60_000, label: 'scenario 7: the closed reply', everyMs: 1000 })
    await sleep(15_000)
    const turns7b = turnsOf(dispatchSession).filter((x) => x.ts >= s7b)
    const out7c = sendsTo(OWNER, s7b)
    const held7b = pluginEvents().filter((e) => (e.event === 'hold' || e.event === 'skip') && e.ts >= s7b)
    const out7all = sendsTo(OWNER, s7, s7b)
    check('7', 'plugin', `「${STOP7}」 closes job #${n7} by command: follow-cancel reason by-command, status closed`, jobOf(n7)?.status === 'closed' && cancel7.reason === 'by-command', `status ${jobOf(n7)?.status}; follow-cancel reason ${cancel7.reason}`)
    check('7', 'plugin', `the owner gets exactly one reply to 「${STOP7}」: 「跟进任务 #${n7} 已关闭」 (the text of /follow stop <n>; /follow stop all answers 已关闭 #n), not held, nothing skipped, no dispatch turn`, out7c.length === 1 && bodyText(out7c[0]).trim() === `跟进任务 #${n7} 已关闭` && !held7b.length && turns7b.length === 0, `${out7c.length} outbound: ${out7c.map((o) => JSON.stringify(bodyText(o).slice(0, 60))).join(' | ') || 'none'}; held/skipped: ${held7b.length}; dispatch turns since: ${turns7b.length}`)
    check('7', 'plugin', 'the notice was the only extra outbound before the stop reply: read-back, notice, nothing else until then', errorKept === true ? out7all.length === 2 && out7all[0] === out7a[0] && /连续 2 次没跑成/.test(bodyText(out7all[1])) : null, errorKept === true ? `${out7all.length} outbound to ${OWNER} between the request and 「${STOP7}」: ${out7all.map((o) => JSON.stringify(bodyText(o).slice(0, 60))).join(' | ') || 'none'}` : `${notRun7}; ${out7all.length} outbound before the stop`)
    } else {
    check('7', 'precondition', `the model created a job for the missing file (follow-create ok after 「${MISSING_TEXT.slice(0, 24)}…」)`, false, `follow-create since the request: ${creates().filter((e) => e.ts >= s7).map((c) => `${c.outcome}${c.reason ? ` (${c.reason})` : ''}`).join(', ') || 'none'}`)
    check('7', 'plugin', 'scenario 7 ran to its end', null, 'not run: no job was created (precondition row)')
    }

    // ---- Scenario 7b, second half: two later failures → ONE notice, no wake, no turn; then the owner stops it by command --------
    // Job #n7b has been alive through scenario 7 (its first failed check fell in 7's notice wait, silently). The second failed
    // check is one interval later: twelve minutes after the creation at the most. Job #n7's traffic (its read-back, notice and
    // stop reply, and its create turn's own end-text skip) is told apart by the job number and by the turn number.
    let noticeSent7b = false
    if (created7b) {
    let noticeOut7b
    if (loud7b !== false) {
      try { noticeOut7b = await waitFor(() => sendsTo(OWNER, s7b).find((o) => bodyText(o).startsWith(`#${n7b} 的检查连续 2 次没跑成`)) ?? false, { timeoutMs: Math.max(60_000, 720_000 - (Date.now() - created7b.ts)), label: 'scenario 7b: the failure notice (连续 2 次没跑成)', everyMs: 5000 }) } catch (e) { log('scenario7b', `no notice: ${e?.message ?? e}`) }
    }
    noticeSent7b = Boolean(noticeOut7b)
    await sleep(5_000)
    const out7bB = forJob(sendsTo(OWNER, s7b), n7b)
    const checks7b = pluginEvents().filter((e) => e.event === 'follow-check' && e.job === n7b && e.ts >= s7b)
    const notices7b = pluginEvents().filter((e) => e.event === 'follow-notice' && e.job === n7b && e.ts >= s7b)
    const wakes7b = pluginEvents().filter((e) => e.event === 'follow-wake' && e.job === n7b && e.ts >= s7b)
    // Job #n7's create turn is the first dispatch turn after this job's own: it is the one turn (and the one end-text skip) allowed here.
    const turn7No = turnsOf(dispatchSession).find((x) => x.ts > createTurn7b)?.turn
    const notJob7Turn = (e) => !(e.session === dispatchSession && e.turn === turn7No)
    const turnsAfter7b = pluginEvents().filter((e) => e.event === 'turn' && e.ts > createTurn7b && notJob7Turn(e))
    // From one second after the create turn's end: its own end text is skipped there (plugin-sent-this-turn: the plugin already sent the read-back).
    const held7b = pluginEvents().filter((e) => (e.event === 'hold' || e.event === 'skip') && e.ts > createTurn7b + 1_000 && notJob7Turn(e))
    const j7b = jobOf(n7b)
    const kindText7b = FAILURE_TEXT[j7b?.lastFailure?.kind] ?? '原因未知'
    const noticeMin7b = noticeOut7b ? ((noticeOut7b.ts - created7b.ts) / 60_000).toFixed(1) : '-'
    unless7b(`within 12 minutes of the job's creation (two intervals: the first failure, then the second) ONE outbound to the owner carries the notice for job #${n7b} (连续 2 次没跑成, /follow stop ${n7b}) and names the failure kind (${kindText7b}); it came ${noticeMin7b} min after the creation; exactly two outbound for the job since the request`, Boolean(noticeOut7b) && noticeOut7b.ts - created7b.ts <= 720_000 && bodyText(noticeOut7b).includes(`/follow stop ${n7b}`) && bodyText(noticeOut7b).includes(kindText7b) && out7bB.length === 2, `${out7bB.length} outbound of job #${n7b} since the request (read-back + notice expected): ${out7bB.map((o) => `${((o.ts - s7b) / 60_000).toFixed(1)}min ${JSON.stringify(bodyText(o).slice(0, 80))}`).join(' | ') || 'none'}; follow-check: ${checks7b.map((c) => `${c.outcome ?? c.reason}×${c.failures}`).join(', ') || 'none'}`)
    unless7b(`the log has exactly one follow-notice for job #${n7b}, outcome send, at the 2nd failed check (failures=2); nothing held or skipped after the create turn (job #${n7}'s own create turn excepted)`, notices7b.length === 1 && notices7b[0].outcome === 'send' && notices7b[0].failures === 2 && held7b.length === 0, `follow-notice: ${notices7b.map((x) => `${x.outcome}${x.reason ? ` {${x.reason}}` : ''} failures=${x.failures}`).join(', ') || 'none'}; held/skipped after the create turn: ${held7b.map((h) => `${h.event}${h.reason ? ` {${h.reason}}` : ''}`).join(', ') || 'none'}`)
    unless7b(`a check that fails only AFTER a successful first check wakes nothing and spends no turn: no follow-wake for job #${n7b}, no turn after its create turn (job #${n7}'s own create turn excepted), no new session, and every check since the request failed`, wakes7b.length === 0 && turnsAfter7b.length === 0 && sessionIds().length === sessionsBefore7b && checks7b.length >= 2 && checks7b.every((c) => c.outcome === 'failed'), `follow-wake ${wakes7b.length}${wakes7b.map((w) => ` {${w.reason ?? 'wake'}}`).join('')}; turns after the create turn: ${turnsAfter7b.length}${turnsAfter7b.map((t) => ` (session ${sid(t.session)}, turn ${t.turn})`).join('')}; sessions ${sessionIds().length} (before the request ${sessionsBefore7b}); follow-check: ${checks7b.map((c) => `${c.outcome ?? c.reason}×${c.failures}`).join(', ') || 'none'}`)
    const gap7b = j7b?.nextCheckAt && noticeOut7b ? (j7b.nextCheckAt - noticeOut7b.ts) / 60_000 : NaN
    unless7b(`jobs.json row #${n7b}: checkFailures 2, failureNotified true, failureStreak 1 (the first run of failures after a successful check), lastFailure.kind recorded, status active, nextCheckAt at least 9 minutes after the notice`, Boolean(j7b) && j7b.checkFailures === 2 && j7b.failureNotified === true && j7b.failureStreak === 1 && typeof j7b.lastFailure?.kind === 'string' && j7b.status === 'active' && gap7b >= 9, `checkFailures ${j7b?.checkFailures}, failureNotified ${j7b?.failureNotified}, failureStreak ${j7b?.failureStreak}, status ${j7b?.status}, nextCheckAt ${Number.isNaN(gap7b) ? 'no notice to measure from' : `${gap7b.toFixed(1)} min after the notice`}; lastFailure ${JSON.stringify(j7b?.lastFailure ?? null).slice(0, 120)}`)
    // ---- The owner stops it by command: the plugin answers, the job closes, nothing else leaves ------------------------------------
    const STOP7B = `/follow stop ${n7b}`
    const s7c = Date.now()
    deliver(OWNER, STOP7B)
    const cancel7b = await waitFor(() => pluginEvents().find((e) => e.event === 'follow-cancel' && e.job === n7b && e.ts >= s7c) ?? false, { timeoutMs: 60_000, label: 'scenario 7b: follow-cancel', everyMs: 500 })
    await waitFor(() => sendsTo(OWNER, s7c).length >= 1, { timeoutMs: 60_000, label: 'scenario 7b: the closed reply', everyMs: 1000 })
    await sleep(15_000)
    const turns7c = turnsOf(dispatchSession).filter((x) => x.ts >= s7c)
    const out7c = sendsTo(OWNER, s7c)
    const held7c = pluginEvents().filter((e) => (e.event === 'hold' || e.event === 'skip') && e.ts >= s7c)
    const out7bBefore = forJob(sendsTo(OWNER, s7b, s7c), n7b)
    check('7b', 'plugin', `「${STOP7B}」 closes job #${n7b} by command: follow-cancel reason by-command, status closed`, jobOf(n7b)?.status === 'closed' && cancel7b.reason === 'by-command', `status ${jobOf(n7b)?.status}; follow-cancel reason ${cancel7b.reason}`)
    check('7b', 'plugin', `the owner gets exactly one reply to 「${STOP7B}」: 「跟进任务 #${n7b} 已关闭」, not held, nothing skipped, no dispatch turn`, out7c.length === 1 && bodyText(out7c[0]).trim() === `跟进任务 #${n7b} 已关闭` && !held7c.length && turns7c.length === 0, `${out7c.length} outbound: ${out7c.map((o) => JSON.stringify(bodyText(o).slice(0, 60))).join(' | ') || 'none'}; held/skipped: ${held7c.length}; dispatch turns since: ${turns7c.length}`)
    check('7b', 'plugin', `the notice was the only extra outbound of job #${n7b} before the stop reply: read-back, notice, nothing else of this job until then (job #${n7}'s traffic in between is not this job's)`, loud7b === true ? out7bBefore.length === 2 && /连续 2 次没跑成/.test(bodyText(out7bBefore[1])) : null, loud7b === true ? `${out7bBefore.length} outbound of job #${n7b} between the request and 「${STOP7B}」: ${out7bBefore.map((o) => JSON.stringify(bodyText(o).slice(0, 60))).join(' | ') || 'none'}` : `${notRun7b}; ${sendsTo(OWNER, s7b, s7c).length} outbound before the stop in all`)
    }
    // ---- Last: the whole run's outbound traffic, no time window --------------------------------------------------------
    // The per-scenario rows sample their own window. This one counts everything the fake gateway was asked to publish: a
    // retry, a digest or a second push that arrives late shows up here and nowhere else. Expected: read-back, push, reply,
    // read-back of the second job, the command's reply, the help reply, then the two failure jobs (7b created first, both
    // alive at once, 7 closed first): read-back of 7b, read-back of 7, 7's failure notice, 7's stop reply, 7b's failure
    // notice, 7b's stop reply.
    const every = GW.sends
    const judged = Boolean(ran3 && dotExercised)
    const expected = 6 + (created7b ? 2 : 0) + (noticeSent7b ? 1 : 0) + (created7 ? 2 : 0) + (noticeSent ? 1 : 0)
    const listing = 'read-back, push, reply, read-back, command reply, help reply' + (created7b ? `, read-back of the later-failure job` : '') + (created7 ? `, read-back of the missing-file job${noticeSent ? ', failure notice' : ''}, stop reply` : '') + (created7b ? `${noticeSent7b ? ', failure notice of the later-failure job' : ''}, stop reply of the later-failure job` : '')
    check('last', 'plugin', `the whole run published exactly ${expected} messages, all to the owner (${listing})`, judged ? every.length === expected && every.every((s) => s.kind === 'users' && s.openid === OWNER) : null, judged ? `${every.length} message(s): ${every.map((s) => `${s.kind}:${s.openid} ${JSON.stringify(bodyText(s).slice(0, 40))}`).join(' | ') || 'none'}` : `not judged: ${ran3 ? 'the dispatch turn did not end with a lone dot' : 'scenario 3 did not run'}`)

    process.exitCode = await report()
  } catch (e) {
    log('fatal', e?.stack ?? String(e))
    // A fatal error is a failed plugin row, never INCONCLUSIVE: the row of the step that threw was never recorded, so
    // report() would otherwise see only missing precondition rows and call the run inconclusive.
    check('fatal', 'plugin', 'every scenario ran to its end', false, String(e?.message ?? e).slice(0, 200))
    process.exitCode = 1
    try { process.exitCode = await report() } catch (e2) { log('report', `no table: ${e2?.message ?? e2}`) }
  } finally {
    await cleanup()
  }
}

/**
 * Print the verdict table, then write the report. FAIL (1) when a plugin row failed. INCONCLUSIVE (2) when every plugin row
 * passed but a precondition row failed or was not run: such a run says nothing about the plugin. PASS (0) otherwise.
 * The table is printed before anything that can fail and the steps around it are best-effort, so no failing step keeps the
 * table back or skips the cleanup that follows. Returns the run's exit code.
 */
async function report() {
  const sessions = []
  const dispatchLog = { turns: [] }
  try {
    // The host flushes its session logs when it stops.
    await stopHost()
    await sleep(1500)
    sessions.push(...sessionIds().map((id) => [id, tabulate(sessionEvents(id))]).filter(([, s]) => s.turns.length))
    if (dispatchSession) {
      dispatchLog.turns = tabulate(sessionEvents(dispatchSession)).turns
      const inboundTurns = dispatchLog.turns.filter((t) => t.imInbound > 0)
      // The session log is the last word on scenario 4b: a `/follow` message that reached the model would be a user/message here.
      const slashTurns = sessionEvents(dispatchSession).filter((e) => e.type === 'user/message' && textOf(e.data).includes('/follow')).length
      const first = dispatchLog.turns[0]?.tools[0]
      check('1', 'plugin', 'follow_create was the FIRST tool call of the dispatch session (session log)', first === 'follow_create', `tool calls of turn 1: ${JSON.stringify(dispatchLog.turns[0]?.tools ?? [])}`)
      const turnsText = n7 === undefined ? 'three model turns (create, cancel, create)' : n7b === undefined ? 'four model turns (create, cancel, create, create for the missing file)' : 'five model turns (create, cancel, create, create for the later-failure job, create for the missing file)'
      check('wire', 'plugin', `the ${turnsText} show the owner message as user/message with source.kind=im (the evidence the log fallback reads); no turn ever saw \`/follow\``, inboundTurns.length === (n7 === undefined ? 3 : n7b === undefined ? 4 : 5) && slashTurns === 0, `${dispatchLog.turns.length} turn(s) in ${sid(dispatchSession)}, ${inboundTurns.length} with an IM-sourced user/message, ${slashTurns} user/message with /follow`)
    }
  } catch (e) {
    check('wire', 'plugin', 'the session logs were read after the host stopped', false, String(e?.message ?? e))
  }
  const failed = rows.filter((r) => r.group === 'plugin' && r.pass === false)
  const missing = rows.filter((r) => r.pass !== true)
  const [verdict, code] = failed.length > 0 ? ['FAIL', 1] : missing.length > 0 ? ['INCONCLUSIVE', 2] : ['PASS', 0]
  const why = verdict === 'FAIL' ? `plugin row(s) failed: ${failed.map((r) => `[${r.scenario}] ${r.assertion}`).join('; ')}`
    : verdict === 'INCONCLUSIVE' ? `precondition row(s) failed or did not run, so this run does not judge the plugin; rerun: ${missing.map((r) => `[${r.scenario}] ${r.assertion}`).join('; ')}`
      : `${rows.length} rows`
  log('verdict', `${verdict} (exit ${code}): ${why}`)
  console.log(`\n${tableOf()}\n\n${verdict}: ${why}`)
  try { writeNotes(verdict, code, why, sessions, dispatchLog) } catch (e) { log('report', `${NOTES} not written: ${e?.message ?? e}`) }
  return code
}

/** The report file. Identification of the checkout is best-effort: a copy without .git still gets its table. */
function writeNotes(verdict, code, why, sessions, dispatchLog) {
  const best = (fn) => { try { return fn() } catch { return 'unknown' } }
  const git = (args) => best(() => run('git', args).stdout.trim())
  const report = [
    '# e2-inbound — the real inbound path on an isolated host',
    '',
    `- date: ${new Date().toISOString()}`,
    `- repo: ${ROOT} @ ${git(['rev-parse', '--short', 'HEAD'])}, working tree ${git(['status', '--short']).split('\n').filter(Boolean).length} changed paths`,
    `- host: dsh ${best(() => run('dsh', ['--version']).stdout.trim())}, DSH_HOME=${HOME}, web port ${PORT}, fake QQ platform ${GW_BASE}, ${PROVIDER}/${MODEL}`,
    `- verdict: ${verdict} (exit ${code}) — ${rows.filter((r) => r.pass === true).length}/${rows.length} rows pass, ${rows.filter((r) => r.group === 'plugin' && r.pass === false).length} plugin rows failed`,
    `- why: ${why}`,
    `- job: #${n ?? '-'}, dispatch session ${dispatchSession ?? '(none)'}, task session ${taskSession ?? '(none)'}`,
    `- job: #${n ?? '-'} (second job for the command: #${n2 ?? '-'}), dispatch session ${dispatchSession ?? '(none)'}, task session ${taskSession ?? '(none)'}`,
    `- jobs of the failure scenarios: #${n7b ?? '-'} (7b: first check ok, later failures), #${n7 ?? '-'} (7: never ran)`,
    '',
    '## Assertions',
    '',
    tableOf(),
    '',
    '## Token cost per turn (session logs, read after the host stopped)',
    '',
    usageTable(sessions),
    '',
    '## What the test renderer was offered (e2e/turn-text.jsonl)',
    '',
    ...readJsonl(OUTPUT_LOG).map((e) => `- session ${sid(e.session)} turn ${e.turn}: ${JSON.stringify({ ...e, session: undefined, ts: undefined })}`),
    '',
    '## Every outbound message the host published (fake gateway REST)',
      '',
      ...GW.sends.map((s, i) => `- #${i + 1} ${s.kind}:${s.openid} msg_type=${s.body?.msg_type} msg_id=${s.body?.msg_id ?? '-'} msg_seq=${s.body?.msg_seq ?? '-'} — ${JSON.stringify(bodyText(s).slice(0, 160))}`),
      '',
    '## Fake gateway REST log',
      '',
      ...GW.rest.map((r) => `- ${r.method} ${r.path} ${r.auth}${r.id ? ` → ${r.id}` : ''}`),
      '',
    '## Plugin events (logs/im-push.jsonl)',
      '',
      '```',
      ...pluginEvents().map((e) => JSON.stringify(e).slice(0, 300)),
      '```',
      '',
    '## Dispatch session, per turn (from the session log)',
      '',
      ...dispatchLog.turns.map((t) => `- turn ${t.turn}: ${t.steps} step(s), tools ${JSON.stringify(t.tools)}, IM-sourced user messages ${t.imInbound}, model text ${JSON.stringify(t.texts.join(' ').slice(0, 200))}, end ${t.end?.kind ?? JSON.stringify(t.end)}`),
      '',
    '## Driver log',
      '',
      '```',
      ...driverLog,
      '```',
    ''].join('\n')
  if (NOTES) { mkdirSync(dirname(NOTES), { recursive: true }); writeFileSync(NOTES, report); log('notes', `wrote ${NOTES}`) }
}

let cleaning
/** Everything this run started or wrote. Each step on its own, so one that fails cannot leave the rest behind. Idempotent. */
function cleanup() {
  return (cleaning ??= (async () => {
    await stopHost()
    try { stopGateway() } catch (e) { log('cleanup', `gateway: ${e?.message ?? e}`) }
    // The model's check scripts keep their state in /tmp/follow-*.state (outside DSH_HOME): remove what this run created, or
    // the next run's first check would compare against it.
    try {
      for (const f of readdirSync('/tmp').filter((f) => f.startsWith('follow-') && f.endsWith('.state'))) {
        const p = join('/tmp', f)
        if (statSync(p).mtimeMs >= T0) rmSync(p)
      }
    } catch (e) { log('cleanup', `state files: ${e?.message ?? e}`) }
    if (!KEEP) {
      try { rmSync(HOME, { recursive: true, force: true }); log('cleanup', `removed ${HOME}`) } catch (e) { log('cleanup', `${HOME} not removed: ${e?.message ?? e}`) }
    }
  })())
}

// Ctrl-C or a termination signal: the host and the gateway must not outlive the driver.

main().catch((e) => { log('fatal', e?.stack ?? String(e)); process.exitCode = 1 })
