// @ts-check
/** Failures in the shape of `Result` in client/types.ts. */

const CODES = new Set([
  'invalid', 'needs_login', 'owner_running', 'upstream_failed', 'reset_uncertain', 'core_unavailable', 'dsh_rejected', 'internal',
])

/**
 * @param {import('../client/types.ts').ErrorCode} code
 * @param {string} message
 */
export function quotaError(code, message) {
  return Object.assign(new Error(message), { name: 'QuotaError', code, isQuotaError: true })
}

/** @param {any} error */
export function failed(error) {
  const code = CODES.has(error?.code) ? error.code : 'internal'
  // DSH drops an answer whose error has no `details`.
  return { ok: false, error: { code, message: error instanceof Error ? error.message : String(error), details: {} } }
}
