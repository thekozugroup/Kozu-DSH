// @ts-check
/**
 * Monthly limits. The core knows them and what was spent; this refuses the
 * requests of a provider that has reached its own.
 *
 * Which providers have a limit is also kept in a file here, so that a core that
 * cannot start never reads as "no limits".
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { quotaError } from './failure.js'

/** How long a request to a provider with a limit may wait for the core. */
const CHECK_MS = 2000
const FILE = 'known-limits.json'

const text = (/** @type {unknown} */ error) => error instanceof Error ? error.message : String(error)

export const sourceOf = (/** @type {string} */ provider) => `api:${provider}`

export class Limits {
  /** Dollars by source. @type {Map<string, number>} */
  #known = new Map()
  /** What could not be written, and holds next to the file. @type {Map<string, number>} */
  #unsaved = new Map()

  /** Without the copy and without the core, nobody knows the limits. */
  hasCopy = false

  /** @param {{ core: import('./core.js').Core, recorder: import('./recorder.js').Recorder, folder: string, log: (message: string) => void }} options */
  constructor({ core, recorder, folder, log }) {
    this.core = core
    this.recorder = recorder
    this.folder = folder
    this.log = log
    this.#read()
  }

  /** @param {string} provider */
  has(provider) {
    return this.#read().has(sourceOf(provider))
  }

  /**
   * This month's spend by source, and why its requests are refused. A source without traffic or a limit is not in it.
   * @typedef {Pick<import('../client/types.ts').Api, 'spentThisMonth' | 'monthlyLimitUsd' | 'blocked'>} Checked
   * @param {AbortSignal} [signal]
   * @param {number} [answerMs]
   * @returns {Promise<{ monthStartsAt: number, sources: Map<string, Checked> }>}
   */
  async spend(signal, answerMs) {
    const counted = await Promise.race([this.recorder.drain(), delay(CHECK_MS, false, { ref: false })])
    /** @type {import('../client/types.ts').CoreMethods['spend']['value']} */
    const { monthStartsAt, sources } = await this.core.request('spend', {}, signal, answerMs)
    this.#keep(new Map(sources.flatMap(({ source, monthlyLimitUsd }) => monthlyLimitUsd === null ? [] : [[source, monthlyLimitUsd]])))
    return {
      monthStartsAt,
      sources: new Map(sources.map(({ source, spentThisMonth, monthlyLimitUsd, blocked }) => {
        const checked = counted && (this.recorder.lost.get(source) ?? 0) < monthStartsAt
        return [source, { spentThisMonth, monthlyLimitUsd, blocked: blocked ? 'limit' : monthlyLimitUsd === null || checked ? null : 'unchecked' }]
      })),
    }
  }

  /**
   * What there is to show without the core: every provider with a limit is being refused.
   * @returns {{ monthStartsAt: number, sources: Map<string, Checked> }}
   */
  lastKnown() {
    const now = new Date()
    return {
      monthStartsAt: new Date(now.getFullYear(), now.getMonth()).getTime(),
      sources: new Map([...this.#read()].map(([source, monthlyLimitUsd]) => [source, { spentThisMonth: null, monthlyLimitUsd, blocked: 'unchecked' }])),
    }
  }

  /**
   * @param {string} provider
   * @param {unknown} usd - dollars, or null for no limit.
   * @param {AbortSignal} [signal]
   */
  async set(provider, usd, signal) {
    // JSON would turn NaN and Infinity into null, which removes the limit.
    if (usd !== null && !(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)) {
      throw quotaError('invalid', 'A limit is an amount of 0 or more')
    }
    const source = sourceOf(provider)
    // Before the core has it: whatever happens in between, the provider is checked.
    if (usd !== null) this.#keep(new Map(this.#read()).set(source, usd))
    await this.core.request('limit.set', { source, monthlyUsd: usd }, signal)
    // The user has seen the spend and decided again.
    this.recorder.lost.delete(source)
    await this.spend(signal)
  }

  /**
   * Why a request to this provider must not be sent, or undefined when it may.
   * @param {string} provider
   * @param {() => string} nameOf
   * @param {AbortSignal} [signal]
   */
  async refusal(provider, nameOf, signal) {
    try {
      const entry = (await this.spend(signal, CHECK_MS)).sources.get(sourceOf(provider))
      if (entry?.blocked === 'limit') return `${nameOf()} reached its monthly limit of $${entry.monthlyLimitUsd}. Raise it in Quota.`
      if (entry?.blocked !== 'unchecked') return undefined
      throw new Error(this.recorder.lost.has(sourceOf(provider))
        ? 'An earlier one could not be counted, so it has spent more than Quota knows. Set its limit again in Quota to go on.'
        : 'Earlier requests are not counted yet.')
    } catch (error) {
      // The reader has left, and DSH ends the request without sending it.
      if (signal?.aborted === true) return undefined
      return `${nameOf()} has a monthly limit that Quota cannot check right now, so this request was not sent. ${text(error)}`
    }
  }

  /** Read each time, because another DSH may have changed a limit. What cannot be read changes nothing. */
  #read() {
    try {
      this.#known = new Map([...Object.entries(JSON.parse(readFileSync(join(this.folder, FILE), 'utf8'))), ...this.#unsaved])
      this.hasCopy = true
    } catch (/** @type {any} */ error) {
      this.hasCopy = false
      if (error?.code !== 'ENOENT') this.log('the copy of the monthly limits cannot be read')
    }
    return this.#known
  }

  /**
   * shortcut: an answer the core gave just before another DSH set a limit can undo that limit here until the next answer.
   * Lock the file if that ever shows.
   * @param {Map<string, number>} limits
   */
  #keep(limits) {
    const content = JSON.stringify(Object.fromEntries(limits))
    if (content === JSON.stringify(Object.fromEntries(this.#read())) && this.hasCopy && this.#unsaved.size === 0) return
    this.#known = limits
    try {
      const file = join(this.folder, FILE)
      // Another DSH may be writing too.
      const draft = `${file}.${process.pid}`
      mkdirSync(this.folder, { recursive: true, mode: 0o700 })
      writeFileSync(draft, content, { mode: 0o600 })
      // `mode` does nothing to a file that is already there.
      chmodSync(draft, 0o600)
      renameSync(draft, file)
      this.hasCopy = true
      this.#unsaved = new Map()
    } catch (error) {
      this.#unsaved = limits
      this.log(`the copy of the monthly limits cannot be written: ${text(error)}`)
    }
  }
}

/**
 * Asks before the request leaves. Nothing is sent when the reader stops first.
 * @param {() => Promise<string | undefined>} refusal
 * @param {() => AsyncIterable<any>} next
 */
export async function* guarded(refusal, next) {
  const message = await refusal()
  if (message === undefined) yield* next()
  // Not DSH's own code QUOTA, which it may retry and answers with a notice about DeepSeek credit.
  else yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'QUOTA_LIMIT_REACHED' } } }
}
