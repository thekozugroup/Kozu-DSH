// What code that sends requests on a subscription may use: the DSH models and the Grok media tools.
import type { SubscriptionProvider } from '../client/types'

export interface Tokens { inputTokens: number; outputTokens: number; cachedTokens: number; totalTokens: number }

export type Outcome =
  | { kind: 'ok' }
  | { kind: 'rate_limited'; model: string; retryAt: number | null } // epoch ms
  | { kind: 'unauthorized' } // the token was refused
  | { kind: 'failed' }
  | { kind: 'aborted' } // stopped, or it says nothing about the account

export interface Lease {
  /** Quota's account id, safe to log. */
  accountId: string
  /** Secret. Never log, store or put in an error. */
  accessToken: string
  /** ChatGPT account id header for Codex; null for Grok. */
  upstreamAccountId: string | null
  /** The user wants this conversation answered at the higher speed, where the model has one. */
  fast: boolean
  /** Call exactly once, when the request has ended. Later calls are ignored. */
  done(outcome: Outcome): void
}

export type LeaseErrorCode = 'no_account' | 'all_paused' | 'needs_login' | 'limited'
export class LeaseError extends Error {
  constructor(readonly code: LeaseErrorCode, message: string, readonly resetsAt: number | null = null) {
    super(message)
    this.name = 'LeaseError'
  }
}

export interface Engine {
  /**
   * Picks an account and returns a usable token. `session` keeps a conversation on one account while it can, or on
   * the one the user picked for it when pooling is off.
   * `exclude` lists accounts already tried for this request.
   */
  lease(provider: SubscriptionProvider, options: { model: string; session?: string; exclude?: string[]; signal?: AbortSignal }): Promise<Lease>
  /** True when at least one account is connected, paused or not. */
  hasAccount(provider: SubscriptionProvider): boolean
  /** Accounts were added, removed or changed state. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void
}
