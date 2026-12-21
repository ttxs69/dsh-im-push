import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { BASELINE_CHARS, CHECK_TIMEOUT_MS, CREATE_CHECK_TIMEOUT_MS, resolveCheckPath, type Check } from './jobs.ts'

/** Every extension a landed script can carry; removeScript goes through them, since the row is not at hand there. */
export const SCRIPT_EXTENSIONS = ['run', 'mjs', 'cjs', 'py'] as const

/**
 * File name of job n's script inside the checks directory, by interpreter family. node execs a file by its extension (`.run`
 * is ERR_UNKNOWN_FILE_EXTENSION): a static `import`, `import.meta`, `export` or top-level `await` lands as .mjs, anything else (require, dynamic
 * import()) as .cjs. python lands as .py. The shells keep .run.
 */
export function scriptFile(n: number, interpreter: string, source: string): string {
  const family = syntaxInterpreter(interpreter)
  const ext = family === 'node' ? (isEsm(source) ? 'mjs' : 'cjs') : family === 'python3' ? 'py' : 'run'
  return `job-${n}.${ext}`
}

/**
 * Whether node runs this source as an ES module: a static import, import.meta or export; or an `await` anywhere in a source that never
 * calls require or touches module/exports (top-level await is ESM, and in CommonJS `await` is only ever an identifier). Judged on the
 * source with comments and string literals blanked, since a require script may well say "import failed" or carry a commented-out import.
 */
export function isEsm(source: string): boolean {
  const code = blankStringsAndComments(source)
  const esmSyntax = /^\s*import(?![ \t]*\()/m.test(code) || /\bimport\.meta\b/.test(code) || /^\s*export\b/m.test(code)
  const cjsSyntax = /\brequire\s*\(|^\s*(?:module|exports)\b/m.test(code)
  return esmSyntax || (/\bawait\b/.test(code) && !cjsSyntax)
}

/** The source with comments and string/template literals replaced by spaces, line breaks kept. */
function blankStringsAndComments(source: string): string {
  let out = ''
  let i = 0
  const blank = (end: number): void => {
    out += source.slice(i, end).replace(/[^\n]/g, ' ')
    i = end
  }
  while (i < source.length) {
    const c = source[i]
    const next = source[i + 1]
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      blank(end < 0 ? source.length : end)
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      blank(end < 0 ? source.length : end + 2)
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1
      blank(Math.min(j + 1, source.length))
    } else {
      out += c
      i++
    }
  }
  return out
}

/** Directory prefixes an interpreter may live in once followed. Anything else (a repo's venv, node_modules) is refused. */
export function interpreterPrefixes(home: string = homedir()): string[] {
  return ['/bin/', '/usr/bin/', '/opt/homebrew/bin/', '/opt/homebrew/Cellar/', '/usr/local/bin/', join(home, '.pyenv/versions/'), join(home, '.nvm/versions/'), '/Library/Frameworks/Python.framework/']
}

export class ScriptError extends Error {}

export const sha256Of = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

/** Most stdout+stderr one run may produce; a run past it is cut and reported, never read as success. */
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

/** The first line: `#!` and an absolute path, no arguments. */
export function parseShebang(source: string): string {
  const first = source.split('\n', 1)[0] ?? ''
  if (source.length > 16 * 1024) throw new ScriptError('脚本源码超过 16 KB')
  if (!first.startsWith('#!')) throw new ScriptError('脚本首行必须是指向绝对路径的解释器，例如 #!/bin/sh')
  // The kernel reads the shebang byte for byte: a carriage return or a trailing blank makes the interpreter path wrong and exec fails with 127.
  if (/[\r\t ]$/.test(first)) throw new ScriptError('shebang 行尾不能有回车（CRLF）或空白，存成 LF 行尾')
  const interpreter = first.slice(2).trim()
  if (!first.startsWith('#!/') || interpreter === '' || /\s/.test(interpreter)) throw new ScriptError(`shebang 必须是不带参数的绝对路径解释器，不是 ${interpreter || '(空)'}`)
  return interpreter
}

/** realpath of the interpreter; throws ScriptError when it does not exist. */
export function realInterpreter(interpreter: string): string {
  try {
    return realpathSync(interpreter)
  } catch {
    throw new ScriptError(`解释器不存在：${interpreter}`)
  }
}

export function assertInterpreterAllowed(interpreter: string, home?: string): void {
  if (!interpreterPrefixes(home).some((p) => interpreter.startsWith(p))) throw new ScriptError(`解释器不在允许的目录内（${interpreter}），只允许：${interpreterPrefixes(home).join(' ')}`)
}

/** Every `# empty: …` comment, joined; the first-report prompt shows it when the script printed nothing. */
export function emptyNoteOf(source: string): string | undefined {
  const notes = source.split('\n').map((l) => /^\s*#\s*empty:\s?(.*)$/.exec(l)?.[1]?.trim()).filter((n): n is string => !!n)
  return notes.length === 0 ? undefined : notes.join('\n')
}

/** sha256 and realpath'd interpreter of a source text; the interpreter must be on the whitelist. */
export function describeSource(source: string, home?: string): { sha256: string; interpreter: string } {
  const interpreter = realInterpreter(parseShebang(source))
  assertInterpreterAllowed(interpreter, home)
  return { sha256: sha256Of(source), interpreter }
}

/** sha256 and interpreter of a file already on disk, without the whitelist; throws when it cannot be read or parsed. */
export function describeFile(path: string): { sha256: string; interpreter: string } {
  const source = readFileSync(path, 'utf8')
  return { sha256: sha256Of(source), interpreter: realInterpreter(parseShebang(source)) }
}

/** Where a script with this interpreter and source is landed. */
export const jobScriptPath = (dir: string, n: number, interpreter: string, source: string): string => resolveCheckPath(scriptFile(n, interpreter, source), dir)

/**
 * Land a model-written script as checks/job-<n>.<ext> (scriptFile), 0700, created fresh (a leftover of the same number,
 * whatever its extension, is removed first, then written with `wx`). Returns the Check the job row stores.
 */
export function writeScript(dir: string, n: number, source: string, opts: { args?: string[]; cwd?: string; home?: string } = {}): Check {
  const d = describeSource(source, opts.home)
  const file = jobScriptPath(dir, n, d.interpreter, source)
  removeScript(dir, n)
  writeFileSync(file, source, { mode: 0o700, flag: 'wx' })
  const script = { kind: 'script' as const, path: scriptFile(n, d.interpreter, source), ...d, ...(opts.args ? { args: opts.args } : {}), ...(opts.cwd ? { cwd: opts.cwd } : {}) }
  const emptyNote = emptyNoteOf(source)
  return emptyNote === undefined ? script : { ...script, emptyNote }
}

/**
 * Remove job n's script under every extension it may have landed with. Never throws: a file that is already gone, a directory
 * under the name, or an unlink the OS refuses is left alone, since callers run this on the close and rollback paths.
 */
export function removeScript(dir: string, n: number): void {
  for (const ext of SCRIPT_EXTENSIONS) {
    try {
      const file = resolveCheckPath(`job-${n}.${ext}`, dir)
      if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) continue
      unlinkSync(file)
    } catch {
      // Not ours to remove, or already gone.
    }
  }
}

const FILE = '{file}'
const STDIN = '{stdin}'
/** Interpreter basename → argv that parses a script without running it; `{file}` is replaced by the script path, `{stdin}` by its bytes on stdin. */
const SYNTAX_CHECK: Record<string, string[]> = {
  bash: ['-n', FILE],
  sh: ['-n', FILE],
  zsh: ['-n', FILE],
  node: ['--check', STDIN],
  python3: ['-c', 'import ast, sys; ast.parse(open(sys.argv[1], \'rb\').read())', FILE],
}
/** The interpreters a script may name, in the order the refusal lists them. */
export const SYNTAX_INTERPRETERS = Object.keys(SYNTAX_CHECK)

/**
 * The table key for an interpreter's realpath basename, or undefined when the plugin cannot vouch for it. The family is
 * what matters: Homebrew resolves python3 to python3.15 and node to node26.x, and a user may symlink either.
 */
export function syntaxInterpreter(interpreter: string): string | undefined {
  const name = basename(interpreter)
  if (/^python[\d.]*$/.test(name)) return 'python3'
  if (/^node\d*$/.test(name)) return 'node'
  return name === 'bash' || name === 'sh' || name === 'zsh' ? name : undefined
}
const SYNTAX_OUTPUT_MAX = 64 * 1024

export type SyntaxResult = { ok: true } | { ok: false; kind: 'unknown' | 'spawn' | 'timeout' | 'invalid'; error: string }

/**
 * Parse a landed script with its own interpreter, the way the run does it (no shell, the whitelist env, a bounded wait). An
 * interpreter without an entry is refused: a script the plugin cannot vouch for is not watched. `ast.parse` writes no bytecode.
 */
export function syntaxCheck(interpreter: string, file: string, opts: { timeoutMs?: number } = {}): Promise<SyntaxResult> {
  const name = basename(interpreter)
  const argv = SYNTAX_CHECK[syntaxInterpreter(interpreter) ?? '']
  if (argv === undefined) return Promise.resolve({ ok: false, kind: 'unknown', error: name })
  const timeoutMs = opts.timeoutMs ?? CREATE_CHECK_TIMEOUT_MS
  return new Promise((resolve) => {
    const chunks: string[] = []
    let bytes = 0
    let settled = false
    const finish = (r: SyntaxResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    let timedOut = false
    let child: ReturnType<typeof spawn>
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-child.pid!, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }, timeoutMs)
    // {stdin}: the gate does not depend on the extension a script lands with; node reads the bytes and detects CommonJS or
    // an ESM module itself. The run execs the landed file by its shebang (scriptFile picks the extension node accepts).
    const stdin = argv.includes(STDIN)
    try {
      child = spawn(interpreter, argv.map((x) => (x === FILE ? file : x === STDIN ? '/dev/stdin' : x)), { detached: true, stdio: [stdin ? openSync(file, 'r') : 'ignore', 'ignore', 'pipe'], env: { ...scriptEnv(), PYTHONDONTWRITEBYTECODE: '1' }, cwd: '/' })
    } catch (e) {
      clearTimeout(timer)
      return resolve({ ok: false, kind: 'spawn', error: String((e as Error)?.message ?? e) })
    }
    timer.unref?.()
    child.stderr!.on('data', (d: Buffer) => { bytes += d.length; if (bytes <= SYNTAX_OUTPUT_MAX) chunks.push(d.toString('utf8')) })
    child.on('error', (e) => finish({ ok: false, kind: 'spawn', error: String(e.message) }))
    child.on('close', (code) => {
      if (timedOut) return finish({ ok: false, kind: 'timeout', error: `timeout after ${timeoutMs}ms` })
      if (code === 0) return finish({ ok: true })
      finish({ ok: false, kind: 'invalid', error: chunks.join('').trim().slice(0, SYNTAX_OUTPUT_MAX) })
    })
  })
}

/** Why the file on disk no longer is the script that was created, or undefined. Compared before every run. */
export function scriptIntegrity(check: Check, dir: string): string | undefined {
  if (check.kind !== 'script' || check.sha256 === undefined || check.interpreter === undefined) return undefined
  let file: string
  try {
    file = jobScriptPath2(check, dir)
  } catch {
    return undefined // the path check reports this
  }
  try {
    const now = describeFile(file)
    if (now.sha256 !== check.sha256) return 'script modified since creation'
    if (now.interpreter !== check.interpreter) return 'interpreter changed since creation'
  } catch (e) {
    return `script unreadable: ${String((e as Error).message).slice(0, 120)}`
  }
  return undefined
}

const jobScriptPath2 = (check: Extract<Check, { kind: 'script' }>, dir: string): string => resolveCheckPath(check.path, dir)

/** Where a script looks up executables: never the host's PATH, which carries the dsh profile's node_modules/.bin. */
export const SCRIPT_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

/**
 * Every git config key a check script pins over an untrusted repo's .git/config: one command-scope pair each, good for that key only.
 * An empty value clears a list (helpers) or turns the program off. Residual: include / includeIf still pull in other files.
 *
 * core.gitProxy is the exception: git reads it through a config callback, and a callback takes the FIRST value it meets, so a repo's
 * own value wins over this command-scope pair whatever we pin here (`git config --get` shows the pin, the transport does not use it).
 * The real pin is GIT_ALLOW_PROTOCOL below: without `git` in the list a git:// URL is refused before the proxy is consulted.
 * The pin stays because it is harmless and makes the intent visible to `git config`.
 */
export const GIT_PINNED: readonly (readonly [string, string])[] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.sshCommand', '/usr/bin/ssh'],
  ['core.gitProxy', '/usr/bin/false'],
  ['core.editor', '/usr/bin/true'],
  ['sequence.editor', '/usr/bin/true'],
  ['core.askPass', ''],
  ['credential.helper', ''],
  ['gpg.program', '/usr/bin/true'],
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
]

/** What a check script may see of the host environment: a fixed PATH, the home dir, the locale, and git that runs nothing from the repo config. */
export function scriptEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: SCRIPT_PATH }
  if (process.env.HOME) env.HOME = process.env.HOME
  env.LANG = process.env.LANG ?? 'C.UTF-8'
  // No system or global git config file; nothing may stop on a prompt.
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_SYSTEM = '/dev/null'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_ASKPASS = '/usr/bin/true'
  // Only transports a check script has a reason to use. `git://` is out: it is the one transport that runs core.gitProxy, which a
  // repo config can set (see GIT_PINNED). `ext::` is refused by git itself.
  env.GIT_ALLOW_PROTOCOL = 'file:http:https:ssh'
  // The environment beats every config scope, so ssh is pinned twice: here and in GIT_PINNED.
  env.GIT_SSH_COMMAND = '/usr/bin/ssh'
  env.GIT_CONFIG_COUNT = String(GIT_PINNED.length)
  GIT_PINNED.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  // A python interpreter must not load the user site, nor .pth files from it.
  env.PYTHONNOUSERSITE = '1'
  env.PYTHONSAFEPATH = '1'
  return env
}

export type RunFailure = 'exit' | 'timeout' | 'spawn' | 'output-limit'

export interface ScriptResult {
  ok: boolean
  /** sha-256 prefix of stdout+stderr. */
  digest: string
  output: string
  /** How the run failed. */
  kind?: RunFailure
  /** The failure in a few words (`exit 3`, `timeout after 30000ms`); the caller scrubs before it cuts. */
  error?: string
}

export interface RunOptions {
  timeoutMs?: number
  /** Absolute path; the host's cwd when absent. */
  cwd?: string
}

/**
 * Run a script without a shell and with the whitelist env. Any failure (exit code, missing file, timeout, too much output) is reported,
 * never thrown. The verdict of a timed-out run is timeout whatever its exit code: the process group is killed.
 */
export function runScript(path: string, args: string[] = [], opts: RunOptions = {}): Promise<ScriptResult> {
  const timeoutMs = opts.timeoutMs ?? CHECK_TIMEOUT_MS
  return new Promise((resolve) => {
    const hash = createHash('sha256')
    const chunks: string[] = []
    let bytes = 0
    let kept = 0
    let cut: 'timeout' | 'output-limit' | undefined
    let spawnError: string | undefined
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const output = chunks.join('')
      const digest = hash.digest('hex').slice(0, BASELINE_CHARS)
      const fail = (kind: RunFailure, error: string): void => resolve({ ok: false, digest, output, kind, error })
      if (spawnError !== undefined) return fail('spawn', spawnError)
      if (cut !== undefined) return fail(cut, cut === 'timeout' ? `timeout after ${timeoutMs}ms` : `output over ${MAX_OUTPUT_BYTES} bytes`)
      if (code !== 0) return fail('exit', `exit ${code ?? signal}`)
      resolve({ ok: true, digest, output })
    }
    let child: ReturnType<typeof spawn>
    try {
      // detached: the script leads its own process group, so a timeout kill reaches what it started too.
      child = spawn(path, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: scriptEnv(), cwd: opts.cwd })
    } catch (e) {
      resolve({ ok: false, digest: '', output: '', kind: 'spawn', error: String((e as Error)?.message ?? e) })
      return
    }
    const killGroup = (): void => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const take = (d: Buffer): void => {
      bytes += d.length
      hash.update(d)
      const room = MAX_OUTPUT_BYTES - kept
      if (room > 0) {
        chunks.push(d.subarray(0, room).toString('utf8'))
        kept += Math.min(room, d.length)
      }
      if (cut === undefined && bytes > MAX_OUTPUT_BYTES) {
        cut = 'output-limit'
        killGroup()
      }
    }
    child.stdout!.on('data', take)
    child.stderr!.on('data', take)
    child.on('error', (e: NodeJS.ErrnoException) => {
      spawnError = String(e.message)
      finish(null, null)
    })
    child.on('close', (code, signal) => finish(code, signal))
    timer = setTimeout(() => {
      cut = 'timeout'
      killGroup()
    }, timeoutMs)
    timer.unref?.()
  })
}
