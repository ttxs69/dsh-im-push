import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BASELINE_CHARS, CHECK_TIMEOUT_MS, resolveCheckPath, type Check } from './jobs.ts'

/** Fixed file name of job n's script inside the checks directory; the extension does not depend on the shebang. */
export const scriptFile = (n: number): string => `job-${n}.run`

/** Directory prefixes an interpreter may live in once followed. Anything else (a repo's venv, node_modules) is refused. */
export function interpreterPrefixes(home: string = homedir()): string[] {
  return ['/bin/', '/usr/bin/', '/opt/homebrew/bin/', '/opt/homebrew/Cellar/', '/usr/local/bin/', join(home, '.pyenv/versions/'), join(home, '.nvm/versions/'), '/Library/Frameworks/Python.framework/']
}

export class ScriptError extends Error {}

export const sha256Of = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

/** The first line: `#!` and an absolute path, no arguments. */
export function parseShebang(source: string): string {
  const first = source.split('\n', 1)[0] ?? ''
  if (source.length > 16 * 1024) throw new ScriptError('脚本源码超过 16 KB')
  if (!first.startsWith('#!')) throw new ScriptError('脚本首行必须是指向绝对路径的解释器，例如 #!/bin/sh')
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

export const jobScriptPath = (dir: string, n: number): string => resolveCheckPath(scriptFile(n), dir)

/**
 * Land a model-written script as checks/job-<n>.run, 0700, created fresh (a leftover of the same number is removed
 * first, then written with `wx`). Returns the Check the job row stores.
 */
export function writeScript(dir: string, n: number, source: string, opts: { args?: string[]; cwd?: string; home?: string } = {}): Check {
  const d = describeSource(source, opts.home)
  const file = jobScriptPath(dir, n)
  try {
    unlinkSync(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  writeFileSync(file, source, { mode: 0o700, flag: 'wx' })
  const script = { kind: 'script' as const, path: scriptFile(n), ...d, ...(opts.args ? { args: opts.args } : {}), ...(opts.cwd ? { cwd: opts.cwd } : {}) }
  const emptyNote = emptyNoteOf(source)
  return emptyNote === undefined ? script : { ...script, emptyNote }
}

export function removeScript(dir: string, n: number): void {
  try {
    unlinkSync(jobScriptPath(dir, n))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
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

/** What a check script may see of the host environment: nothing but where to find executables, the home dir and the locale. */
export function scriptEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  if (process.env.PATH) env.PATH = process.env.PATH
  if (process.env.HOME) env.HOME = process.env.HOME
  env.LANG = process.env.LANG ?? 'C.UTF-8'
  // Command-line config outranks whatever an untrusted repo's .git/config says: no system or global file, no fsmonitor, no hooks.
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_SYSTEM = '/dev/null'
  env.GIT_CONFIG_COUNT = '2'
  env.GIT_CONFIG_KEY_0 = 'core.fsmonitor'
  env.GIT_CONFIG_VALUE_0 = 'false'
  env.GIT_CONFIG_KEY_1 = 'core.hooksPath'
  env.GIT_CONFIG_VALUE_1 = '/dev/null'
  return env
}

export interface ScriptResult {
  ok: boolean
  /** sha-256 prefix of stdout+stderr. */
  digest: string
  output: string
  error?: string
}

export interface RunOptions {
  timeoutMs?: number
  /** Absolute path; the host's cwd when absent. */
  cwd?: string
}

/** Run a script without a shell and with the whitelist env. Any failure (exit code, missing file, timeout) is reported, never thrown. */
export function runScript(path: string, args: string[] = [], opts: RunOptions = {}): Promise<ScriptResult> {
  const timeoutMs = opts.timeoutMs ?? CHECK_TIMEOUT_MS
  return new Promise((resolve) => {
    execFile(path, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true, env: scriptEnv(), cwd: opts.cwd }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ?? ''}`
      const digest = sha256Of(output).slice(0, BASELINE_CHARS)
      if (error) {
        const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true
        resolve({ ok: false, digest, output, error: killed ? `timeout after ${timeoutMs}ms` : String((error as Error).message).slice(0, 200) })
        return
      }
      resolve({ ok: true, digest, output })
    })
  })
}