// What went wrong upstream, and what may be done about it.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/providers/rate-limit.ts, src/providers/common.ts, src/translate/responses.ts.
import { isContextWindowExceededError, isQuotaExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'
import type { Tokens } from '../contract'
import { fields, text } from './json'
import type { Fields } from './json'

/** `reasoning`: the service could not read the encrypted reasoning it was sent. `forbidden`: this account may not do it. */
export type Refusal = 'limited' | 'unauthorized' | 'reasoning' | 'forbidden'

interface Facts {
  /** The service turned the request down, so sending it again cannot pay for it twice. */
  refusal?: Refusal
  /** When a limit ends, epoch ms. */
  retryAt?: number | null
  tokens?: Tokens | null
  status?: number
}

export class UpstreamError extends LlmError {
  readonly refusal: Refusal | undefined
  readonly retryAt: number | null
  tokens: Tokens | null

  constructor(message: string, code: BuiltinLlmFailureCode, { refusal, retryAt = null, tokens = null, status }: Facts = {}) {
    super(message, code, {
      ...status === undefined ? {} : { status },
      // DSH waits this long before it tries again, and shows the message instead when that is too long.
      ...retryAt === null ? {} : { providerRetryAfterMs: Math.max(1, retryAt - Date.now()) },
    })
    this.refusal = refusal
    this.retryAt = retryAt
    this.tokens = tokens
  }
}

const YEAR = 366 * 24 * 3600_000

/** Seconds from now, a time in seconds or milliseconds, or a date. */
function moment(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  const now = Date.now()
  const at = number >= 1e12 ? number : number >= 1e9 ? number * 1000 : number > 0 ? now + number * 1000 : typeof value === 'string' ? Date.parse(value) : NaN
  return at > now && at < now + YEAR ? Math.round(at) : null
}

function retryAt(sources: (Fields | undefined)[], headers: Fields): number | null {
  for (const source of sources) {
    for (const name of ['resets_at', 'reset_at', 'resets_in_seconds', 'reset_after_seconds', 'retry_after', 'retry_after_seconds']) {
      const at = moment(source?.[name])
      if (at !== null) return at
    }
  }
  return moment(Number(text(headers['retry-after-ms'])) / 1000) ?? moment(headers['retry-after'])
}

export interface Answered {
  name: string
  /** The access token, which an answer could repeat. */
  secret: string
  /** Absent when the answer had begun and the error came inside it. */
  status?: number
  headers?: Headers
  /** The parsed body or event, or its text when it is not JSON. */
  payload: unknown
}

/** Reads an error answer of OpenAI or xAI. */
export function refused({ name, secret, status, headers, payload }: Answered): UpstreamError {
  const root = fields(payload) ?? {}
  const found = fields(root.response)?.error ?? root.error ?? root.detail
  const nested = fields(found)
  const code = text(nested?.code) ?? text(nested?.type) ?? text(root.code) ?? ''
  const said = (text(nested?.message) ?? text(found) ?? text(root.message) ?? code).replaceAll(secret, '…').slice(0, 500)
  const detail = `${code} ${said}`
  const message = said === ''
    ? `${name} answered with ${status === undefined ? 'an error it did not explain' : `HTTP ${status}`}.`
    : `${name}: ${said}`
  const facts = { ...status === undefined ? {} : { status } }

  if (status === 401) return new UpstreamError(message, 'HTTP_401', { ...facts, refusal: 'unauthorized' })
  if (status === 402 || status === 429 || /usage_limit|rate_limit|quota/i.test(code) || ([403, undefined].includes(status) && isQuotaExceededError(detail))) {
    const at = retryAt([nested, root], { ...Object.fromEntries(headers ?? []), ...fields(nested?.headers) })
    return new UpstreamError(message, 'RATE_LIMIT', { ...facts, refusal: 'limited', retryAt: at })
  }
  if (isContextWindowExceededError(detail)) return new UpstreamError(message, 'CONTEXT_WINDOW_EXCEEDED', facts)
  if (/invalid_encrypted_content/i.test(code) || /encrypted.{0,40}(could not|cannot) be/i.test(said)) {
    return new UpstreamError(message, 'INVALID_REQUEST', { ...facts, refusal: 'reasoning' })
  }
  if (/content_filter|content_policy|cyber_policy/i.test(code)) return new UpstreamError(message, 'CONTENT_REFUSED', facts)
  if (/^invalid_/i.test(code) || [400, 404, 413, 422].includes(status ?? 0)) return new UpstreamError(message, 'INVALID_REQUEST', facts)
  if (status === undefined || [500, 503, 529].includes(status)) {
    return new UpstreamError(message, 'SERVER', { ...facts, retryAt: retryAt([], { ...Object.fromEntries(headers ?? []), ...fields(nested?.headers) }) })
  }
  if (status === 403) return new UpstreamError(message, 'HTTP_403', { ...facts, refusal: 'forbidden' })
  // Among them 502 and 504: a gateway gave up, and the model may still have worked.
  return new UpstreamError(message, `HTTP_${status}`, facts)
}

/** The connection was never made: finding the host or connecting to it failed. */
function neverSent(cause: Fields | undefined): boolean {
  return cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || cause?.syscall === 'connect' || cause?.syscall === 'getaddrinfo'
    || (Array.isArray(cause?.errors) && cause.errors.length > 0 && cause.errors.every(error => neverSent(fields(error))))
}

/** `fetch` failed. Its own message is left out, because it can repeat a header. */
export function unanswered(name: string, error: unknown): UpstreamError {
  const cause = fields(fields(error)?.cause)
  return neverSent(cause) ? new UpstreamError(`${name} could not be reached${text(cause?.code) ? ` (${cause?.code})` : ''}.`, 'TRANSPORT') : cutOff(name)
}

export const cutOff = (name: string) =>
  new UpstreamError(`The connection to ${name} was lost. The request was not sent again, because ${name} may have worked on it.`, 'STREAM_CLOSED')
