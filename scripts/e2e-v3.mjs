#!/usr/bin/env node
// DESIGN-v3 §4 acceptance item 2, end to end on an isolated host: from a job's creation to a pushed report,
// every turn of the task session must cost < 1,000 input tokens and take exactly one step.
//
// Steps: npm run check → npm pack → fresh DSH_HOME → dsh plugin add <tarball> → one patch (the two deploy/
// preset fragments, the provider, the default model, a stub plugin, the plugin itself) → dsh web on E2E_PORT
// → owner inbound (im/stored) → job created → check output changes (hit) → changes again (miss) → usage read
// from the session logs → notes table → host stopped, DSH_HOME deleted.
//
// Needs the provider key in this process's environment (ZAI_CODING_CN_API_KEY, or E2E_API_KEY_ENV's name). It
// reaches the host through the environment only: never written to disk, never printed. No real IM: the stub
// answers every send with `failed`, so the plugin records a result that is not `confirmed`.
//
//   ZAI_CODING_CN_API_KEY=… node scripts/e2e-v3.mjs
//   E2E_PORT=3139 E2E_HOME=/tmp/im-push-v3-home E2E_KEEP=1 E2E_SKIP_CHECK=1 \
//   E2E_NOTES=/Users/sarace/dev/research/personal-agent/notes/e1-v3-e2e.md

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOME = process.env.E2E_HOME ?? '/tmp/im-push-v3-home'
const PORT = Number(process.env.E2E_PORT ?? 3139)
const PROVIDER = process.env.E2E_PROVIDER ?? 'zai-coding-cn'
const MODEL = process.env.E2E_MODEL ?? 'glm-5.4'
const KEY_ENV = process.env.E2E_API_KEY_ENV ?? 'ZAI_CODING_CN_API_KEY'
const NOTES = process.env.E2E_NOTES ?? '/Users/sarace/dev/research/personal-agent/notes/e1-v3-e2e.md'
const KEEP = process.env.E2E_KEEP === '1'
const SKIP_CHECK = process.env.E2E_SKIP_CHECK === '1'
// E2E_INSTALL=link installs the repo path (whatever lib/ holds now) instead of packing it: harness debugging only.
const LINK = process.env.E2E_INSTALL === 'link'
// E2E_TARBALL=<path.tgz> installs an existing npm pack tarball (a build that was green earlier) instead of packing.
const TARBALL = process.env.E2E_TARBALL
// The plugin injects `im`, which only @deepseek-ai/dsh-im (inside the im bundle) provides; without bots it opens no connection.
const IM_BUNDLE = process.env.E2E_IM_BUNDLE ?? '@deepseek-ai/dsh-im-bundle@0.3.0-rc.4'
const INPUT_LIMIT = 1000
const E2E = join(HOME, 'e2e')
const CHECK = join(E2E, 'check.sh')
const CHECK_NEXT = join(E2E, 'check.sh.next')
const STUB_SENT = join(HOME, 'stub-sent.jsonl')
const PLUGIN_LOG = join(HOME, 'logs', 'im-push.jsonl')
const T0 = Date.now()
const driverLog = []

const log = (step, msg) => {
  const line = `[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${step}: ${msg}`
  console.log(line)
  driverLog.push(line)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readText = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const readJsonl = (p) => readText(p).split('\n').flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })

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

// The stub follows spike/x2-e2e-stub.ts: the real ImService, satori intake, im/message waterfall and dispatcher
// stay; only im.send is replaced on the instance, so pushes land in $DSH_HOME/stub-sent.jsonl with the answer
// `failed` (no IM transport, nothing leaves the host). The owner's request arrives as a satori frame from bot
// stub:1 / chat user:owner / sender owner, dispatched to the `im-push` preset like a platform message. A file
// dropped at e2e/check.sh.next is moved over the job's check script so the driver controls what the check prints.
// The owner asks for the check's full output every run: a model that swallows successful output (its own state file)
// would make a non-matching change invisible, and the miss path would never wake the task session.
const OWNER = process.env.E2E_OWNER_TEXT ?? '盯着构建有没有失败，有结果告诉我。检查脚本用 ' + CHECK + '，每 5 分钟跑一次，每次都完整输出它的结果（成功也输出，不要自己记状态或去重）；只在构建失败时告诉我，其他变化不要推。'
const DISPATCH = { agentPreset: 'im-push', provider: PROVIDER, model: MODEL }
const STUB = `import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
export const name = 'e2e-stub'
export const inject = ['im', 'satori']
const OWNER = __OWNER__
const DISPATCH = __DISPATCH__
export function apply(ctx) {
  const home = process.env.DSH_HOME
  const out = home + '/stub-sent.jsonl'
  const rec = (r) => { try { appendFileSync(out, JSON.stringify({ ts: Date.now(), ...r }) + '\\n') } catch {} }
  const toText = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map(toText).join('') : c && typeof c === 'object' ? (c.text ?? (c.children ? toText(c.children) : '')) : ''
  const im = ctx.im
  const orig = im.send
  im.send = async (k, content, options) => {
    const text = toText(content)
    rec({ event: 'send', key: k, op: options?.operationId, quote: options?.quote, text })
    return { status: 'failed', error: 'e2e stub: no IM transport' }
  }
  mkdirSync(home + '/wd', { recursive: true })
  const off = im.sources.provide({ id: 'e2e', bot: 'stub:1', writable: true, store: 'all', dispatch: { ...DISPATCH, cwd: home + '/wd' } })
  rec({ event: 'provided', sources: im.sources.list().map((s) => s.id) })
  const bot = { id: 'stub:1', selfId: 'stub:1', platform: 'stub', adapter: 'stub', sn: 0, sid: 'stub:1', status: 1, user: { id: 'stub:1', name: 'stub' }, hidden: false, error: undefined, internal: null, callbacks: { dispatchButton: async () => {}, dispatchSelect: async () => {}, dispatchCheck: async () => {} } }
  ctx.satori.bots.push(bot)
  ctx.effect(() => () => { const i = ctx.satori.bots.indexOf(bot); if (i >= 0) ctx.satori.bots.splice(i, 1) })
  const inbound = (text) => {
    const id = randomUUID()
    rec({ event: 'inbound', text, id })
    const frame = { type: 'message', bot, event: { id }, message: { id, chat: { id: 'user:owner', type: 'direct' }, sender: { id: 'owner', name: 'owner' }, content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: text }, children: [] }] }, mentions: { self: false, all: false, users: [] }, time: Date.now(), referrer: undefined } }
    try { Promise.resolve(ctx.emit('satori/receive', frame)).then(() => rec({ event: 'received', id }), (e) => rec({ event: 'receive-error', id, error: String(e?.stack ?? e) })) } catch (e) { rec({ event: 'receive-error', id, error: String(e?.stack ?? e) }) }
  }
  const loader = ctx.get('loader')
  Promise.resolve(loader?.await?.()).then(() => { rec({ event: 'loader', settled: true }); setTimeout(() => inbound(OWNER), 2000) }, (e) => rec({ event: 'loader', settled: true, error: String(e) }))
  let target = home + '/e2e/check.sh'
  const next = home + '/e2e/check.sh.next'
  const timer = setInterval(() => {
    if (existsSync(home + '/e2e/target')) target = readFileSync(home + '/e2e/target', 'utf8').trim()
    if (!existsSync(next)) return
    const text = readFileSync(next, 'utf8')
    renameSync(next, target)
    rec({ event: 'script-changed', target, text })
  }, 500)
  timer.unref()
  ctx.effect(() => () => { clearInterval(timer); im.send = orig; off() })
}`
  .replace('__OWNER__', JSON.stringify(OWNER))
  .replace('__DISPATCH__', JSON.stringify(DISPATCH))

function writePatch() {
  return [
    '# generated by scripts/e2e-v3.mjs — isolated host only',
    // New entries go under one `insert:` list (top-level `- id:` only patches entries that already exist).
    '- insert:',
    fragment('im-push.patch.yml'),
    fragment('im-push-task.patch.yml'),
    '    - id: e2e-stub',
    `      name: ${JSON.stringify(join(HOME, 'e2e-stub.mjs'))}`,
    '      inject: [im]',
    '    - id: im-push',
    "      name: 'dsh-im-push'",
    '      inject: [im, schedule, tools]',
    '      config:',
    "        bot: 'stub:1'",
    "        ownerOpenId: owner",
    "        preset: im-push",
    "        taskPreset: im-push-task",
    "        timeZone: Asia/Hong_Kong",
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

const script = (line, code = 0) => `#!/bin/sh\necho "${line}"\n# empty: 构建没跑\nexit ${code}\n`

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
    writeFileSync(CHECK, script('BUILD OK: 412 tests passed in 45s'), { mode: 0o700 })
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
  })
}

function startHost() {
  writeFileSync(join(HOME, 'e2e-stub.mjs'), STUB)
  const patch = join(HOME, 'e2e.patch.yml')
  writeFileSync(patch, writePatch())
  const env = { ...process.env, DSH_HOME: HOME }
  const composed = run('dsh', ['--patch', patch, '--profile', 'web', '--dump-config'], { env }).stdout
  for (const needle of ['im-push-task', 'agent-default-model', 'e2e-stub', 'follow_report']) if (!composed.includes(needle)) throw new Error(`composed config lacks ${needle}`)
  log('host', `composed config ${composed.length} chars, ${composed.split('\n').length} lines`)
  const logFd = openSync(join(HOME, 'host.log'), 'w')
  const child = spawn('dsh', ['web', '--patch', patch, '--port', String(PORT), '--no-open'], { cwd: HOME, env, stdio: ['ignore', logFd, logFd] })
  const host = { child, exit: null }
  child.on('exit', (code, signal) => { host.exit = { code, signal } })
  return host
}

async function stopHost(host) {
  if (!host) return
  if (!host.exit) {
    host.child.kill('SIGTERM')
    for (let i = 0; i < 40 && !host.exit; i++) await sleep(250)
    if (!host.exit) { host.child.kill('SIGKILL'); await sleep(1000) }
  }
  await waitFor(() => portFree(PORT), { timeoutMs: 15000, label: `port ${PORT} free`, everyMs: 500 })
  log('cleanup', `host exited ${JSON.stringify(host.exit)}, port ${PORT} free`)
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
  // The first record is the session header itself (agentPreset, cwd, delegationDepth).
  const header = events.find((e) => e.type === 'session') ?? {}
  const turns = []
  let cur
  for (const e of events) {
    const d = e.data ?? {}
    if (e.type === 'turn/start') { cur = { turn: d.turn, steps: 0, usage: {}, tools: [], headerTools: null, headerChars: 0, systemChars: 0, systemBlocks: [], withdrawn: [], userChars: 0, end: null, texts: [] }; turns.push(cur); continue }
    if (!cur) continue
    if (e.type === 'step/start') { cur.steps++; cur.usage[d.step] = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 } }
    else if (e.type === 'assistant/message') {
      const s = (cur.usage[d.step] ??= { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 })
      if (d.usage) for (const k of Object.keys(s)) s[k] = Math.max(s[k], d.usage[k] ?? 0)
      for (const c of d.message?.content ?? []) if (c.type === 'text' && c.text) cur.texts.push(c.text)
    } else if (e.type === 'tool/call') cur.tools.push(d.name)
    else if (e.type === 'request/header' && !cur.headerTools) { cur.headerTools = (d.header?.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean); cur.headerChars = JSON.stringify(d.header ?? {}).length }
    else if (e.type === 'system/message') {
      const blocks = (d.message?.content ?? []).map((c) => c.text ?? '')
      cur.systemChars += textOf(d.message).length
      cur.systemBlocks = blocks.map((b) => b.length)
      cur.withdrawn = WITHDRAWN_PROBES.filter(([, probe]) => blocks.some((b) => b.includes(probe))).map(([name]) => name)
    }
    else if (e.type === 'user/message') cur.userChars += textOf(d).length
    else if (e.type === 'turn/end') cur.end = d.reason
  }
  return { header, turns }
}

const verdict = (t) => t.steps === 1 && Object.values(t.usage).every((u) => u.inputTokens < INPUT_LIMIT) ? 'PASS' : 'FAIL'
// Sections src/task-preset.ts withdraws, each recognised by a literal from its text in the shipped DSH.
const WITHDRAWN_PROBES = [['context:file-reference', 'Tokens prefixed with @ are paths'], ['computer-use:dsh-cua', 'accessibility tree operations'], ['timeline:planning', 'Timeline'], ['team:policy', 'Agent Teams'], ['tool:session-query', 'session_search'], ['harness:source', 'run_code'], ['app:web-surface', 'DeepSeek Harness Web GUI'], ['ui:deliverable-file-references', 'Prefer showing the primary results']]

function table(session) {
  const rows = ['| turn | steps | step | inputTokens | cacheRead | output | input+cacheRead | tool calls | end | verdict |', '|---|---|---|---|---|---|---|---|---|---|']
  for (const t of session.turns) {
    const steps = Object.keys(t.usage).sort((a, b) => a - b)
    const tools = t.tools.join(', ') || '–'
    const end = t.end?.kind ?? JSON.stringify(t.end)
    if (steps.length === 0) rows.push(`| ${t.turn} | ${t.steps} | – | – | – | – | – | ${tools} | ${end} | ${verdict(t)} |`)
    for (const s of steps) { const u = t.usage[s]; rows.push(`| ${t.turn} | ${t.steps} | ${s} | ${u.inputTokens} | ${u.cacheReadTokens} | ${u.outputTokens} | ${u.inputTokens + u.cacheReadTokens} | ${tools} | ${end} | ${verdict(t)} |`) }
  }
  return rows.join('\n')
}

async function main() {
  await preflight()
  const host = startHost()
  try {
    log('host', `GET / → ${await waitFor(() => httpStatus(PORT), { timeoutMs: 120_000, label: 'host to answer HTTP', everyMs: 2000 })}`)
    const creates = () => readJsonl(PLUGIN_LOG).filter((e) => e.event === 'follow-create')
    const created = await waitFor(() => {
      const c = creates()
      const last = c.at(-1)
      if (!last) return false
      // Attempts can fail before the model corrects its call; only the latest attempt decides.
      if (last.outcome !== 'ok') throw new Error(`follow-create failed: ${last.reason}`)
      return last
    }, { timeoutMs: 300_000, label: 'follow-create ok' })
    log('job', `created #${created.job}: ${created.reason}`)
    const jobsFile = join(HOME, 'im-push', 'jobs.json')
    const job = await waitFor(() => (JSON.parse(readText(jobsFile) || '{}').jobs ?? []).find((j) => j.n === created.job), { timeoutMs: 20_000, label: 'job in jobs.json' })
    const checkPath = job.check?.kind !== 'script' ? CHECK : job.check.path.startsWith('/') ? job.check.path : join(HOME, 'im-push', 'checks', job.check.path)
    // The model may wrap e2e/check.sh in its own script (checks/job-N.run); the driver only ever swaps check.sh,
    // because changing the registered script's bytes makes the plugin report "script modified" instead of the output.
    writeFileSync(join(E2E, 'target'), CHECK)
    log('job', `check ${checkPath} (model-written: ${checkPath !== CHECK}; driver swaps ${CHECK}), every ${job.everyMinutes}m, end ${JSON.stringify(job.end)}, rules ${JSON.stringify((job.notify?.rules ?? []).map((r) => r.text))}`)
    const sends = () => readJsonl(STUB_SENT).filter((e) => e.event === 'send')
    const pushes = (since, until = Infinity) => sends().filter((e) => e.ts >= since && e.ts < until && String(e.op ?? '').startsWith('follow-report'))
    // The plugin logs follow-wake twice per wake: the wake itself (carries the schedule `op`, reason changed /
    // script-failed) and, after the turn, the outcome (carries `turn`, outcome silent / failed). Only the former counts.
    const wakeEvents = () => readJsonl(PLUGIN_LOG).filter((e) => e.event === 'follow-wake' && e.job === created.job && e.op !== undefined)
    const wakes = () => wakeEvents().length
    // The task session is created by the plugin at the first wake; its id is in the wake event. Turn ends are
    // counted from the plugin log (its `turn` event), because session.v4.jsonl.zstd is only complete once the
    // host has flushed it; the report is tabulated after the host is stopped.
    let sessionId
    const turnEnds = () => readJsonl(PLUGIN_LOG).filter((e) => e.event === 'turn' && e.session === sessionId).length
    // A phase ends when its check produced a wake and the woken turn ended — or when the check ran and produced
    // no wake at all (the model's own wrapper may print nothing unless the build fails; an unchanged check
    // costs zero turns, which is the better outcome for the miss phase).
    const lastCheckAt = () => (JSON.parse(readText(jobsFile) || '{}').jobs ?? []).find((j) => j.n === created.job)?.lastCheckAt ?? 0
    const waitTurn = (label, since) => waitFor(() => {
      sessionId ??= wakeEvents()[0]?.session
      const woken = wakeEvents().filter((w) => w.ts >= since).length
      if (!woken && lastCheckAt() > since && Date.now() - lastCheckAt() > 5000) return 'no-wake'
      return woken && turnEnds() >= wakeEvents().length ? 'turn' : false
    }, { timeoutMs: 660_000, label, everyMs: 3000 })

    // Phase 1 (miss): the output changes but the rule does not hit → one turn, zero pushes.
    const mStart = Date.now()
    writeFileSync(CHECK_NEXT, script('BUILD OK: 1300 tests passed in 61s', 0), { mode: 0o700 })
    log('phase1', 'check.sh.next written: BUILD OK, other numbers, exit 0 (no rule matches)')
    const mEnd = await waitTurn('phase 1: check ran (wake + turn end, or no wake)', mStart)
    await sleep(8000)
    const mPushes = pushes(mStart)
    log('phase1', `${mEnd}, session ${sessionId ?? '(none)'}, wake reason ${wakeEvents().at(-1)?.reason ?? 'none'}, pushes ${mPushes.length}`)
    // A silent turn must consume the wake: the next check of the same (unchanged) output must not wake again.
    const mWakes = wakeEvents().length
    const mChecked = lastCheckAt()
    const mNext = mEnd === 'turn' ? await waitFor(() => (lastCheckAt() > mChecked + 60_000 ? (wakeEvents().length > mWakes ? 'woke' : 'ran') : false), { timeoutMs: 480_000, label: 'phase 1b: next check ran', everyMs: 3000 }) : 'skipped'
    const mRewoke = mNext === 'woke'
    log('phase1b', `next check after the miss: ${mEnd === 'turn' ? (mRewoke ? 'WOKE AGAIN' : 'no wake') : 'skipped (the miss itself never woke)'}; pushes since miss: ${pushes(mStart).length}`)

    // Phase 2 (hit): the output changes and the rule hits → one turn, one report push (the job then ends).
    const hStart = Date.now()
    writeFileSync(CHECK_NEXT, script('BUILD FAILED: 3 tests broken in package foo', 1), { mode: 0o700 })
    log('phase2', 'check.sh.next written: BUILD FAILED, exit 1')
    const hEnd = await waitTurn('phase 2: changed wake + turn end', hStart)
    await sleep(8000)
    const hPushes = pushes(hStart)
    log('phase2', `${hEnd}, wake reason ${wakeEvents().at(-1)?.reason}, pushes ${hPushes.length}`)
    if (hEnd !== 'turn') throw new Error('phase 2 produced no wake: the hit script did not reach the task session')

    log('report', 'stopping the host so the session log is flushed')
    await stopHost(host)
    await sleep(1500)
    const task = tabulate(sessionEvents(sessionId))
    if (!task.turns.length) throw new Error(`session log of ${sessionId} has no turns after the host stopped`)
    const others = sessionIds().filter((id) => id !== sessionId).map((id) => tabulate(sessionEvents(id))).filter((s) => s.turns.length)
    const pushesOk = mPushes.length === 0 && !mRewoke && pushes(mStart).length === 0 && hPushes.length >= 1
    const pass = task.turns.length >= 2 && task.turns.every(verdict) && pushesOk
    const git = (args) => run('git', args).stdout.trim()
    const one = (s) => s.turns.map((t) => `turn ${t.turn}: ${t.steps} step${t.steps === 1 ? '' : 's'}, input ${Object.values(t.usage).map((u) => u.inputTokens).join('+')}, tools ${JSON.stringify(t.tools)}`).join('; ')
    const report = [
      '# e1-v3-e2e — DESIGN-v3 §4 item 2 on an isolated host',
      '',
      `- date: ${new Date().toISOString()}`,
      `- repo: ${ROOT} @ ${git(['rev-parse', '--short', 'HEAD'])}, working tree ${git(['status', '--short']).split('\n').length} changed paths`,
      `- host: dsh ${run('dsh', ['--version']).stdout.trim()}, DSH_HOME=${HOME}, port ${PORT}, ${PROVIDER}/${MODEL}`,
      `- verdict: ${pass ? 'PASS' : 'FAIL'} — tokens/steps: ${task.turns.filter(verdict).length}/${task.turns.length} task turns have one step and < ${INPUT_LIMIT} input tokens; pushes: miss phase ${mPushes.length} (want 0), hit phase ${hPushes.length} (want ≥1); re-wake on the next unchanged check: ${mRewoke ? 'YES (want no)' : 'no'}`,
      `- task session: ${sessionId}, preset ${task.header.agentPreset ?? '?'}`,
      `- criterion: every task turn has steps === 1 and every step's usage.inputTokens < ${INPUT_LIMIT} (inputTokens is the uncached part; cacheReadTokens listed separately)`,
      '',
      '## Task session, per turn',
      '',
      table(task),
      '',
      '## Prompt composition (chars, from the session log)',
      '',
      ...task.turns.flatMap((t) => [`- turn ${t.turn}: tools JSON ${t.headerChars}, system ${t.systemChars} (blocks ${JSON.stringify(t.systemBlocks)}), user ${t.userChars}; tools offered ${JSON.stringify(t.headerTools)}; withdrawn sections still present: ${t.withdrawn.join(', ') || 'none'}; model text: ${JSON.stringify(t.texts.join(' ').slice(0, 200))}`]),
      '',
      '## Pushes (stub sends whose op starts with follow-report)',
      '',
      `- phase 2 (BUILD FAILED, rule hit): ${hPushes.length}${hPushes.map((p) => ` — ${String(p.text).slice(0, 200).replace(/\n/g, ' ')}`).join('')}`,
      `- phase 1 (BUILD OK, no rule matches): ${mPushes.length}; wakes for the miss: ${mWakes} (${mEnd}); the next unchanged check ${mRewoke ? 'WOKE AGAIN' : 'did not wake'}`,
      `- every send: ${sends().map((p) => `${p.op ?? '(no op)'}:${String(p.text).slice(0, 60).replace(/\n/g, ' ')}`).join(' | ') || 'none'}`,
      '',
      '## Plugin events (logs/im-push.jsonl)',
      '',
      '```',
      ...readJsonl(PLUGIN_LOG).map((e) => JSON.stringify(e).slice(0, 300)),
      '```',
      '',
      '## Other sessions (dispatch; context only, not part of the criterion)',
      '',
      ...others.map((s) => `- preset ${s.header.agentPreset ?? '?'}: ${one(s)}`),
      '',
      '## Driver log',
      '',
      '```',
      ...driverLog,
      '```',
      '',
      '## How to run',
      '',
      '```sh',
      'cd /Users/sarace/dev/dsh-im-push && ZAI_CODING_CN_API_KEY=… node scripts/e2e-v3.mjs',
      '```',
      ''].join('\n')
    if (NOTES) { mkdirSync(dirname(NOTES), { recursive: true }); writeFileSync(NOTES, report); log('notes', `wrote ${NOTES}`) }
    console.log('\n' + report)
    process.exitCode = pass ? 0 : 1
  } finally {
    await stopHost(host)
    if (!KEEP) { rmSync(HOME, { recursive: true, force: true }); log('cleanup', `removed ${HOME}`) }
  }
}

main().catch((e) => { log('fatal', e?.stack ?? String(e)); process.exitCode = 1 })
