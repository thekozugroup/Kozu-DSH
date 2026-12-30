// @ts-check
/**
 * What the app on a phone may do with this DSH.
 *
 * The connection service lets only paired phones in and signs their requests
 * with a cookie that nobody else knows. To DSH, a phone is one more window of
 * its owner. Here, it can use only what is listed below: no settings, no keys,
 * no terminals and no files that it did not send itself.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { remoteError } from './failure.js'

/** The hub writes this cookie, see phone.rs. */
const SIGN_IN = 'dsh-remote-phone'
const UPLOAD = 'session/uploadFileBinary'
const CALLS = new Set([
  '$events/result', 'models/catalog', 'session/attachment', 'session/cancel', 'session/create', 'session/events', 'session/list',
  'session/prompt', 'session/rename', 'session/resumeQueue', 'session/selectModel', 'session/updateQueue', 'sessionStatus/mark',
  'workspace/archiveSession', 'workspace/pinSession', 'workspace/unarchiveSession', 'workspace/unpinSession', UPLOAD,
])
const STREAMS = new Set(['$events', 'session/control', 'session/follow', 'session/searchStream', 'sessionStatus/follow', 'workspace/follow'])

export class Phones {
  /** Known only to this run of the Host and the hub it started. */
  #secret = randomBytes(32).toString('hex')
  /** Every request of a phone speaks for the same peer. @type {Map<string, any>} */
  #peers = new Map()
  #ctx
  /** As the hub last described them. @type {{ phones: { id: string, name: string, pairedAt: number, online: boolean }[], problem?: string }} */
  #known = { phones: [] }

  /** @param {any} ctx */
  constructor(ctx) {
    this.#ctx = ctx
    ctx['connection:authentication'].register({ authenticate: (/** @type {any} */ request) => this.#admit(request) })
    ctx.on('connection/request', async (/** @type {any} */ request, /** @type {any} */ response, /** @type {() => Promise<void>} */ next) => {
      if (!this.#includes(ctx.connection.admit(request).peer)) return next()
      const { pathname } = new URL(request.url ?? '/', 'http://dsh.internal')
      if (CALLS.has(pathname.replace(/^\/api\//, ''))) return next()
      response.writeHead(403, { 'content-type': 'text/plain' })
      response.end('This cannot be used from a phone')
    })
  }

  get state() {
    return this.#known
  }

  /** Where the hub sends what phones ask, once DSH listens. */
  get host() {
    const { host, protocol } = new URL(this.#ctx.webServer.getOrigin())
    if (protocol !== 'http:') throw new Error('phones cannot use a DSH that serves HTTPS itself')
    return { address: host, secret: this.#secret }
  }

  /** @param {{ phones: { id: string, name: string, pairedAt: number, online: boolean }[], problem?: string }} known */
  update(known) {
    this.#known = { phones: known.phones, problem: known.problem ?? undefined }
    const paired = new Set(known.phones.map(phone => phone.id))
    for (const [id, peer] of this.#peers) {
      if (paired.has(id)) continue
      this.#peers.delete(id)
      void peer.dispose()
    }
  }

  /**
   * Refuse a stream that phones cannot use.
   * @param {any} peer
   * @param {string} endpoint
   */
  check(peer, endpoint) {
    if (this.#includes(peer) && !STREAMS.has(endpoint)) throw remoteError('dshRemote/forbidden', 'This cannot be used from a phone')
  }

  #includes(/** @type {any} */ peer) {
    return peer !== undefined && [...this.#peers.values()].includes(peer)
  }

  #admit(/** @type {any} */ { headers }) {
    const cookie = headers instanceof Headers ? headers.get('cookie') : headers.cookie
    const [, secret, id] = new RegExp(`^${SIGN_IN}=([0-9a-f]{64})\\.([\\w-]+)$`).exec(cookie ?? '') ?? []
    if (secret === undefined || id === undefined || !timingSafeEqual(Buffer.from(secret), Buffer.from(this.#secret))) return undefined
    let peer = this.#peers.get(id)
    if (peer === undefined) {
      peer = this.#ctx.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
      this.#peers.set(id, peer)
    }
    return peer
  }
}
