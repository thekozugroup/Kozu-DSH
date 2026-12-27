// @ts-check
/**
 * Counts what DSH's model requests use.
 *
 * This is in the path of every model request of DSH. The reader gets the very
 * promises of the stream below, so nothing is added, delayed or caught, and
 * whatever goes wrong in here stays in here.
 */

/**
 * @typedef {{ inputTokens: number, outputTokens: number, totalTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} TokenUsage
 */

/**
 * The same stream, watched.
 * @param {AsyncIterable<any>} stream
 * @param {(usage: TokenUsage | null, cutOff: boolean) => void} ended - called once, before the reader sees the last
 *   chunk; null when the answer reported no usage. `cutOff`: it used more than it reported. Not called for a request
 *   that failed before anything arrived: it was not billed for all we know.
 * @returns {AsyncIterable<any>}
 */
export function metered(stream, ended) {
  /** DSH's own reader keeps the last report too: each one is the total so far. @type {TokenUsage | null} */
  let usage = null
  let began = false
  let complete = false
  let over = false
  const end = () => {
    if (over) return
    over = true
    if (usage !== null || began || complete) ended(usage, usage !== null && !complete)
  }
  const seen = (/** @type {IteratorResult<any>} */ result) => {
    const chunk = result?.value
    if (chunk?.type === 'usage') {
      // DSH writes zeros where the provider reported nothing.
      if (tokensOf(chunk.usage).total > 0) usage = chunk.usage
    } else if (chunk?.type === 'finish') complete = !['error', 'aborted'].includes(chunk.reason?.kind)
    else if (result?.done !== true) began = true
    // Nothing follows 'finish', and a reader may stop there without saying so.
    if (result?.done === true || chunk?.type === 'finish') end()
  }
  /** @template T @param {T} promise @param {(result: any) => void} then @returns {T} */
  const watched = (promise, then) => {
    Promise.resolve(promise).then(then).catch(end)
    return promise
  }
  return {
    [Symbol.asyncIterator]() {
      const source = stream[Symbol.asyncIterator]()
      /** @type {AsyncIterator<any>} */
      const iterator = { next: (...args) => watched(source.next(...args), seen) }
      if (source.return !== undefined) iterator.return = value => watched(/** @type {any} */ (source).return(value), end)
      if (source.throw !== undefined) iterator.throw = error => watched(/** @type {any} */ (source).throw(error), end)
      return iterator
    },
  }
}

/**
 * DSH counts cached input apart from input; the core's input includes it.
 * @param {TokenUsage} usage
 */
export function tokensOf({ inputTokens, outputTokens, totalTokens, cacheReadTokens = 0, cacheWriteTokens = 0 }) {
  const input = inputTokens + cacheReadTokens + cacheWriteTokens
  return { input, output: outputTokens, cached: cacheReadTokens, cacheWrite: cacheWriteTokens, total: totalTokens ?? input + outputTokens }
}
