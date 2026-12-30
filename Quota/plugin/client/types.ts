// The contract between the Rust core, the DSH host half and the page.
// Host channel: ctx.connection.rpc.call('/quota', method, params) resolves to Result<...>.
// The core speaks the same methods over stdin/stdout, one JSON object per line:
//   -> {"id":1,"method":"spend","params":{}}
//   <- {"id":1,"ok":true,"value":{...}}  |  {"id":1,"ok":false,"error":{"code":"...","message":"..."}}

export type ErrorCode =
  | 'invalid'          // bad parameters
  | 'needs_login'      // the account has to sign in again
  | 'upstream_failed'  // OpenAI, xAI or a custom API refused or did not answer
  | 'reset_uncertain'  // a reset was sent and its outcome is unknown; never sent again by itself
  | 'core_unavailable' // the Rust helper is not running
  | 'dsh_rejected'     // DSH refused a settings change
  | 'internal'

/** The host adds `details`: DSH's client drops an error that has none. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: { code: ErrorCode; message: string; details?: object } }

/** `partial`: some requests had no known price, so the real figure is higher. */
export type Money = { usd: number; partial: boolean }

export type Range = 'today' | '7d' | '30d'

/** api: billed per request by the provider. subscription: covered by a plan. other: local servers and gateways, cost unknown. */
export type SourceKind = 'subscription' | 'api' | 'other'

/** Everything DSH sends to any configured provider, from the day Quota was installed. */
export interface Usage {
  range: Range
  trackingSince: number // epoch ms; earlier traffic was not seen
  /** Estimated real spend: api sources only. */
  billed: Money
  /** What subscription traffic would have cost at list price. Never add this to `billed`. */
  planValue: Money
  sources: UsageSource[] // most tokens first
  models: UsageModel[]   // most tokens first
  days: UsageDay[]       // oldest first, no gaps inside the range
}
export interface UsageSource {
  id: string // "codex", "grok" or "api:<DSH provider id>"
  name: string
  kind: SourceKind
  requests: number
  totalTokens: number
  cost: Money | null // null: price unknown
}
export interface UsageModel { source: string; model: string; requests: number; totalTokens: number; cost: Money | null }
export interface UsageDay {
  date: string // YYYY-MM-DD
  sources: { id: string; totalTokens: number }[]
  models: { source: string; model: string; totalTokens: number }[]
}

export interface QuotaWindow {
  id: string
  label: string // "5 hours", "Weekly", ...
  usedPercent: number
  resetsAt: number | null // epoch ms
  /** Too old to rely on, or its reset time has already passed. */
  stale: boolean
}
export type SubscriptionProvider = 'codex' | 'grok'

export interface ResetCredit {
  id: string // Quota's own reference, not the provider's
  title: string | null
  expiresAt: number | null
  /** null: it can be used now. Otherwise why not, in plain words. */
  blocked: string | null
}

export interface SubscriptionAccount {
  id: string
  provider: SubscriptionProvider
  name: string // email, else a plain label
  plan: string | null
  /** followed: the Codex app renews this login and Quota only reads it. own: signed in through Quota. */
  login: 'followed' | 'own'
  state: 'ready' | 'limited' | 'needsLogin' | 'unavailable'
  /** Left out of the pool by the user. */
  paused: boolean
  /** Absent windows are unknown, never 0%. */
  windows: QuotaWindow[]
  /** null: could not be read. */
  resets: ResetCredit[] | null
  /** Paid credits: whether Quota may use them once the plan is used up, whether there are any, and how many (null: unknown). */
  credits: { on: boolean; available: boolean | null; amount: number | 'unlimited' | null }
}
/** A chat of DSH and the model it is set to. */
export interface ChatModel { provider: SubscriptionProvider; model: string; chat: string }
/** What the model picker offers beside the model. */
export interface ChatOptions {
  /** Null for a model with one speed. */
  fast: { on: boolean; description: string | null } | null
  /** Null while accounts are pooled, or when there is only one. */
  account: { id: string; choices: { id: string; name: string }[] } | null
}
/** Which account a new conversation gets. soonest: the one that resets first. turns: each in turn. off: the one the user picked. */
export type PoolRule = 'soonest' | 'turns' | 'off'

export interface Pool {
  provider: SubscriptionProvider
  name: string // "Codex", "Grok"
  rule: PoolRule
  accounts: SubscriptionAccount[]
  /** All accounts in the pool together. Only windows every pooled account reports. */
  combined: QuotaWindow[]
}
export interface ImportCandidate {
  id: string
  provider: SubscriptionProvider
  name: string
}
export interface Subscriptions {
  pools: Pool[] // Codex, then Grok
  /** The Codex app's login on this Mac, when it is not in Quota yet. */
  importable: ImportCandidate[]
}
/** What the user confirms before a reset is spent. The ticket works once and expires quickly. */
export interface ResetTicket {
  ticket: string
  expiresAt: number
  accountName: string
  windowLabel: string
  usedPercent: number | null
}
export interface LoginFlow {
  flowId: string
  url: string // the page opens this in the user's browser
  state: 'waiting' | 'done' | 'failed' | 'expired'
  message: string | null
}

export type ApiKind = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'
/** A limit the provider sets on a key. `money`: it is on spending; otherwise it is one of a plan. */
export interface KeyLimit extends QuotaWindow { money: { spentUsd: number; limitUsd: number } | null }
/** Any model provider set up in DSH, apart from Quota's own Codex and Grok. One API key is one provider. */
export interface Api {
  id: string // DSH provider id
  name: string
  kind: ApiKind | null
  baseUrl: string | null
  models: { id: string; name: string }[]
  hasKey: boolean
  /** Covered by a plan, so nothing is paid per request. */
  plan: boolean
  /** Empty: the key has no limit. null: the provider does not say, or did not answer. */
  keyLimits: KeyLimit[] | null
  /** DSH knows this provider's prices, so its spend can be counted and limited. False for servers and gateways of the user's own. */
  priced: boolean
  /** null: no price is known for what it was used for. Never show that as $0. */
  spentThisMonth: Money | null
  monthlyLimitUsd: number | null
  /** Why Quota is refusing DSH requests to it, or null. limit: it is used up. unchecked: Quota cannot read its spend right now. */
  blocked: 'limit' | 'unchecked' | null
}
export interface Apis {
  apis: Api[]
  monthStartsAt: number // epoch ms, local time
}

export interface Methods {
  // Answered by the Rust core
  usage: { params: { range: Range }; value: Usage }
  // Answered by the subscription engine (plugin/subscriptions), in the host half
  subscriptions: { params: { refresh?: boolean }; value: Subscriptions }
  'account.import': { params: { id: string }; value: Subscriptions }
  'account.pause': { params: { id: string; paused: boolean }; value: Subscriptions }
  'account.credits': { params: { id: string; on: boolean }; value: Subscriptions }
  'chat.options': { params: ChatModel; value: ChatOptions }
  'chat.fast': { params: ChatModel & { on: boolean }; value: ChatOptions }
  'chat.account': { params: ChatModel & { id: string }; value: ChatOptions }
  'pool.rule': { params: { provider: SubscriptionProvider; rule: PoolRule }; value: Subscriptions }
  /** Forgets the account in Quota only. It never signs another app out. */
  'account.remove': { params: { id: string }; value: Subscriptions }
  'login.start': { params: { provider: SubscriptionProvider }; value: LoginFlow }
  'login.status': { params: { flowId: string }; value: LoginFlow }
  'login.cancel': { params: { flowId: string }; value: null }
  'reset.prepare': { params: { accountId: string; resetId: string }; value: ResetTicket }
  'reset.use': { params: { ticket: string }; value: { result: 'reset' | 'nothing_to_reset'; subscriptions: Subscriptions } }
  // Answered by the DSH host half, which adds spend and limits from the core
  apis: { params: Record<string, never>; value: Apis }
  'api.limit': { params: { id: string; monthlyUsd: number | null }; value: Apis }
}

// Host to core only, never reachable from the page:
/** Dollars per million tokens. */
export interface Price { input: number; output: number; cachedInput: number | null; cacheWrite: number | null }
export interface UsageRecord {
  source: string // as UsageSource.id
  name: string
  kind: SourceKind
  model: string
  account: string | null // Quota account id for subscriptions
  tokens: { input: number; output: number; cached: number; cacheWrite: number; total: number } | null // null: none reported, as with media
  price: Price | null
  /** The answer was cut off, so its real usage is higher than `tokens`. Its cost is counted and marked partial. */
  cutOff?: boolean
}
export interface Spend { source: string; spentThisMonth: Money | null; monthlyLimitUsd: number | null; blocked: boolean }
export interface CoreMethods {
  record: { params: UsageRecord; value: Spend }
  spend: { params: Record<string, never>; value: { monthStartsAt: number; sources: Spend[] } }
  'limit.set': { params: { source: string; monthlyUsd: number | null }; value: Spend }
}
