// @ts-check
/**
 * Hands usage to the core, one record after another, and keeps what the core
 * cannot take yet. Callers never wait and never see a failure.
 */
import { setImmediate, setTimeout as delay } from 'node:timers/promises'

/** @typedef {import('../client/types.ts').UsageRecord} UsageRecord */

/** Hours of heavy use. */
const MOST = 5000
/** The pause after a failed try. It doubles with each, up to the longest. */
const RETRY_MS = 2000
const LONGEST_RETRY_MS = 60_000
const LAST_CHANCE_MS = 1000

export class Recorder {
  /**
   * When a source last had a request that is not counted, or perhaps not: its spend is too low for the rest of that month.
   * shortcut: forgotten when DSH restarts, keep it in a file if the core turns out to crash.
   * @type {Map<string, number>}
   */
  lost = new Map()

  /** @type {{ entry: UsageRecord | (() => Promise<UsageRecord>), source: string }[]} */
  #waiting = []
  /** @type {Promise<boolean> | undefined} */
  #running
  /** @type {NodeJS.Timeout | undefined} */
  #retry
  #pause = RETRY_MS
  #dropped = 0
  #said = ''

  /**
   * @param {import('./core.js').Core} core
   * @param {(message: string) => void} log
   */
  constructor(core, log) {
    this.core = core
    this.log = log
  }

  /**
   * Safe to pass around as a function.
   * @param {UsageRecord | (() => Promise<UsageRecord>)} entry - a function is called later, outside the request it is about.
   * @param {string} source - of the record; a function comes with it.
   */
  record = (entry, source = /** @type {UsageRecord} */ (entry).source) => {
    if (this.#waiting.length >= MOST) {
      this.lost.set(/** @type {any} */ (this.#waiting.shift()).source, Date.now())
      if (this.#dropped++ === 0) this.log(`the quota helper has been away for ${MOST} requests; the oldest are no longer counted`)
    }
    this.#waiting.push({ entry, source })
    // During a pause the next try is already set.
    if (this.#retry === undefined) void this.drain()
  }

  /** Whether the core now has everything. Never rejects. */
  drain() {
    if (this.#running !== undefined || this.#waiting.length === 0) return this.#running ?? Promise.resolve(true)
    this.#running = this.#run()
    return this.#running
  }

  async #run() {
    clearTimeout(this.#retry)
    this.#retry = undefined
    // Lets the request that has just ended go on first.
    await setImmediate()
    try {
      for (let next = this.#waiting.shift(); next !== undefined; next = this.#waiting.shift()) {
        try {
          if (typeof next.entry === 'function') next.entry = await next.entry()
          await this.core.request('record', next.entry)
          this.#pause = RETRY_MS
          this.#said = ''
        } catch (/** @type {any} */ error) {
          const message = error instanceof Error ? error.message : String(error)
          // Both mean that the core has not stored it.
          if (error?.sent === false || error?.code === 'internal') {
            this.#waiting.unshift(next)
            // The core has said itself why it is not running.
            if (error.sent !== false && message !== this.#said) this.log(`requests wait to be counted: ${this.#said = message}`)
            this.#retry = setTimeout(() => { void this.drain() }, this.#pause)
            this.#retry.unref()
            this.#pause = Math.min(this.#pause * 2, LONGEST_RETRY_MS)
            return false
          }
          // Refused, or sent and not answered: a second time could count it twice.
          this.lost.set(next.source, Date.now())
          this.log(`a request may be missing from the usage: ${message}`)
        }
      }
      return true
    } finally {
      this.#running = undefined
    }
  }

  /** Before the core ends. */
  async stop() {
    await Promise.race([this.drain(), delay(LAST_CHANCE_MS, undefined, { ref: false })])
    clearTimeout(this.#retry)
    if (this.#waiting.length > 0) this.log(`${this.#waiting.length} requests were not counted`)
  }
}
