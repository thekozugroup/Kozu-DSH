// The contract between the Rust core, the DSH host half and the page.
// Host channel: ctx.connection.rpc.call('/quota', method, params) resolves to Result<...>.
// The core speaks the same methods over stdin/stdout, one JSON object per line:
//   -> {"id":1,"method":"spend","params":{}}
//   <- {"id":1,"ok":true,"value":{...}}  |  {"id":1,"ok":false,"error":{"code":"...","message":"..."}}

export type ErrorCode =
  | 'invalid'          // bad parameters
  | 'needs_login'      // the account has to sign in again
  | 'owner_running'    // opencodex is still running, so its login cannot be moved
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
export interface UsageDay { date: string /* YYYY-MM-DD */; sources: { id: string; totalTokens: number }[] }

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
  /** followed: another app renews this login and Quota only reads it. own: signed in through Quota. */
  login: 'followed' | 'own'
  followedFrom: 'opencodex' | 'codex-cli' | null
  /** Only for logins followed from opencodex. blocked: why it cannot be moved right now, or null when it can. */
  move: { blocked: string | null } | null
  state: 'ready' | 'limited' | 'needsLogin' | 'unavailable'
  /** Left out of the pool by the user. */
  paused: boolean
  /** Absent windows are unknown, never 0%. */
  windows: QuotaWindow[]
  /** null: could not be read. */
  resets: ResetCredit[] | null
}

/** Requests are spread by what is left on each account and how soon it resets. */
export interface Pool {
  provider: SubscriptionProvider
  name: string // "Codex", "Grok"
  accounts: SubscriptionAccount[]
  /** All accounts in the pool together. Only windows every pooled account reports. */
  combined: QuotaWindow[]
}
export interface ImportCandidate {
  id: string
  provider: SubscriptionProvider
  name: string
  from: 'opencodex' | 'codex-cli'
}
export interface Subscriptions {
  pools: Pool[] // Codex, then Grok
  /** Logins found on this Mac that are not in Quota yet. */
  importable: ImportCandidate[]
  /** Something that could sign an account out, such as opencodex running again with a login moved to Quota. */
  warning: string | null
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
/** Any model provider set up in DSH, apart from Quota's own Codex and Grok. One API key is one provider. */
export interface Api {
  id: string // DSH provider id
  name: string
  kind: ApiKind | null
  baseUrl: string | null
  models: { id: string; name: string }[]
  hasKey: boolean
  /** null: no price is known for what it was used for. Never show that as $0. */
  spentThisMonth: Money | null
  monthlyLimitUsd: number | null
  /** Why Quota is refusing DSH requests to it, or null. limit: it is used up. unchecked: Quota cannot read its spend right now. */
  blocked: 'limit' | 'unchecked' | null
}
/** masked is null for a server that needs no key. */
export interface ApiImport { id: string; name: string; masked: string | null; baseUrl: string; kind: ApiKind; from: 'opencodex' }
export interface Apis {
  apis: Api[]
  monthStartsAt: number // epoch ms, local time
  /** API keys and servers found in opencodex that are not in DSH yet. */
  importable: ApiImport[]
}

export interface Methods {
  // Answered by the Rust core
  usage: { params: { range: Range }; value: Usage }
  // Answered by the subscription engine (plugin/subscriptions), in the host half
  subscriptions: { params: { refresh?: boolean }; value: Subscriptions }
  'account.import': { params: { id: string }; value: Subscriptions }
  'account.pause': { params: { id: string; paused: boolean }; value: Subscriptions }
  /** Makes Quota the only app that renews a login followed from opencodex. Only while opencodex is stopped, only when the user asks. */
  'account.move': { params: { id: string }; value: Subscriptions }
  /** Forgets the account in Quota only. It never signs another app out. */
  'account.remove': { params: { id: string }; value: Subscriptions }
  'login.start': { params: { provider: SubscriptionProvider }; value: LoginFlow }
  'login.status': { params: { flowId: string }; value: LoginFlow }
  'login.cancel': { params: { flowId: string }; value: null }
  'reset.prepare': { params: { accountId: string; resetId: string }; value: ResetTicket }
  'reset.use': { params: { ticket: string }; value: { result: 'reset' | 'nothing_to_reset'; subscriptions: Subscriptions } }
  // Answered by the DSH host half, which adds spend and limits from the core
  apis: { params: Record<string, never>; value: Apis }
  'api.import': { params: { id: string }; value: Apis }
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
