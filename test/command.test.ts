import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cancelInputOf, FOLLOW_USAGE, parseFollowCommand } from '../src/command.ts'

/** What dsh-im hands the listener for a message: the name without the slash, rawInput after it (leading blank kept). */
const cmd = (text: string): { name: string; rawInput: string } => {
  const m = /^\/([^\s]+)([\s\S]*)$/.exec(text)!
  return { name: m[1]!, rawInput: m[2]! }
}

test('every /follow message parses to one of the four kinds; a mistyped sub-command is usage, not a fall-through', () => {
  const table: [string, ReturnType<typeof parseFollowCommand>][] = [
    ['/follow', { kind: 'usage' }],
    ['/FOLLOW', { kind: 'usage' }],
    ['/follow list', { kind: 'list' }],
    ['/follow   LIST  ', { kind: 'list' }],
    ['/follow list extra', { kind: 'usage', said: 'list extra' }],
    ['/follow stop', { kind: 'stop' }],
    ['/follow stop all', { kind: 'stop', all: true }],
    ['/follow Stop ALL', { kind: 'stop', all: true }],
    ['/follow stop 3', { kind: 'stop', n: 3 }],
    ['/follow stop 0', { kind: 'usage', said: 'stop 0' }],
    ['/follow stop 03', { kind: 'usage', said: 'stop 03' }],
    ['/follow stop -1', { kind: 'usage', said: 'stop -1' }],
    ['/follow stop 3 4', { kind: 'usage', said: 'stop 3 4' }],
    ['/follow stop 3x', { kind: 'usage', said: 'stop 3x' }],
    ['/follow stop all now', { kind: 'usage', said: 'stop all now' }],
    ['/follow stopp', { kind: 'usage', said: 'stopp' }],
    ['/follow stopall', { kind: 'usage', said: 'stopall' }],
    ['/follow done 3', { kind: 'feedback', feedback: 'done', n: 3 }],
    ['/follow Done 3', { kind: 'feedback', feedback: 'done', n: 3 }],
    ['/follow useless 12', { kind: 'feedback', feedback: 'useless', n: 12 }],
    ['/follow done', { kind: 'usage', said: 'done' }],
    ['/follow done all', { kind: 'usage', said: 'done all' }],
    ['/follow done 3 4', { kind: 'usage', said: 'done 3 4' }],
    ['/follow done x', { kind: 'usage', said: 'done x' }],
    ['/follow help', { kind: 'usage', said: 'help' }],
    ['/follow 取消吧', { kind: 'usage', said: '取消吧' }],
    ['/follow cancel 3', { kind: 'usage', said: 'cancel 3' }],
  ]
  for (const [text, expected] of table) assert.deepEqual(parseFollowCommand(cmd(text)), expected, text)
})

test('only a parsed /follow command is a command: another name, or no command at all, goes to the model', () => {
  assert.equal(parseFollowCommand(undefined), undefined)
  assert.equal(parseFollowCommand(cmd('/stop')), undefined)
  assert.equal(parseFollowCommand(cmd('/followx list')), undefined)
  assert.equal(parseFollowCommand(cmd('/follow-list')), undefined)
})

test('cancelInputOf maps stop and feedback onto the follow_cancel input; usage and list cancel nothing', () => {
  assert.deepEqual(cancelInputOf({ kind: 'stop' }), { n: undefined, all: undefined })
  assert.deepEqual(cancelInputOf({ kind: 'stop', n: 3 }), { n: 3, all: undefined })
  assert.deepEqual(cancelInputOf({ kind: 'stop', all: true }), { n: undefined, all: true })
  assert.deepEqual(cancelInputOf({ kind: 'feedback', feedback: 'useless', n: 7 }), { n: 7, feedback: 'useless' })
  assert.equal(cancelInputOf({ kind: 'usage' }), undefined)
  assert.equal(cancelInputOf({ kind: 'list' }), undefined)
})

test('the usage text names the four commands', () => {
  for (const line of ['/follow list', '/follow stop', '/follow done n', '/follow useless n']) assert.ok(FOLLOW_USAGE.includes(line), line)
  assert.equal(FOLLOW_USAGE.split('\n').length, 4)
})
