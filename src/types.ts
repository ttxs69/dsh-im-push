// Data shapes first. Nothing here touches the host.

export interface PushConfig {
  enabled: boolean
  /** Bot id as dsh-im knows it, e.g. "qq:1906645236". */
  bot: string
  /** Platform openid of the one person allowed to receive pushes. */
  ownerOpenId: string
  /** Agent preset of the sessions this plugin manages. */
  preset: string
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
}

export interface DayState {
  date: string
  /** Every attempt that reached send: confirmed, uncertain, failed and thrown. */
  count: number
  lastConfirmedAt?: number
  recent: { text: string; ts: number }[]
  inputTokens: number
  turns: number
  refusedStreak: number
}

export interface PushState {
  version: 1
  day: DayState
  /** Held across rollover: content already paid for must not vanish at midnight. */
  held: HeldItem[]
  circuitOpenAt?: number
  probeSeq: number
  /** Set once an inbound message from ownerOpenId was seen. Unset means the recipient is not proven to be the owner. */
  bound?: boolean
}

/** One ended model turn of a managed session. completed=false still charges tokens and never pushes. */
export interface TurnOutcome {
  sessionId: string
  turn: number
  completed: boolean
  text: string
  inputTokens: number
  scheduleId?: string
  endedAt: number
}

export type Decision =
  | { kind: 'send'; text: string; op: string; truncated: number }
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
  turn?: number
  op?: string
  reason?: string
  outcome?: string
  chars?: number
  level?: 'info' | 'warn' | 'error'
}
