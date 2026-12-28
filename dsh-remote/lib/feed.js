// @ts-check
/** A queue one consumer reads as an async iterable. */

/** @template T */
export class Feed {
  /** @type {T[]} */
  #items = []
  /** @type {(() => void) | undefined} */
  #wake
  #done = false
  /** @type {unknown} */
  #failure
  #failed = false

  /** @param {T} item */
  push(item) {
    if (this.#done) return
    this.#items.push(item)
    this.#wake?.()
  }

  /** Finish after the queued items. */
  end() {
    this.#done = true
    this.#wake?.()
  }

  /**
   * Finish with an error after the queued items.
   * @param {unknown} error
   */
  fail(error) {
    if (this.#done) return
    this.#failed = true
    this.#failure = error
    this.end()
  }

  /**
   * Read until the feed finishes or `signal` aborts.
   * @param {AbortSignal} signal
   * @returns {AsyncGenerator<T, void, void>}
   */
  async *read(signal) {
    const stop = () => { this.#wake?.() }
    signal.addEventListener('abort', stop, { once: true })
    try {
      while (!signal.aborted) {
        if (this.#items.length > 0) yield /** @type {T} */ (this.#items.shift())
        else if (this.#done) break
        else await new Promise(resolve => { this.#wake = () => { resolve(undefined) } })
      }
      if (this.#failed && !signal.aborted) throw this.#failure
    } finally {
      signal.removeEventListener('abort', stop)
      this.#done = true
      this.#items.length = 0
    }
  }
}
