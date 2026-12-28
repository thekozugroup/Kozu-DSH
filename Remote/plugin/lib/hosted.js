// @ts-check
/**
 * AI providers that work only inside this Host, because the user signed in to
 * them here or because another plugin serves them. There is no address and no
 * key that a device could be given, so a device sends the whole model call. It
 * is made here, like a call of a session on this computer.
 *
 * The program that keeps the connections knows how to pass a request on to an
 * AI provider. To it, this is one more of them, on this computer and with a key
 * of its own. The other half is `src/child/hosted.mjs`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

const ORIGINAL = Symbol.for('cordis.original')
/** A long conversation with many images. */
const LONGEST = 128 * 1024 * 1024
/** A model may think for minutes, and nobody in between must take that for a lost connection. */
const BEAT_MS = 10_000

/**
 * What a device says about the images of a conversation, by their id: where
 * each one is over there, and what the model gets to see of it.
 * @typedef {Record<string, { path?: string, version?: any }>} Images
 */

export class Hosted {
  #key = randomBytes(32).toString('hex')
  /** @type {Promise<import('node:http').Server> | undefined} */
  #server
  /** The images of the conversation that a model call from a device is about. @type {AsyncLocalStorage<Images>} */
  #images = new AsyncLocalStorage()
  /** Puts back what {@link #lend} replaced. @type {Map<any, () => void>} */
  #lent = new Map()

  /**
   * @param {object} options
   * @param {any} options.ctx - the DSH service `llm`, and `attachments` if there is one.
   * @param {(message: string) => void} options.log
   */
  constructor({ ctx, log }) {
    this.ctx = ctx
    this.log = log
  }

  /**
   * Where the calls for one provider go.
   * @param {string} provider
   * @returns {Promise<import('./hub.js').Upstream>}
   */
  async upstream(provider) {
    this.#server ??= this.#listen()
    const address = /** @type {import('node:net').AddressInfo} */ ((await this.#server).address())
    return { baseUrl: `http://127.0.0.1:${address.port}/${Buffer.from(provider).toString('hex')}`, key: this.#key, headers: [] }
  }

  stop() {
    void this.#server?.then((server) => {
      server.close()
      server.closeAllConnections()
    }, () => {})
    this.#server = undefined
    for (const restore of this.#lent.values()) restore()
    this.#lent.clear()
  }

  async #listen() {
    const server = createServer((request, response) => {
      this.#answer(request, response).catch((error) => {
        this.log(`a model call from a device failed: ${error instanceof Error ? error.message : String(error)}`)
        if (response.headersSent) response.destroy()
        else refuse(response, 500, 'The main computer could not make this model call')
      })
    })
    // A large conversation over a slow connection takes its time.
    server.requestTimeout = 0
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
    } catch (error) {
      this.#server = undefined
      throw error
    }
    return server
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   */
  async #answer(request, response) {
    // A connection that is used again may be closed just when the next request is on its way.
    response.setHeader('connection', 'close')
    if (!this.#isAllowed(request.headers.authorization)) return refuse(response, 401, 'This address belongs to dsh-remote')
    const [, id = '', what = ''] = (request.url ?? '').split('/')
    const provider = Buffer.from(id, 'hex').toString()
    const left = new AbortController()
    response.once('close', () => { if (!response.writableFinished) left.abort() })
    const body = await read(request)
    if (body === undefined) return refuse(response, 400, 'The main computer does not understand this model call, or it is too long')
    if (what === 'sizes') return this.#sizes(provider, body, response)
    if (what === 'stream') return this.#stream(provider, body, response, left.signal)
    return refuse(response, 404, 'The main computer does not know this request')
  }

  /** @param {string | undefined} given */
  #isAllowed(given) {
    const wanted = Buffer.from(`Bearer ${this.#key}`)
    const said = Buffer.from(given ?? '')
    return said.length === wanted.length && timingSafeEqual(said, wanted)
  }

  /**
   * How large a model wants to see some images.
   * @param {string} provider
   * @param {{ model: string, images: any[] }} body
   * @param {import('node:http').ServerResponse} response
   */
  #sizes(provider, { model, images }, response) {
    const sizes = images.map(image => this.ctx.llm.imageRequestTarget(provider, model, image))
    response.setHeader('content-type', 'application/json').end(JSON.stringify(sizes))
  }

  /**
   * @param {string} provider
   * @param {{ request: any, images?: Images }} body
   * @param {import('node:http').ServerResponse} response
   * @param {AbortSignal} signal
   */
  async #stream(provider, { request, images }, response, signal) {
    this.#lend()
    response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
    // The device hears at once that its call arrived.
    response.write('\n')
    const beat = setInterval(() => { response.write('\n') }, BEAT_MS)
    try {
      // Never without: the images of this computer are none of the device's business.
      await this.#images.run(images ?? {}, async () => {
        for await (const chunk of this.ctx.llm.stream({ ...request, provider, signal })) {
          if (!response.write(`${JSON.stringify(chunk)}\n`)) await once(response, 'drain', { signal })
        }
      })
      response.end()
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      clearInterval(beat)
    }
  }

  /**
   * The provider asks this Host for the images of a conversation. Those of a
   * device are not here, so within a call from a device the device's are used.
   */
  #lend() {
    const service = this.ctx.get('attachments')
    const store = service?.[ORIGINAL] ?? service
    if (store === undefined || this.#lent.has(store)) return
    const { readImageRequest, imageHostPath } = store
    const images = this.#images
    const replaced = {
      /** @this {any} */
      readImageRequest(/** @type {any} */ ref, /** @type {any[]} */ ...rest) {
        const borrowed = images.getStore()
        if (borrowed === undefined) return Reflect.apply(readImageRequest, this, [ref, ...rest])
        const version = borrowed[ref.attachmentId]?.version
        if (version === undefined) return Promise.reject(new Error(`The device did not send the image ${ref.attachmentId}`))
        return Promise.resolve({ ...version, data: Buffer.from(version.data, 'base64') })
      },
      /** @this {any} */
      imageHostPath(/** @type {any} */ ref) {
        const borrowed = images.getStore()
        return borrowed === undefined ? Reflect.apply(imageHostPath, this, [ref]) : borrowed[ref.attachmentId]?.path
      },
    }
    Object.assign(store, replaced)
    this.#lent.set(store, () => {
      for (const [name, method] of Object.entries(replaced)) if (store[name] === method) delete store[name]
    })
  }
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<any>} nothing if it is too long or not what a device sends.
 */
async function read(request) {
  const parts = []
  let length = 0
  for await (const part of request) {
    length += part.length
    if (length > LONGEST) return undefined
    parts.push(part)
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString())
    return typeof body === 'object' && body !== null ? body : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {string} message
 */
function refuse(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } }))
}
