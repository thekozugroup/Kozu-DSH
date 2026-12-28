// What Quota asks OpenAI and xAI.
// Adapted from the projects named in THIRD_PARTY_NOTICES.md.
import { createHash } from 'node:crypto'
import type { ErrorCode, SubscriptionProvider } from '../client/types'
import { quotaError } from '../lib/failure.js'
import type { Io } from './io'

export const NAMES = { codex: 'Codex', grok: 'Grok' } as const
const HOSTS = new Set(['auth.openai.com', 'chatgpt.com', 'auth.x.ai', 'accounts.x.ai', 'cli-chat-proxy.grok.com', 'grok.com'])

const CODEX_CLIENT = 'app_EMoamEEZ73f0CkXaXp7hrann'
const GROK_CLIENT = 'b1a00492-073a-47ea-816f-4c329264a828'
/** Where each provider sends the browser back to, with the ports in io.ts. Registered with the client ids, so fixed. */
export const CALLBACKS = { codex: { host: 'localhost', path: '/auth/callback' }, grok: { host: '127.0.0.1', path: '/callback' } } as const

/** The tokens of an own login. A followed login never has this type: see Followed in logins.ts. */
export interface Grant { access: string; refresh: string; expires: number }
export interface Window { id: string; label: string; usedPercent: number; resetsAt: number | null; seconds: number }
export interface Credit { id: string; title: string | null; expiresAt: number | null }
/** `credits` are resets. `hasCredits`: there is paid credit to go on with once the plan is used up, and `paid` is how much. */
export interface Quota { plan: string | null; windows: Window[]; credits: Credit[] | null; hasCredits: boolean; paid: number | 'unlimited' | null }

type Json = Record<string, any>
const object = (value: unknown): Json => (typeof value === 'object' && value !== null ? value as Json : {})
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const date = (value: unknown): number | null => (typeof value === 'string' ? number(Date.parse(value)) : null)
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** The claims of a token, unchecked: they only tell accounts apart, and the provider checks the token itself. */
function claims(token: string | null | undefined): Json {
  try {
    return object(JSON.parse(Buffer.from(token!.split('.')[1]!, 'base64url').toString('utf8')))
  } catch {
    return {}
  }
}
export function expiry(token: string): number | null {
  const seconds = number(claims(token).exp)
  return seconds === null ? null : seconds * 1000
}

export interface Identity {
  /** The same for the same upstream account, wherever its login was found. */
  id: string
  name: string
  plan: string | null
  /** The ChatGPT account id Codex requests carry. */
  upstream: string | null
}
const GROK_TIERS = ['Free', 'SuperGrok', 'X Basic', 'X Premium', 'X Premium+', 'SuperGrok Heavy', 'SuperGrok Lite', 'SuperGrok Plus']

export function identify(provider: SubscriptionProvider, access: string, known: { idToken?: string | null; email?: unknown; account?: unknown } = {}): Identity | null {
  const own = claims(access)
  const signed = claims(known.idToken)
  const identity = (parts: (string | null)[], email: string | null, plan: string | null, upstream: string | null) => ({
    id: `${provider}-${hash(JSON.stringify(parts)).slice(0, 16)}`, name: email ?? `${NAMES[provider]} account`, plan, upstream,
  })
  if (provider === 'grok') {
    const subject = text(own.sub) ?? text(signed.sub) ?? text(known.account)
    if (subject === null) return null
    return identity([subject], text(own.email) ?? text(signed.email) ?? text(known.email), GROK_TIERS[own.tier] ?? null, null)
  }
  const auth = object(own['https://api.openai.com/auth'])
  const account = text(auth.chatgpt_account_id) ?? text(known.account)
  if (account === null) return null
  const email = text(object(own['https://api.openai.com/profile']).email) ?? text(own.email)
  const plan = text(auth.chatgpt_plan_type)
  // One ChatGPT workspace can hold several people, so the account id alone is not enough.
  return identity([account, text(auth.chatgpt_user_id) ?? text(auth.user_id) ?? email], email ?? text(signed.email) ?? text(known.email), plan && capital(plan), account)
}
const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** Failures never quote the provider: an answer can repeat what it was sent. */
const refusal = (code: ErrorCode, message: string, more: { status?: number; retryAt?: number | null } = {}) => Object.assign(quotaError(code, message), more)

async function ask(io: Io, provider: SubscriptionProvider, url: string, init: RequestInit, timeout: number, signal?: AbortSignal) {
  const { protocol, host, username } = new URL(url)
  if (protocol !== 'https:' || !HOSTS.has(host) || username !== '') throw refusal('internal', `Quota does not send logins to ${host}.`)
  const limit = AbortSignal.timeout(timeout)
  try {
    const response = await io.fetch(url, { ...init, redirect: 'error', signal: signal === undefined ? limit : AbortSignal.any([limit, signal]) })
    const body = Buffer.from(await response.arrayBuffer())
    return { status: response.status, headers: response.headers, body, json: () => parse(body) }
  } catch {
    throw refusal('upstream_failed', `${NAMES[provider]} did not answer.`)
  }
}
function parse(body: Buffer): Json {
  try {
    return object(JSON.parse(body.toString('utf8')))
  } catch {
    return {}
  }
}
function mustBeOk(io: Io, provider: SubscriptionProvider, { status, headers }: { status: number; headers: Headers }) {
  if (status >= 200 && status < 300) return
  const after = headers.get('retry-after')
  const retryAt = after === null ? null : /^\d+$/.test(after.trim()) ? io.now() + Number(after) * 1000 : date(after)
  throw refusal('upstream_failed', `${NAMES[provider]} refused the request.`, { status, retryAt })
}

// Signing in and renewing

/** xAI publishes its addresses. `ask` still only accepts xAI's own hosts. */
async function xai(io: Io): Promise<{ authorize: string; token: string }> {
  const answer = await ask(io, 'grok', 'https://auth.x.ai/.well-known/openid-configuration', { headers: { accept: 'application/json' } }, 10_000)
  mustBeOk(io, 'grok', answer)
  const { authorization_endpoint: authorize, token_endpoint: token } = answer.json()
  for (const url of [authorize, token]) {
    if (!/^https:\/\/(auth|accounts)\.x\.ai\//.test(String(url))) throw refusal('upstream_failed', 'Grok gave a sign-in address that is not its own.')
  }
  return { authorize, token }
}

export async function authorizeUrl(io: Io, provider: SubscriptionProvider, flow: { redirectUri: string; state: string; challenge: string; nonce: string }): Promise<string> {
  const common = { response_type: 'code', redirect_uri: flow.redirectUri, code_challenge: flow.challenge, code_challenge_method: 'S256', state: flow.state }
  if (provider === 'grok') {
    return `${(await xai(io)).authorize}?${new URLSearchParams({
      ...common, client_id: GROK_CLIENT, scope: 'openid profile email offline_access grok-cli:access api:access', nonce: flow.nonce,
    })}`
  }
  return `https://auth.openai.com/oauth/authorize?${new URLSearchParams({
    ...common, client_id: CODEX_CLIENT, scope: 'openid profile email offline_access api.connectors.read api.connectors.invoke',
    id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', originator: 'codex_cli_rs',
  })}`
}

/** The refresh token is dead for good after these. Anything else may pass. */
const FINAL = new Set(['invalid_grant', 'refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated', 'token_invalidated', 'account_deactivated', 'deactivated_workspace'])

export const tokenUrl = async (io: Io, provider: SubscriptionProvider) => provider === 'codex' ? 'https://auth.openai.com/oauth/token' : (await xai(io)).token

async function tokens(io: Io, provider: SubscriptionProvider, url: string, body: Record<string, string>, asJson: boolean, signal?: AbortSignal): Promise<Grant & { idToken: string | null }> {
  const answer = await ask(io, provider, url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': asJson ? 'application/json' : 'application/x-www-form-urlencoded' },
    body: asJson ? JSON.stringify(body) : new URLSearchParams(body).toString(),
  }, 15_000, signal)
  const json = answer.json()
  if ([400, 401, 403].includes(answer.status) && FINAL.has(text(json.error) ?? text(object(json.error).code) ?? '')) {
    throw refusal('needs_login', `${NAMES[provider]} ended this login. Sign in again.`)
  }
  mustBeOk(io, provider, answer)
  const access = text(json.access_token)
  const refresh = text(json.refresh_token) ?? body.refresh_token
  if (access === null || refresh === undefined) throw refusal('upstream_failed', `${NAMES[provider]} answered without a login.`)
  return { access, refresh, expires: expiry(access) ?? io.now() + (number(json.expires_in) ?? 3600) * 1000, idToken: text(json.id_token) }
}
export const exchange = async (io: Io, provider: SubscriptionProvider, code: string, verifier: string, redirectUri: string, signal: AbortSignal) =>
  tokens(io, provider, await tokenUrl(io, provider), { grant_type: 'authorization_code', client_id: provider === 'codex' ? CODEX_CLIENT : GROK_CLIENT, code, code_verifier: verifier, redirect_uri: redirectUri }, false, signal)
/** Spends the refresh token. Only logins.ts calls it, under the credential lock, and never gives it up half way. */
export const refresh = (io: Io, provider: SubscriptionProvider, url: string, token: string) =>
  tokens(io, provider, url, { grant_type: 'refresh_token', client_id: provider === 'codex' ? CODEX_CLIENT : GROK_CLIENT, refresh_token: token }, provider === 'codex')

// Quota

const HOUR = 3600
/** By length: the providers move windows between slots. */
function windowOf(seconds: number, usedPercent: number, resetsAt: number | null): Window {
  const hours = Math.round(seconds / HOUR)
  const [id, label] = hours >= 28 * 24 ? ['monthly', 'Monthly']
    : hours === 7 * 24 ? ['weekly', 'Weekly']
      : hours >= 48 ? [`${hours}h`, `${Math.round(hours / 24)} days`]
        : [`${hours}h`, hours === 1 ? '1 hour' : `${hours} hours`]
  return { id: id!, label: label!, usedPercent: Math.min(100, Math.max(0, usedPercent)), resetsAt, seconds }
}

const codexHeaders = (access: string, account: string | null) => ({
  authorization: `Bearer ${access}`, accept: 'application/json', originator: 'codex_cli_rs', ...(account !== null && { 'chatgpt-account-id': account }),
})
const CODEX_CREDITS = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const codexCreditHeaders = (access: string, account: string | null) => ({ ...codexHeaders(access, account), originator: 'Codex Desktop', 'openai-beta': 'codex-1' })

async function codexQuota(io: Io, access: string, account: string | null): Promise<Quota> {
  const answer = await ask(io, 'codex', 'https://chatgpt.com/backend-api/wham/usage', { headers: codexHeaders(access, account) }, 10_000)
  mustBeOk(io, 'codex', answer)
  const json = answer.json()
  const windows: Window[] = []
  for (const slot of ['primary_window', 'secondary_window', 'tertiary_window']) {
    const window = object(object(json.rate_limit)[slot])
    const [used, seconds, at, after] = [window.used_percent, window.limit_window_seconds, window.reset_at, window.reset_after_seconds].map(number)
    if (used == null || seconds == null || seconds <= 0) continue
    windows.push(windowOf(seconds, used, at != null ? at * 1000 : after != null ? io.now() + after * 1000 : null))
  }
  const plan = text(json.plan_type)
  const none = object(json.rate_limit_reset_credits).available_count === 0
  const paid = object(json.credits)
  return {
    plan: plan && capital(plan), windows,
    hasCredits: (paid.has_credits === true || paid.unlimited === true) && paid.overage_limit_reached !== true,
    // OpenAI writes the number as text.
    paid: paid.unlimited === true ? 'unlimited' : number(parseFloat(paid.balance)),
    credits: none ? [] : await codexCredits(io, access, account).catch(() => null),
  }
}
async function codexCredits(io: Io, access: string, account: string | null): Promise<Credit[]> {
  const answer = await ask(io, 'codex', CODEX_CREDITS, { headers: codexCreditHeaders(access, account) }, 10_000)
  mustBeOk(io, 'codex', answer)
  const { credits } = answer.json()
  if (!Array.isArray(credits)) throw refusal('upstream_failed', 'Codex gave no list of resets.')
  return credits.map(object)
    .filter(credit => credit.status === 'available' && credit.reset_type === 'codex_rate_limits' && /^[\x21-\x7e]{1,256}$/.test(String(credit.id)))
    .map(credit => ({ id: credit.id, title: text(credit.title), expiresAt: date(credit.expires_at) }))
}

const grokHeaders = (access: string) => ({ authorization: `Bearer ${access}`, 'x-xai-token-auth': 'xai-grok-cli' })

async function grokQuota(io: Io, access: string): Promise<Quota> {
  const [answer, credits] = await Promise.all([
    ask(io, 'grok', 'https://cli-chat-proxy.grok.com/v1/billing?format=credits', { headers: { ...grokHeaders(access), accept: 'application/json' } }, 10_000),
    grokCredits(io, access).catch(() => null),
  ])
  mustBeOk(io, 'grok', answer)
  const json = answer.json()
  const config = object(json.config)
  const period = object(config.currentPeriod)
  const windows: Window[] = []
  // xAI leaves out a zero, but it also leaves out what it does not report. Unknown is the honest reading.
  const used = number(config.creditUsagePercent)
  const [start, end] = [date(period.start), date(period.end)]
  const seconds = period.type === 'USAGE_PERIOD_TYPE_WEEKLY' ? 168 * HOUR : start !== null && end !== null ? (end - start) / 1000 : null
  if (used !== null && seconds !== null && seconds > 0) windows.push(windowOf(seconds, used, end))
  const [spent, limit] = [number(object(config.used).val), number(object(config.monthlyLimit).val)]
  if (spent !== null && limit !== null && limit > 0 && windows[0]?.id !== 'monthly') windows.push(windowOf(720 * HOUR, spent / limit * 100, date(config.billingPeriodEnd)))
  // xAI does not say what its balance is counted in, so it is not shown as an amount.
  return { plan: text(json.subscriptionTier), windows, credits, hasCredits: (number(object(config.prepaidBalance).val) ?? 0) > 0, paid: null }
}

export const quota = (io: Io, provider: SubscriptionProvider, access: string, account: string | null) =>
  provider === 'codex' ? codexQuota(io, access, account) : grokQuota(io, access)

// Resets

/** `uncertain` for everything that is not a clear yes or no: the reset may have been used. */
export type Redeemed = 'reset' | 'nothing_to_reset' | 'no_credit' | 'uncertain'

export async function redeem(io: Io, provider: SubscriptionProvider, access: string, account: string | null, creditId: string, requestId: string): Promise<Redeemed> {
  try {
    if (provider === 'grok') {
      await grokCall(io, access, 'RedeemReset', Buffer.concat([Buffer.from([0x0a]), varint(Buffer.byteLength(creditId)), Buffer.from(creditId)]))
      return 'reset'
    }
    const answer = await ask(io, 'codex', `${CODEX_CREDITS}/consume`, {
      method: 'POST',
      headers: { ...codexCreditHeaders(access, account), 'content-type': 'application/json' },
      body: JSON.stringify({ redeem_request_id: requestId, credit_id: creditId }),
    }, 20_000)
    mustBeOk(io, 'codex', answer)
    const { code } = answer.json()
    // The request id is Quota's own, so "already" means this very reset went through.
    return code === 'reset' || code === 'already_redeemed' ? 'reset' : code === 'nothing_to_reset' || code === 'no_credit' ? code : 'uncertain'
  } catch {
    return 'uncertain'
  }
}

async function grokCredits(io: Io, access: string): Promise<Credit[]> {
  const credits: Credit[] = []
  for (const [field, value] of protobuf(await grokCall(io, access, 'GetRemainingResets', Buffer.alloc(0)))) {
    if (field !== 10 || typeof value === 'number') continue
    const token = new Map(protobuf(value))
    const [id, end] = [token.get(10), token.get(30)]
    if (!(id instanceof Buffer) || id.length === 0) continue
    const seconds = end instanceof Buffer ? new Map(protobuf(end)).get(1) : undefined
    credits.push({ id: id.toString('utf8'), title: null, expiresAt: typeof seconds === 'number' ? seconds * 1000 : null })
  }
  return credits
}

/** One gRPC-web call: frames of one flag byte and a four-byte length, the last one (0x80) with the status. */
async function grokCall(io: Io, access: string, method: string, message: Buffer): Promise<Buffer> {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(message.length, 1)
  const answer = await ask(io, 'grok', `https://grok.com/prod_mc_billing.ConsumerUiSvc/${method}`, {
    method: 'POST',
    headers: { ...grokHeaders(access), 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
    body: Buffer.concat([head, message]),
  }, 20_000)
  mustBeOk(io, 'grok', answer)
  const data: Buffer[] = []
  let status = answer.headers.get('grpc-status')
  for (let at = 0; at < answer.body.length;) {
    const end = at + 5 + (at + 5 <= answer.body.length ? answer.body.readUInt32BE(at + 1) : Infinity)
    if (end > answer.body.length) throw refusal('upstream_failed', 'Grok gave an incomplete answer.')
    const part = answer.body.subarray(at + 5, end)
    if (answer.body[at] === 0x80) status = /^grpc-status:\s*(\d+)\s*$/im.exec(part.toString('latin1'))?.[1] ?? status
    else data.push(part)
    at = end
  }
  if (status !== '0') throw refusal('upstream_failed', 'Grok did not confirm the request.')
  return Buffer.concat(data)
}

function varint(value: number): Buffer {
  const bytes = []
  for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 | 128)
  return Buffer.from([...bytes, value])
}
/** Field number and value of each field: a number, or the bytes of anything with a length. */
function protobuf(bytes: Buffer): [number, number | Buffer][] {
  const fields: [number, number | Buffer][] = []
  let at = 0
  const read = () => {
    let value = 0
    for (let shift = 0; shift < 10; shift++) {
      const byte = bytes[at++]
      if (byte === undefined) break
      value += (byte & 127) * 2 ** (7 * shift)
      if (byte < 128) return value
    }
    throw refusal('upstream_failed', 'Grok gave an answer Quota cannot read.')
  }
  while (at < bytes.length) {
    const tag = read()
    const wire = tag % 8
    let value: number | Buffer
    if (wire === 0) value = read()
    else {
      const length = wire === 2 ? read() : wire === 1 ? 8 : wire === 5 ? 4 : Infinity
      if (at + length > bytes.length) throw refusal('upstream_failed', 'Grok gave an answer Quota cannot read.')
      value = bytes.subarray(at, at += length)
    }
    fields.push([Math.floor(tag / 8), value])
  }
  return fields
}
