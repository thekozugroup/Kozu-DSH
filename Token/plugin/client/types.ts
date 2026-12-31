/** What the host half answers on its channel, and what it keeps as settings. */

/** The host half sends the first two. The page adds the third when nobody answers. */
export interface Failure { code: 'refused' | 'internal' | 'unreachable'; message?: string }
export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure }

/** Estimated tokens. `left` is below zero where the model looked up more than had been left out. */
export interface Tokens { left: number; read: number }
/** `date` is `YYYY-MM-DD`. */
export interface Day extends Tokens { date: string }
export type ToolKind = 'commands' | 'searches' | 'lists' | 'files' | 'web' | 'mcp' | 'other'

export interface Savings {
  /** The first day on which anything was counted, `YYYY-MM-DD`. */
  since: string
  engine: 'ready' | 'failed'
  /** The last days up to today without gaps, at most 30. Empty when nothing was ever counted. */
  days: Day[]
  /** The same days by tool, without kinds that have no tokens. */
  tools: ({ id: ToolKind } & Tokens)[]
}

export interface Settings { shortenResults: boolean; shortAnswers: boolean; lessCode: boolean }
