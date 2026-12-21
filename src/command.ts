import type { CancelInput } from './types.ts'

/** The owner's control commands, recognised only as a leading-slash command (`/follow …`): the zero-model path. */
export const COMMAND_NAME = 'follow'

export type FollowCommand =
  | { kind: 'usage' }
  | { kind: 'stop'; n?: number; all?: boolean }
  | { kind: 'feedback'; feedback: 'done' | 'useless'; n: number }
  | { kind: 'list' }

export const FOLLOW_USAGE = [
  '/follow list：在盯的任务',
  '/follow stop：停掉唯一在盯的任务；多个时 /follow stop n 或 /follow stop all',
  '/follow done n：#n 做完了',
  '/follow useless n：#n 的结果没用',
].join('\n')

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)
const jobNumber = (token: string | undefined): number | undefined => (/^[1-9][0-9]{0,8}$/.test(token ?? '') ? Number(token) : undefined)

/**
 * The `/follow` command of one message. `command` is what dsh-im parsed (name without the slash, rawInput after it);
 * anything that is not `/follow` is `undefined` and goes on to the model. Every `/follow …` is one of the four kinds:
 * a mistyped sub-command (`/follow stopp`) is `usage`, so it is answered, never forwarded.
 */
/**
 * The command read off the message text when the intake's parse left no `command` (the first e2e run of the fast path saw
 * the message reach the model with no command event; the text is the only other place the leading slash survives).
 */
export function commandOfText(text: unknown): { name: string; rawInput: string } | undefined {
  if (typeof text !== 'string') return undefined
  const head = text.replace(/^\s+/, '')
  if (!/^\/follow(?=$|\s)/i.test(head)) return undefined
  return { name: COMMAND_NAME, rawInput: head.slice(COMMAND_NAME.length + 1) }
}

export function parseFollowCommand(command: { name: string; rawInput: string } | undefined): FollowCommand | undefined {
  if (command?.name.toLowerCase() !== COMMAND_NAME) return undefined
  const [head, ...rest] = command.rawInput.trim().split(/\s+/)
  const word = head?.toLowerCase()
  if (head === undefined) return { kind: 'usage' }
  if (word === 'list') return rest.length === 0 ? { kind: 'list' } : { kind: 'usage' }
  if (word === 'stop') {
    if (rest.length === 0) return { kind: 'stop' }
    if (rest.length === 1 && rest[0]!.toLowerCase() === 'all') return { kind: 'stop', all: true }
    const n = rest.length === 1 ? jobNumber(rest[0]) : undefined
    return n === undefined ? { kind: 'usage' } : { kind: 'stop', n }
  }
  if (word === 'done' || word === 'useless') {
    const n = rest.length === 1 ? jobNumber(rest[0]) : undefined
    return n === undefined ? { kind: 'usage' } : { kind: 'feedback', feedback: word, n }
  }
  return { kind: 'usage' }
}

/** The follow_cancel input of a parsed command; a bare `/follow stop` names no job (the caller decides what a single one means). */
export function cancelInputOf(cmd: FollowCommand): CancelInput | undefined {
  if (cmd.kind === 'stop') return { n: cmd.n, all: cmd.all }
  if (cmd.kind === 'feedback') return { n: cmd.n, feedback: cmd.feedback }
  return undefined
}
