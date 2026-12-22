// Data shapes first. Nothing here touches the host.

export interface PushConfig {
  enabled: boolean
  /** Bot id as dsh-im knows it (the id shown in the 机器人 sidebar). */
  bot: string
  /** Platform openid of the one person allowed to receive pushes. */
  ownerOpenId: string
  /** Agent preset of the sessions this plugin manages. */
  preset: string
  /** Agent preset of the job sessions that follow_report runs in (DESIGN-v3 §1.1): few tools, a small system prompt. */
  taskPreset: string
  quietHours?: string
  timeZone: string
  dailyLimit: number
  cooldownMinutes: number
  maxChars: number
  dailyInputTokens: number
  maxTurnsPerDay: number
}

export interface HeldItem {
  text: string
  ts: number
  reason: 'quiet' | 'cooldown' | 'circuit'
  /** Follow job the held text belongs to (the failure notice of DESIGN-v4 §2.3). */
  job?: number
  /** A failure notice: dropped at release when its job recovered or closed. */
  failureNotice?: boolean
  /** The job's failureStreak when the notice was held: an old streak's notice is stale. */
  streak?: number
}

export interface DayState {
  date: string
  /** Every attempt that reached send: confirmed, uncertain, failed and thrown. */
  count: number
  lastConfirmedAt?: number
  /** sha-256 of each confirmed body, for the 60-minute duplicate check; the body itself is not kept. */
  recent: { hash: string; ts: number }[]
  inputTokens: number
  turns: number
  refusedStreak: number
}

export interface PushState {
  version: 2
  day: DayState
  /** Held across rollover: content already paid for must not vanish at midnight. */
  held: HeldItem[]
  circuitOpenAt?: number
  /** Schedule ids this plugin paused, by reason; resumed when the reason clears. */
  paused: { budget: string[]; circuit: string[] }
  /** Sessions created with the managed preset (ids only), so session-target schedules can be matched. */
  sessions: string[]
  /** The chat key (bot|user:<openid>) that an inbound owner message was seen in. Binding is to this exact recipient, not a flag. */
  boundTo?: string
  /** Date (tz) on which every active schedule was last scanned for this pause reason; avoids re-listing on every turn. */
  scanned: { budget: string; circuit: string }
  /** Process that owns this state file. Another live holder means a second host shares the file; refuse. */
  holder?: { pid: number; startedAt: number }
  /** Last inbound message key from the owner and its time: a quote makes a send a passive reply inside the platform window. */
  inbound?: { key: string; at: number }
}

/** One ended model turn of a managed session. completed=false still charges tokens and never pushes. */
export interface TurnOutcome {
  sessionId: string
  turn: number
  completed: boolean
  text: string
  inputTokens: number
}

export type Decision =
  // requested: the owner just wrote and this is the answer, so the send chain does not count it against the daily limit.
  | { kind: 'send'; text: string; op: string; truncated: number; requested: boolean }
  | { kind: 'hold'; reason: HeldItem['reason'] }
  | { kind: 'skip'; reason: 'quiet' | 'duplicate' | 'daily-limit' | 'budget' | 'disabled' | 'no-chat' | 'unbound' }

export interface SendResultLike {
  status: 'confirmed' | 'failed' | 'uncertain' | 'partial'
  /** The host dropped it before dispatch (im/before-send). Nothing reached the platform and a retry would be dropped too. */
  dropped?: boolean
  error?: string
  report?: string
}

export type Sender = (op: string, text: string) => Promise<SendResultLike>

export interface EventRecord {
  ts: number
  event: string
  session?: string
  /** Follow job number the event is about. */
  job?: number
  turn?: number
  op?: string
  reason?: string
  outcome?: string
  chars?: number
  /** Held items in a digest, or the held item dropped to make room (its ts). */
  items?: number
  ts_of?: number
  /** Characters cut from a pushed text; true when a follow_report.text was cut to its limit. */
  truncated?: number | boolean
  /** First 60 characters of a silent wake turn's text (why the model did not report), ids redacted. */
  text?: string
  /** Consecutive failed checks or wake-ups of a follow job. */
  failures?: number
  /** When the next check of a follow job is due (after a backoff). */
  next?: number
  /** follow-create only: the owner was proven by the IM message this instance saw arrive (live) or by reading the session log (log). */
  proof?: 'live' | 'log'
  /** follow-create only: whose refusal this event records. caller = the owner could not be proven; internal = the plugin's own fault; input = the model's arguments or script; limit / budget = a configured cap. */
  cause?: 'caller' | 'input' | 'limit' | 'budget' | 'internal'
  /** follow-command only: how the `/follow` was found, dsh-im's parse (command) or the text with its leading slash (text). */
  path?: 'command' | 'text'
  level?: 'info' | 'warn' | 'error'
}

/** What the owner said about a job when they had it closed: it is handled, or its result was of no use. */
export type JobFeedback = 'done' | 'useless'

/** follow_cancel input: one job by number, or every job; what the owner said goes on the row. */
export interface CancelInput {
  n?: number
  all?: boolean
  feedback?: JobFeedback
}
