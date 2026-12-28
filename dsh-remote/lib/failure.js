// @ts-check
/** Failures in the shape DSH puts on its wire. */

/**
 * An error DSH reports to the UI with its own code. DSH recognizes these by
 * their fields, so no DSH class has to be imported here.
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
export function remoteError(code, message, details = {}) {
  return Object.assign(new Error(message), { name: 'RemoteError', isDSHRemoteError: true, code, details })
}

/** The same failure as the result of a unary call. */
export function failed(/** @type {any} */ error) {
  if (error?.isDSHRemoteError === true) {
    return { ok: false, error: { code: error.code, message: error.message, details: error.details ?? {} } }
  }
  return { ok: false, error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error), details: {} } }
}

/**
 * Why a device cannot do anything now.
 * @param {Pick<import('./device.js').Device, 'id' | 'info' | 'linked'>} device
 */
export function away({ id, info: { name, host }, linked }) {
  if (linked && host.state === 'failed') {
    return remoteError('dshRemote/host-failed', `DeepSeek Harness does not run on ${name}${host.reason === undefined ? '' : `: ${host.reason}`}`, { deviceId: id })
  }
  if (linked && host.state === 'starting') return remoteError('dshRemote/host-starting', `DeepSeek Harness is starting on ${name}. Try again in a moment`, { deviceId: id })
  return remoteError('dshRemote/offline', `${name} is offline`, { deviceId: id })
}

/** The connection to a device ended while something was using it. */
export class LinkLost extends Error {
  constructor(message = 'the connection to the device was lost') {
    super(message)
    this.name = 'LinkLost'
  }
}
