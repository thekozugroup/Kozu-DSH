// @ts-check
/**
 * Runs the engine, a WebAssembly module, on a thread of its own: on the main thread a long job would stop every
 * session, and nothing could end it. One job runs after the other. A job that takes too long ends the thread, and the
 * jobs behind it go on in a new one.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

/** What one job may take, in milliseconds. */
const LIMIT = 2_000
/** The first job also starts the thread, at a time when all of DSH starts. */
const FIRST = 30_000

/**
 * @typedef {{ text: string, missing: string, printed: string, before: number }} Short - in words, what is missing from
 *   `text` and how the output looks if `text` looks different; the tokens of what the model would read otherwise
 * @typedef {{ shorten: string, command: string, budget: number, shown: string }} ShortenJob - `shown` is what the model
 *   would read otherwise. With a budget of 0 nothing may be left out.
 * @typedef {{ count: string }} CountJob
 */

export class Engine {
  /** @type {'starting' | 'ready' | 'failed'} */
  state = 'starting'
  /** @type {WebAssembly.Module | undefined} */
  #module
  /** @type {Worker | undefined} */
  #worker
  /** @type {{ job: object, limit: number, resolve: (answer: any) => void }[]} */
  #jobs = []
  /** @type {{ job: object, limit: number, resolve: (answer: any) => void } | undefined} */
  #busy
  /** @type {NodeJS.Timeout | undefined} */
  #timer
  #closed = false

  /** @param {{ log: (text: string) => void, module?: URL, script?: URL, limit?: number }} options */
  constructor({ log, module = new URL('./token.wasm', import.meta.url), script = new URL('./worker.js', import.meta.url), limit = LIMIT }) {
    this.script = fileURLToPath(script)
    this.limit = limit
    this.started = this.#start(module, log)
  }

  /** The shorter text, or `undefined`: there is none, or it took too long. Never rejects. @param {ShortenJob} job @returns {Promise<Short | undefined>} */
  shorten(job) { return this.#ready(job) }

  /** The estimated tokens of a text, or `undefined`. Never rejects. @param {string} text @returns {Promise<number | undefined>} */
  count(text) { return this.#ready({ count: text }) }

  async close() {
    this.#closed = true
    for (const { resolve } of this.#jobs.splice(0)) resolve(undefined)
    const worker = this.#worker
    this.#settle(undefined)
    this.#worker = undefined
    await worker?.terminate()
  }

  /** @param {URL} module @param {(text: string) => void} log */
  async #start(module, log) {
    try {
      this.#module = await WebAssembly.compile(await readFile(module))
      // One small job shows whether a thread can run here at all.
      if (await this.#run({ count: 'one' }, FIRST) === undefined) throw new Error('its thread gave no answer')
      this.state = 'ready'
    } catch (error) {
      this.state = 'failed'
      if (!this.#closed) log(`token: the engine could not start, so tool results stay as they are: ${error}`)
    }
  }

  /** @param {object} job */
  async #ready(job) {
    await this.started
    return this.state === 'ready' ? this.#run(job, this.limit) : undefined
  }

  /** @param {object} job @param {number} limit @returns {Promise<any>} */
  #run(job, limit) {
    if (this.#closed) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      this.#jobs.push({ job, limit, resolve })
      this.#next()
    })
  }

  #next() {
    if (this.#busy !== undefined) return
    this.#busy = this.#jobs.shift()
    if (this.#busy === undefined) return
    this.#timer = setTimeout(() => { this.#restart() }, this.#busy.limit)
    this.#worker ??= this.#thread()
    this.#worker.postMessage(this.#busy.job)
  }

  #thread() {
    // Without DSH's own Node options, which can name files that are meant for the main thread.
    const worker = new Worker(this.script, { workerData: this.#module, execArgv: [] })
    worker.on('message', (answer) => { if (worker === this.#worker) this.#settle(answer) })
    worker.on('error', () => { if (worker === this.#worker) this.#restart() })
    // The app may end while the thread waits for work. A listener for messages that comes later would undo this.
    worker.unref()
    return worker
  }

  #restart() {
    const worker = this.#worker
    this.#worker = undefined
    void worker?.terminate()
    this.#settle(undefined)
  }

  /** @param {any} answer */
  #settle(answer) {
    clearTimeout(this.#timer)
    const busy = this.#busy
    this.#busy = undefined
    busy?.resolve(answer)
    this.#next()
  }
}
