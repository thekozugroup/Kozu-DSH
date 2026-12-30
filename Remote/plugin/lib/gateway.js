// @ts-check
/**
 * Puts a federation in front of this Host's API gateway.
 *
 * DSH has no public hook for this, so two internal gateway methods are
 * replaced on the running instance. Their shape is checked first: if a DSH
 * update changed them, nothing is replaced and the caller reports it.
 */
const ORIGINAL = Symbol.for('cordis.original')
/** Internal method, and how many parameters it declares. */
const EXPECTED = Object.freeze({ dispatchRpc: 4, openWireStream: 7 })

/**
 * @param {any} service - the `typertGateway` service.
 * @returns {string | undefined} why this gateway cannot be used.
 */
export function incompatibility(service) {
  const gateway = service?.[ORIGINAL] ?? service
  if (gateway === undefined || gateway === null) return 'the API gateway is not running'
  for (const [name, parameters] of Object.entries(EXPECTED)) {
    const method = gateway[name]
    if (typeof method !== 'function') return `the API gateway has no ${name}`
    if (method.length !== parameters) return `the API gateway's ${name} changed`
  }
  return undefined
}

/**
 * @param {any} service - a gateway without an {@link incompatibility}.
 * @param {import('./federation.js').Federation} federation
 * @param {unknown} self - the peer this Host's own window uses.
 * @param {(peer: any, endpoint: string) => void} check - throws for a stream that this peer may not open.
 * @returns {() => void} restores the gateway.
 */
export function federate(service, federation, self, check) {
  const gateway = service[ORIGINAL] ?? service
  const { dispatchRpc, openWireStream } = gateway
  federation.openLocal = (endpoint, payload, signal) =>
    Reflect.apply(openWireStream, gateway, [endpoint, payload, nothing(), self, signal, new AbortController(), undefined])

  /** Another person allowed into this Host sees only this Host. */
  const covered = (/** @type {any} */ peer) => peer?.principal?.kind === 'owner'

  const replaced = {
    dispatchRpc(/** @type {string} */ endpoint, /** @type {any} */ payload, /** @type {AbortSignal} */ signal, /** @type {any} */ peer) {
      const local = () => Reflect.apply(dispatchRpc, gateway, [endpoint, payload, signal, peer])
      return covered(peer) ? federation.call(local, endpoint, payload, signal) : local()
    },
    openWireStream(
      /** @type {string} */ endpoint, /** @type {any} */ payload, /** @type {AsyncIterable<unknown>} */ uplink,
      /** @type {any} */ peer, /** @type {AbortSignal} */ signal, /** @type {AbortController} */ control, /** @type {any} */ uplinkWindow,
    ) {
      check(peer, endpoint)
      const local = (/** @type {AbortSignal} */ lifetime) =>
        Reflect.apply(openWireStream, gateway, [endpoint, payload, uplink, peer, lifetime, control, uplinkWindow])
      return covered(peer) ? federation.open(local, endpoint, payload, uplink, signal) : local(signal)
    },
  }
  Object.assign(gateway, replaced)
  return () => {
    for (const [name, method] of Object.entries(replaced)) if (gateway[name] === method) delete gateway[name]
  }
}

async function* nothing() {}
