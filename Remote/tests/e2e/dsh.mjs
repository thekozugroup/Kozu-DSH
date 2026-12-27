/** A small client for a DSH Host: what DSH's own page does, without the page. */
import { randomUUID } from 'node:crypto'

export class Dsh {
  #streams = new Map()
  #socket

  /** @param {string} address - with the token DSH prints when it starts. */
  static async login(address) {
    const response = await fetch(address, { redirect: 'manual' })
    const cookies = response.headers.getSetCookie()
    if (cookies.length === 0) throw new Error(`DSH refused the login: ${response.status}`)
    return new Dsh(new URL(address).origin, cookies.map(cookie => cookie.split(';')[0]).join('; '))
  }

  constructor(base, cookie) {
    this.base = base
    this.cookie = cookie
  }

  get #headers() {
    return { cookie: this.cookie, origin: this.base }
  }

  fetch(target, { headers, ...options } = {}) {
    return fetch(`${this.base}${target}`, { ...options, headers: { ...this.#headers, ...headers } })
  }

  async #post(path, method, payload) {
    const response = await this.fetch(path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
    })
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`${path}: HTTP ${response.status} ${text.slice(0, 300)}`) }
    if (body.result?.ok) return body.result.value
    const { code, message, details } = body.result?.error ?? { message: text.slice(0, 300) }
    throw Object.assign(new Error(`${path}: ${code}: ${message}`), { code, text: message, details })
  }

  /** One call of DSH's own API. */
  call(endpoint, args = {}) {
    return this.#post(`/api/${endpoint}`, endpoint, { args })
  }

  /** One action of this plugin. */
  remote(action, args = {}) {
    return this.#post(`/dsh-remote/${action}`, action, args)
  }

  async #connected() {
    if (this.#socket === undefined) {
      const socket = new WebSocket(`${this.base.replace(/^http/, 'ws')}/api/remote.mux`, { headers: this.#headers })
      this.#socket = new Promise((resolve, reject) => {
        socket.onopen = () => { resolve(socket) }
        socket.onerror = () => { reject(new Error('DSH refused the socket')) }
      })
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data)
        this.#streams.get(message.streamId)?.(message)
      }
      socket.onclose = () => {
        for (const receive of this.#streams.values()) receive({ type: 'error', error: { code: 'closed', message: 'the socket closed' } })
      }
    }
    return this.#socket
  }

  /** One stream of DSH's own API. `send` on the result writes to it. */
  stream(endpoint, args = {}) {
    const streamId = randomUUID()
    const arrived = []
    let wake = () => {}
    this.#streams.set(streamId, (message) => { arrived.push(message); wake() })
    const opened = this.#connected().then((socket) => {
      socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }))
      return socket
    })
    const items = (async function* (streams) {
      const socket = await opened
      let over = false
      try {
        for (;;) {
          while (arrived.length === 0) await new Promise((resolve) => { wake = resolve })
          const message = arrived.shift()
          if (message.type === 'item') { yield message.value; continue }
          if (message.type !== 'end' && message.type !== 'error') continue
          over = true
          if (message.type === 'end') return
          throw Object.assign(new Error(`${endpoint}: ${message.error.code}: ${message.error.message}`), { code: message.error.code })
        }
      } finally {
        streams.delete(streamId)
        if (!over && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'cancel', streamId }))
      }
    })(this.#streams)
    return Object.assign(items, {
      send: async (value) => { (await opened).send(JSON.stringify({ type: 'item', streamId, value })) },
    })
  }

  /** The first item of a stream that `wanted` accepts. */
  async first(endpoint, args, wanted = () => true) {
    for await (const item of this.stream(endpoint, args)) if (wanted(item)) return item
    throw new Error(`${endpoint} ended before the expected item`)
  }

  async close() {
    (await this.#socket?.catch(() => {}))?.close()
  }
}
