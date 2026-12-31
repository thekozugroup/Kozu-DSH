// @ts-check
/** Answers that nobody waits long for, whatever the engine is doing. */
import { setTimeout as pause } from 'node:timers/promises'

/** A page that is this late does not seem slow. */
const PATIENCE_MS = 200

/**
 * Wait for something, but not longer than this. Nothing: it is not there yet.
 * @template T
 * @param {Promise<T>} answer
 * @param {number} ms
 * @returns {Promise<T | undefined>}
 */
export const within = (answer, ms) => Promise.race([answer, pause(ms, undefined, { ref: false })])

/** The answer to a question that is asked again and again. @template T */
export class Latest {
  /** @type {{ value: T, at: number } | undefined} */
  #last
  /** @type {Promise<void> | undefined} */
  #asking

  /**
   * @param {() => Promise<T>} ask
   * @param {number} freshMs - for so long an answer is good.
   */
  constructor(ask, freshMs) {
    this.ask = ask
    this.freshMs = freshMs
  }

  /** The last answer. Nothing: there was none yet. @returns {Promise<T | undefined>} */
  async get() {
    if (this.#last === undefined || Math.abs(Date.now() - this.#last.at) > this.freshMs) {
      if (this.#asking === undefined) {
        const asking = this.ask().then((value) => {
          if (this.#asking === asking) this.#last = { value, at: Date.now() }
        }).catch(() => {}).finally(() => {
          if (this.#asking === asking) this.#asking = undefined
        })
        this.#asking = asking
      }
      await within(this.#asking, PATIENCE_MS)
    }
    return this.#last?.value
  }

  /** The last answer, without asking for a new one. */
  get last() {
    return this.#last?.value
  }

  /** Something has changed, so also an answer that is on its way is out of date. */
  forget() {
    this.#last = this.#asking = undefined
  }
}
