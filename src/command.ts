import type { CancelInput } from './types.ts'

/** The owner's control commands, recognised only as a leading-slash command (`/follow …`): the zero-model path. */
export const COMMAND_NAME = 'follow'

export type FollowCommand =
  | { kind: 'usage'; said?: string }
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

/** How a message's `/follow` was found: dsh-im's own parse (`command`), or the text with its leading slash (`text`). */
export type CommandPath = 'command' | 'text'

/** What a message carries that a command can be read from. */
export type CommandMessage = { command?: { name: string; rawInput: string }; text?: unknown; content?: unknown }

/** The message's content nodes with `message` and `p` wrappers opened; undefined when the content is not an element with children. */
export function flatContent(content: unknown): any[] | undefined {
  const flat = (node: any): any[] => (Array.isArray(node) ? node.flatMap(flat) : node?.type === 'message' || node?.type === 'p' ? flat(node.children) : [node])
  return content !== null && typeof content === 'object' && Array.isArray((content as any).children) ? flat(content) : undefined
}

/**
 * Whether the text alone reads as `/follow …`: used where only the text is at hand (diagnostics, the inbound record).
 * Whether it is answered as a command is decided by followCommand, which also looks at the content.
 */
export function commandOfText(text: unknown): { name: string; rawInput: string } | undefined {
  if (typeof text !== 'string') return undefined
  const head = text.replace(/^\s+/, '')
  if (!/^\/follow(?=$|\s)/i.test(head)) return undefined
  return { name: COMMAND_NAME, rawInput: head.slice(COMMAND_NAME.length + 1) }
}

/**
 * The `/follow` command of one message, and the path it came by; anything else is `undefined` and goes on to the model.
 * - The text path is the primary path on any dsh-im without the local flattenBlocks patch: upstream parseCommand only looks at
 *   a leading text child, so a `/follow` wrapped in `<p>` (what the QQ adapter sends) arrives with no `command`.
 * - The fallback is taken only when the first content node is text. A forward, quote or image first is not a command, even
 *   when the flattened text starts with `/follow`.
 * - One plain line or nothing: a second line after the command name, or a content with more than one node (`/follow stop 1`
 *   plus an image) is `usage` with what was said, so it is answered, never forwarded, and never guessed.
 */
export function followCommand(message: CommandMessage): { path: CommandPath; command: FollowCommand } | undefined {
  const nodes = flatContent(message.content)
  if (nodes === undefined || nodes[0]?.type !== 'text') return undefined
  const path: CommandPath = message.command === undefined ? 'text' : 'command'
  const found = message.command ?? commandOfText(message.text)
  const parsed = parseFollowCommand(found)
  if (parsed === undefined) return undefined
  const said = (found?.rawInput ?? '').trim()
  if (nodes.length > 1 || /\r?\n/.test(said)) return { path, command: { kind: 'usage', said: said.replace(/\s*\n\s*/g, ' / ').slice(0, 80) } }
  return { path, command: parsed }
}

export function parseFollowCommand(command: { name: string; rawInput: string } | undefined): FollowCommand | undefined {
  if (command?.name.toLowerCase() !== COMMAND_NAME) return undefined
  const [head, ...rest] = command.rawInput.trim().split(/\s+/)
  const word = head?.toLowerCase()
  if (head === undefined || head === '') return { kind: 'usage' }
  if (word === 'list') return rest.length === 0 ? { kind: 'list' } : { kind: 'usage', said: command.rawInput.trim().slice(0, 80) }
  if (word === 'stop') {
    if (rest.length === 0) return { kind: 'stop' }
    if (rest.length === 1 && rest[0]!.toLowerCase() === 'all') return { kind: 'stop', all: true }
    const n = rest.length === 1 ? jobNumber(rest[0]) : undefined
    return n === undefined ? { kind: 'usage', said: command.rawInput.trim().slice(0, 80) } : { kind: 'stop', n }
  }
  if (word === 'done' || word === 'useless') {
    const n = rest.length === 1 ? jobNumber(rest[0]) : undefined
    return n === undefined ? { kind: 'usage', said: command.rawInput.trim().slice(0, 80) } : { kind: 'feedback', feedback: word, n }
  }
  return { kind: 'usage', said: command.rawInput.trim().slice(0, 80) }
}

/** The follow_cancel input of a parsed command; a bare `/follow stop` names no job (the caller decides what a single one means). */
export function cancelInputOf(cmd: FollowCommand): CancelInput | undefined {
  if (cmd.kind === 'stop') return { n: cmd.n, all: cmd.all }
  if (cmd.kind === 'feedback') return { n: cmd.n, feedback: cmd.feedback }
  return undefined
}
