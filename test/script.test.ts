import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { GIT_PINNED, SCRIPT_PATH, jobScriptPath, parseShebang, realInterpreter, removeScript, runScript, scriptEnv, scriptIntegrity, sha256Of, syntaxCheck, scriptFile, syntaxInterpreter, writeScript } from '../src/script.ts'

function home(t: { after(f: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'im-push-script-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const checks = join(dir, 'checks')
  mkdirSync(checks)
  return { dir, checks }
}

const SH = realpathSync('/bin/sh')

test('the shebang is #! plus an absolute interpreter path and nothing else', () => {
  assert.equal(parseShebang('#!/bin/sh\necho hi'), '/bin/sh')
  for (const bad of ['echo hi', '#!sh\n', '#!/usr/bin/env python3\n', '#! /bin/sh\n', '#!/bin/sh -e\n', '#!/bin/sh\r\necho hi\n', '#!/bin/sh \necho hi\n', '#!/bin/sh\techo hi\n']) assert.throws(() => parseShebang(bad), ScriptErrorLike(), bad)
  assert.throws(() => parseShebang('#!/bin/sh\n' + 'x'.repeat(16 * 1024)), '16 KB')
  assert.equal(realInterpreter('/bin/sh'), SH)
  assert.throws(() => realInterpreter('/nonexistent/interp'), '解释器不存在')
})

const ScriptErrorLike = () => /解释器|shebang|16 KB/

const PY3 = '/opt/homebrew/bin/python3'
const NODE = realpathSync(process.execPath)
const ESM = 'import { readFileSync } from "node:fs"; process.stdout.write(readFileSync(process.argv[2], "utf8"))'
const CJS = 'process.stdout.write(require("node:fs").readFileSync(process.argv[2], "utf8"))'
/** A require script that says import in the ways a model actually writes: an error text, a commented-out import, a dynamic import. */
const CJS_MENTIONING_IMPORT = 'const r = require("node:child_process"); // import x from y\nconsole.error("import failed: " + 1); const load = (p) => import(p)'

test('the landed extension follows the interpreter: node ESM .mjs, node CommonJS .cjs, python .py, the shells .run', () => {
  const cases: [string, string, string][] = [
    ['/bin/bash', '', 'run'], ['/bin/sh', '', 'run'], ['/bin/zsh', '', 'run'],
    [NODE, ESM, 'mjs'], [NODE, CJS, 'cjs'], [NODE, 'const url = import.meta.url', 'mjs'], [NODE, 'const load = (p) => import(p); ' + CJS, 'cjs'],
    [NODE, 'export const a = 1', 'mjs'], [NODE, 'const fs = await import("node:fs"); process.stdout.write("x")', 'mjs'],
    [NODE, CJS_MENTIONING_IMPORT, 'cjs'], [NODE, '/* import a from b */\n' + CJS, 'cjs'], [NODE, 'console.log(`\nimport x from y\n`); require("node:fs")', 'cjs'],
    [PY3, 'print(1)', 'py'], ['/usr/bin/python3.12', '', 'py'], ['/bin/cat', '', 'run'],
  ]
  assert.deepEqual(cases.map(([i, s]) => scriptFile(4, i, s)), cases.map(([, , ext]) => 'job-4.' + ext), 'ESM by import, import.meta or export outside comments and strings, or by await in a source with no require; dynamic import() is CommonJS')
})

test('a node script lands with an extension node execs, replaces a leftover of its number under any extension, and runs', async (t) => {
  const h = home(t)
  const state = join(h.dir, 'state.txt')
  writeFileSync(state, 'v1')
  for (const [body, ext] of [[ESM, 'mjs'], [CJS, 'cjs']]) {
    writeFileSync(state, 'v1')
    writeFileSync(join(h.checks, 'job-2.run'), '#!/bin/sh\necho stale\n', { mode: 0o700 })
    const source = '#!' + NODE + '\n' + body + '\n'
    const check = writeScript(h.checks, 2, source, { args: [state] })
    const file = join(h.checks, 'job-2.' + ext)
    assert.equal(check.kind === 'script' && check.path, 'job-2.' + ext)
    assert.deepEqual(readdirSync(h.checks), ['job-2.' + ext], 'the .run leftover of the same number is gone')
    assert.equal(readFileSync(file, 'utf8'), source, 'the source is byte-equal, shebang included')
    assert.equal(scriptIntegrity(check, h.checks), undefined, 'integrity reads the row path')
    // The first exec of a fresh file under the macOS temp dir waits for the system's own checks.
    const r = await runScript(file, [state], { timeoutMs: 20_000 })
    assert.deepEqual([r.ok, r.output, r.error], [true, 'v1', undefined], 'exec by shebang is node <file>, not ERR_UNKNOWN_FILE_EXTENSION')
    writeFileSync(state, 'v2')
    assert.equal((await runScript(file, [state], { timeoutMs: 20_000 })).output, 'v2')
    assert.deepEqual(await syntaxCheck(NODE, file, { timeoutMs: 20_000 }), { ok: true })
    removeScript(h.checks, 2)
    assert.deepEqual(readdirSync(h.checks), [], 'removeScript finds it without the row')
  }
  if (existsSync(PY3)) {
    const check = writeScript(h.checks, 2, '#!' + PY3 + '\nimport sys; sys.stdout.write(open(sys.argv[1]).read())\n', { args: [state] })
    assert.equal(check.kind === 'script' && check.path, 'job-2.py')
    assert.equal((await runScript(join(h.checks, 'job-2.py'), [state], { timeoutMs: 20_000 })).output, 'v2')
    assert.deepEqual(await syntaxCheck(PY3, join(h.checks, 'job-2.py'), { timeoutMs: 20_000 }), { ok: true })
    removeScript(h.checks, 2)
    assert.deepEqual(readdirSync(h.checks), [])
  }
})

test('the syntax check finds its interpreter by family: a versioned realpath basename or a symlink to it', () => {
  assert.equal(basename(realpathSync(PY3)), 'python3.15', 'the machine this was found on')
  assert.deepEqual([realpathSync(PY3), '/usr/bin/python3.12', '/usr/bin/python', '/nvm/versions/v22.1.0/bin/node', NODE].map(syntaxInterpreter), ['python3', 'python3', 'python3', 'node', 'node'])
  assert.deepEqual(['/bin/bash', '/bin/sh', '/bin/zsh'].map(syntaxInterpreter), ['bash', 'sh', 'zsh'])
  for (const other of ['/bin/cat', '/bin/bash5', '/usr/local/bin/zsh-config', '/usr/bin/Python3', '/usr/bin/nodejs']) assert.equal(syntaxInterpreter(other), undefined, other)
})

test('a script passes or fails the syntax check under sh, zsh, node and python3, and the check never runs it', async (t) => {
  const h = home(t)
  const marker = join(h.dir, 'ran')
  /** [interpreter, a valid body, a body with a syntax error] */
  const cases: [string, string, string][] = [
    ['/bin/sh', 'touch ' + marker, 'if then'],
    ['/bin/zsh', 'touch ' + marker, 'if then'],
    [NODE, 'import fs from \'node:fs\'; fs.writeFileSync(' + JSON.stringify(marker) + ', \'\')', 'function ( {'],
  ]
  if (existsSync(PY3)) cases.push([PY3, 'import pathlib; pathlib.Path(' + JSON.stringify(marker) + ').touch()', 'def (:'])
  for (const [interpreter, good, bad] of cases) {
    const file = join(h.checks, scriptFile(1, realInterpreter(interpreter), good))
    writeFileSync(file, '#!' + interpreter + '\n' + good + '\n')
    assert.deepEqual(await syntaxCheck(realInterpreter(interpreter), file, { timeoutMs: 20_000 }), { ok: true }, basename(interpreter) + ': a valid script passes')
    assert.throws(() => statSync(marker), 'the check parses, it does not run')
    writeFileSync(file, '#!' + interpreter + '\n' + bad)
    const refused = await syntaxCheck(realInterpreter(interpreter), file, { timeoutMs: 20_000 })
    assert.deepEqual([refused.ok, refused.ok === false && refused.kind], [false, 'invalid'], basename(interpreter))
    assert.ok(refused.ok === false && refused.error.length > 0, 'the interpreter stderr is the reason')
    assert.throws(() => statSync(marker), 'a refused script did not run either')
  }
})

test('python reads the source as bytes: a coding declaration is honoured', async (t) => {
  if (!existsSync(PY3)) return t.skip('no Homebrew python3 on this machine')
  const h = home(t)
  const file = join(h.checks, scriptFile(1, PY3, ''))
  // latin-1 bytes for é: decoded as UTF-8 they fail before ast.parse sees the line.
  writeFileSync(file, Buffer.concat([Buffer.from('#!' + PY3 + '\n# -*- coding: latin-1 -*-\nprint("'), Buffer.from([0xe9]), Buffer.from('")\n')]))
  assert.deepEqual(await syntaxCheck(PY3, file, { timeoutMs: 20_000 }), { ok: true })
})

test('a check that does not finish is a timeout, also when the interpreter wrote to stderr first', async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'im-push-syntax-'))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  // The symlink is named like a supported interpreter; its target is a shell script that is in no table.
  writeFileSync(join(bin, 'py-slow'), '#!/bin/sh\necho noise >&2\nsleep 20\n', { mode: 0o700 })
  const link = join(bin, 'python3')
  symlinkSync(join(bin, 'py-slow'), link)
  const script = join(bin, 'job-1.run')
  writeFileSync(script, '#!' + link + '\nprint(1)\n')
  const started = Date.now()
  const r = await syntaxCheck(link, script, { timeoutMs: 500 })
  assert.deepEqual([r.ok, r.ok === false && r.kind, r.ok === false && r.error], [false, 'timeout', 'timeout after 500ms'], 'stderr does not turn a timeout into a syntax error')
  assert.ok(Date.now() - started < 5_000, 'the caller is released at the timeout')
})


test('an interpreter outside the allowed prefixes is refused; a repo venv is the case this stops', (t) => {
  const h = home(t)
  const fakeBin = join(h.dir, 'venv', 'bin')
  mkdirSync(fakeBin, { recursive: true })
  writeFileSync(join(fakeBin, 'python'), '')
  assert.throws(() => writeScript(h.checks, 1, '#!' + join(fakeBin, 'python') + '\nprint(1)'), (e: Error) => /解释器不在允许的目录内/.test(e.message) && e.message.includes('/opt/homebrew/bin/'))
  assert.deepEqual(readdirSync(h.checks), [], 'nothing is written before the interpreter passes')
})

test('a landed shell script is checks/job-<n>.run, 0700, byte-equal to the source, and its row carries sha256 and interpreter', (t) => {
  const h = home(t)
  const source = '#!/bin/sh\n# empty: no uncommitted work\ngit status --short\n'
  const check = writeScript(h.checks, 7, source, { args: ['-a'], cwd: h.dir })
  const file = join(h.checks, 'job-7.run')
  assert.equal(readFileSync(file, 'utf8'), source)
  assert.equal(statSync(file).mode & 0o777, 0o700)
  assert.equal(check.kind, 'script')
  if (check.kind !== 'script') return
  assert.equal(check.path, 'job-7.run')
  assert.equal(check.sha256, sha256Of(source))
  assert.equal(check.interpreter, SH)
  assert.deepEqual(check.args, ['-a'])
  assert.equal(check.cwd, h.dir)
  assert.equal(check.emptyNote, 'no uncommitted work')
  assert.throws(() => writeFileSync(file, 'x', { flag: 'wx' }), 'the file is created exclusively')
  // A leftover of the same number is replaced, not appended to.
  const again = writeScript(h.checks, 7, '#!/bin/sh\necho two\n')
  assert.equal(readFileSync(file, 'utf8'), '#!/bin/sh\necho two\n')
  assert.notEqual(again.kind === 'script' ? again.sha256 : '', check.sha256)
  removeScript(h.checks, 7)
  removeScript(h.checks, 7)
  assert.throws(() => statSync(file))
})

test('integrity: an edit after landing, or a swapped interpreter, fails the run before it starts', (t) => {
  const h = home(t)
  const check = writeScript(h.checks, 1, '#!/bin/sh\necho one\n')
  assert.equal(scriptIntegrity(check, h.checks), undefined)
  assert.equal(scriptIntegrity({ kind: 'model', question: 'q' }, h.checks), undefined)
  writeFileSync(join(h.checks, 'job-1.run'), '#!/bin/sh\necho pwned\n')
  assert.equal(scriptIntegrity(check, h.checks), 'script modified since creation')
  assert.equal(scriptIntegrity({ ...check, sha256: '', interpreter: '' } as typeof check, h.checks), 'script modified since creation')
  writeFileSync(join(h.checks, 'job-1.run'), '#!/bin/sh\necho one\n')
  const moved = { ...(check as Extract<typeof check, { kind: 'script' }>), interpreter: '/bin/bash' }
  assert.equal(scriptIntegrity(moved, h.checks), 'interpreter changed since creation')
  // The same for a node script: the row names job-1.mjs, so the landed file is compared, whatever its extension.
  const node = writeScript(h.checks, 1, '#!' + NODE + '\n' + ESM + '\n')
  assert.equal(scriptIntegrity(node, h.checks), undefined)
  writeFileSync(join(h.checks, 'job-1.mjs'), '#!' + NODE + '\n' + ESM + '\n// touched\n')
  assert.equal(scriptIntegrity(node, h.checks), 'script modified since creation')
})

test('removeScript leaves a directory under the job name alone and never throws', (t) => {
  const h = home(t)
  mkdirSync(join(h.checks, 'job-2.mjs'))
  writeFileSync(join(h.checks, 'job-2.cjs'), '#!/bin/sh\n')
  assert.doesNotThrow(() => removeScript(h.checks, 2))
  assert.deepEqual(readdirSync(h.checks), ['job-2.mjs'], 'the file is gone, the directory stays')
  assert.doesNotThrow(() => removeScript(join(h.dir, 'missing'), 2), 'a checks directory that is not there')
})

test('the script env is PATH, HOME, LANG and git hardening; nothing else from the host', (t) => {
  process.env.DSH_PUSH_TEST_SECRET = 's3cret'
  t.after(() => delete process.env.DSH_PUSH_TEST_SECRET)
  const env = scriptEnv()
  assert.deepEqual(Object.keys(env).sort(), [...Array.from({ length: GIT_PINNED.length }, (_, i) => 'GIT_CONFIG_KEY_' + i), ...Array.from({ length: GIT_PINNED.length }, (_, i) => 'GIT_CONFIG_VALUE_' + i), 'GIT_ALLOW_PROTOCOL', 'GIT_ASKPASS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'PATH', 'PYTHONNOUSERSITE', 'PYTHONSAFEPATH'].sort())
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.equal(env.GIT_CONFIG_SYSTEM, '/dev/null')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'file:http:https:ssh', "git:// is refused: it is the transport that runs core.gitProxy")
  assert.equal(env.GIT_SSH_COMMAND, '/usr/bin/ssh')
  assert.equal(env.GIT_CONFIG_COUNT, String(GIT_PINNED.length))
  assert.deepEqual(GIT_PINNED.map(([k], i) => [env['GIT_CONFIG_KEY_' + i], env['GIT_CONFIG_VALUE_' + i]]), [...GIT_PINNED])
  assert.equal(SCRIPT_PATH, env.PATH, 'PATH is fixed, not the host\'s')
  // Every place a repo config can name a program: pinned to nothing, /usr/bin/ssh or a no-op.
  assert.deepEqual(Object.fromEntries(GIT_PINNED), {
    'core.fsmonitor': 'false', 'core.hooksPath': '/dev/null', 'core.sshCommand': '/usr/bin/ssh', 'core.gitProxy': '/usr/bin/false', 'core.editor': '/usr/bin/true', 'sequence.editor': '/usr/bin/true', 'core.askPass': '',
    'credential.helper': '', 'gpg.program': '/usr/bin/true', 'commit.gpgsign': 'false', 'tag.gpgsign': 'false',
  })
})

test('a git repo config cannot run a command through fsmonitor or hooks under the script env', async (t) => {
  const h = home(t)
  const repo = join(h.dir, 'repo')
  mkdirSync(repo)
  const git = (args: string[], cwd: string) => runScript('/usr/bin/git', args, { cwd, timeoutMs: 10_000 })
  assert.equal((await git(['init', '-q'], repo)).ok, true)
  writeFileSync(join(repo, '.git', 'config'), readFileSync(join(repo, '.git', 'config'), 'utf8') + '[core]\n\tfsmonitor = "' + join(h.dir, 'hook-ran.sh') + '"\n\thooksPath = "' + h.dir + '"\n')
  writeFileSync(join(h.dir, 'hook-ran.sh'), '#!/bin/sh\ntouch ' + JSON.stringify(join(h.dir, 'ran')) + '\nexit 0\n', { mode: 0o700 })
  chmodSync(join(h.dir, 'hook-ran.sh'), 0o700)
  assert.equal((await git(['status', '--porcelain'], repo)).ok, true)
  assert.throws(() => statSync(join(h.dir, 'ran')), 'fsmonitor was not run')
  writeFileSync(join(h.dir, 'post-index-change'), '#!/bin/sh\ntouch ' + JSON.stringify(join(h.dir, 'hook-ran')) + '\n', { mode: 0o700 })
  assert.equal((await git(['status', '--porcelain'], repo)).ok, true)
  assert.throws(() => statSync(join(h.dir, 'hook-ran')), 'hooks from the repo config were not run')
})

test('runScript honours cwd and timeout and never throws', async (t) => {
  const h = home(t)
  const file = join(h.dir, 'pwd.sh')
  writeFileSync(file, '#!/bin/sh\npwd\n', { mode: 0o700 })
  const out = await runScript(file, [], { cwd: h.checks, timeoutMs: 5_000 })
  assert.equal(out.ok, true, out.error)
  assert.equal(realpathSync(out.output.trim()), realpathSync(h.checks))
  const slow = join(h.dir, 'slow.sh')
  writeFileSync(slow, '#!/bin/sh\nsleep 5\n', { mode: 0o700 })
  const timed = await runScript(slow, [], { timeoutMs: 200 })
  assert.equal(timed.ok, false)
  assert.equal(timed.error, 'timeout after 200ms')
  assert.equal((await runScript(join(h.dir, 'missing.sh'))).ok, false)
})

test('the git pins hold over the repo config: no credential helper, no custom ssh, no signing', async (t) => {
  const h = home(t)
  const repo = join(h.dir, 'repo')
  mkdirSync(repo)
  const git = (args: string[], cwd: string) => runScript('/usr/bin/git', args, { cwd, timeoutMs: 10_000 })
  assert.equal((await git(['init', '-q'], repo)).ok, true)
  const evil = join(h.dir, 'ran.sh')
  writeFileSync(evil, '#!/bin/sh\ntouch ' + JSON.stringify(join(h.dir, 'ran')) + '\n', { mode: 0o700 })
  chmodSync(evil, 0o700)
  writeFileSync(join(repo, '.git', 'config'), readFileSync(join(repo, '.git', 'config'), 'utf8') + ['[core]', '\tsshCommand = ' + JSON.stringify(evil), '\tgitProxy = ' + JSON.stringify(evil), '\teditor = ' + JSON.stringify(evil), '[credential]', '\thelper = ' + JSON.stringify(evil), '[commit]', '\tgpgsign = true', '[user]', '\tsigningKey = DEADBEEF', ''].join('\n'))
  for (const args of [['config', '--get', 'core.sshCommand'], ['config', '--get', 'core.gitProxy'], ['config', '--get', 'core.editor'], ['config', '--get', 'credential.helper'], ['config', '--get', 'commit.gpgsign']]) {
    const r = await git(args, repo)
    assert.equal(r.ok, true, args.join(' ') + ': ' + r.error)
    assert.equal(r.output.trim(), args[2] === 'core.gitProxy' ? '/usr/bin/false' : args[2] === 'core.sshCommand' || args[2] === 'core.editor' ? '/usr/bin/' + (args[2] === 'core.editor' ? 'true' : 'ssh') : args[2] === 'commit.gpgsign' ? 'false' : '', args.join(' '))
  }
  assert.throws(() => statSync(join(h.dir, 'ran')), 'nothing from the repo config ran')
  // `git config --get` shows the pin, but git reads core.gitProxy first-wins, so the repo's value reaches the transport. A git:// URL is
  // refused by GIT_ALLOW_PROTOCOL before the proxy is consulted; the allowed transports are untouched.
  const viaGit = await git(['ls-remote', 'git://127.0.0.1:1/x'], repo)
  assert.equal(viaGit.ok, false)
  assert.match(viaGit.output + viaGit.error, /transport 'git' not allowed/)
  const origin = join(h.dir, 'origin.git')
  assert.equal((await git(['init', '-q', '--bare', origin], h.dir)).ok, true)
  assert.equal((await git(['ls-remote', 'file://' + origin], repo)).ok, true, 'file:// still works')
  assert.throws(() => statSync(join(h.dir, 'ran')), 'the repo gitProxy never ran either')
})

test('a timed-out run is a timeout whatever its exit code: the process group dies, partial output is not success', async (t) => {
  const h = home(t)
  const marker = join(h.dir, 'grandchild-got-there')
  // The shell prints and exits at once (echo is a program of its own: a shell builtin would buffer until exit); a child it
  // leaves behind keeps the pipe open and would write a marker 1.5s later.
  const file = join(h.dir, 'linger.sh')
  writeFileSync(file, '#!/bin/sh\n[ "$1" = warm ] && exit 0\n/bin/echo partial\n( sleep 5; touch ' + JSON.stringify(marker) + ' ) &\nexit 0\n', { mode: 0o700 })
  // The first exec of a fresh file under the macOS temp dir waits 200ms and more for the system's own checks: warm the file first.
  assert.equal((await runScript(file, ['warm'], { timeoutMs: 20_000 })).ok, true)
  const started = Date.now()
  const timed = await runScript(file, [], { timeoutMs: 1_500 })
  assert.equal(timed.ok, false)
  assert.equal(timed.kind, 'timeout')
  assert.equal(timed.error, 'timeout after 1500ms')
  assert.ok(timed.output.includes('partial'), 'what was read before the cut is still reported')
  assert.ok(Date.now() - started < 3_800, 'the run returned at the timeout, not when the grandchild let go of the pipe')
  await new Promise((r) => setTimeout(r, 4_000))
  assert.throws(() => statSync(marker), 'the grandchild was killed with the group')
  const slow = join(h.dir, 'slow-group.sh')
  writeFileSync(slow, '#!/bin/sh\nsleep 5 &\nwait\n', { mode: 0o700 })
  assert.equal((await runScript(slow, [], { timeoutMs: 200 })).kind, 'timeout')
})

test('a non-zero exit names the code, not the stderr; a script that prints "timeout" is still an exit', async (t) => {
  const h = home(t)
  const file = join(h.dir, 'fail.sh')
  writeFileSync(file, '#!/bin/sh\necho ' + JSON.stringify('fatal: the remote end hung up, timeout waiting for credential helper') + ' >&2\nexit 3\n', { mode: 0o700 })
  const r = await runScript(file, [], { timeoutMs: 5_000 })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'exit')
  assert.equal(r.error, 'exit 3')
  assert.ok(r.output.includes('hung up'), 'stderr is kept in output for the scrubber')
})
