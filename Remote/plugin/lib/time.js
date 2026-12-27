// @ts-check
/**
 * Wait, but not longer than until `signal` aborts.
 * @param {number} ms
 * @param {AbortSignal} signal
 */
export function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(undefined); return }
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(undefined) }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
