// @ts-check
/** Failures in the shape of `Result` in client/types.ts. The page has the words for each code. */

/** @type {ReadonlySet<string>} */
const CODES = new Set([
  'invalid', 'missing', 'unreadable', 'no_git', 'git', 'stays', 'busy', 'busy_unknown', 'not_backed_up', 'changed', 'no_trash', 'exists', 'refused', 'internal',
  'core_unavailable', 'denied', 'working', 'scheduled', 'other_dsh', 'expired',
])

/**
 * @param {import('../client/types.ts').ErrorCode} code
 * @param {string} message
 */
export function squeakyError(code, message) {
  return Object.assign(new Error(message), { name: 'SqueakyError', code })
}

/** @param {any} error @returns {import('../client/types.ts').Failure} */
export function reason(error) {
  return { code: CODES.has(error?.code) ? error.code : 'internal', message: messageOf(error) }
}

/** @param {any} error */
export function failed(error) {
  // DSH drops an answer whose error has no `details`.
  return { ok: false, error: { ...reason(error), details: {} } }
}

/** @param {unknown} error */
export const messageOf = error => error instanceof Error ? error.message : String(error)
