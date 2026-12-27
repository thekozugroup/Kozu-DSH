// @ts-check
/**
 * The Rust half of this plugin, seen from the DSH Host: one JSON object per
 * line in each direction, see client/types.ts. The program ends when its input
 * closes, so it cannot outlive this process.
 *
 * An error nobody catches would end the whole DSH Host, so nothing in here may
 * throw from a callback.
 */
import { spawn } from 'node:child_process'
import { accessSync, chmodSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { quotaError } from './failure.js'

const RESTART_MS = [1000, 2000, 5000, 10_000]
/** A core that ran this long did not fail at the start. */
const SETTLED_MS = 30_000
const STOP_MS = 3000
const ANSWER_MS = 30_000
/** What the core needs from the environment. DSH's own can hold other credentials. */
const ENVIRONMENT = ['HOME', 'PATH', 'TZ', 'LANG']

/**
 * @typedef {object} Options
 * @property {string} command
 * @property {string} folder - where the core keeps its data.
 * @property {(message: string) => void} log
 * @property {() => void} [started] - called each time the program was started; it can already be asked.
 * @property {number} [answerMs]
 */

export class Core {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  #child
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  #requests = new Map()
  #lastRequest = 0
  #failures = 0
  /** @type {NodeJS.Timeout | undefined} */
  #restart
  #stopped = false
  /** Why there is no core right now. */
  #problem = 'it has not started'

  /** @param {Options} options */
  constructor(options) {
    this.options = options
  }

  start() {
    const { command, folder, log } = this.options
    const env = Object.fromEntries(ENVIRONMENT.flatMap((name) => {
      const value = process.env[name]
      return value === undefined ? [] : [[name, value]]
    }))
    const started = Date.now()
    let said = ''
    /** @type {import('node:child_process').ChildProcess | undefined} */
    let child
    /** @type {(reason: string) => void} */
    const ended = (reason) => {
      if (this.#child !== child) return
      this.#child = undefined
      this.#problem = reason
      for (const { reject } of [...this.#requests.values()]) reject(this.#unavailable())
      if (this.#stopped) return
      if (Date.now() - started > SETTLED_MS) this.#failures = 0
      const wait = RESTART_MS[Math.min(this.#failures++, RESTART_MS.length - 1)] ?? 0
      log(`the quota helper stopped: ${reason}. Next start in ${wait / 1000} s`)
      this.#restart = setTimeout(() => { this.start() }, wait)
      this.#restart.unref()
    }
    executable(command, log)
    // Most failures to start arrive as 'error', but some are thrown.
    try {
      const running = spawn(command, [], { cwd: homedir(), env: { ...env, QUOTA_DATA_DIR: folder }, stdio: ['pipe', 'pipe', 'pipe'] })
      this.#child = child = running
      running.on('error', (error) => { ended(error.message) })
      running.on('close', (code, signal) => {
        ended(said.trim().split('\n').at(-1) || `it ended with ${signal ?? `code ${code}`}`)
      })
      // Its end is reported by 'close'; writing to it until then may fail.
      running.stdin.on('error', () => {})
      running.stdout.on('error', () => {})
      running.stderr.on('error', () => {})
      running.stderr.setEncoding('utf8').on('data', (text) => { said = (said + text).slice(-2000) })
      // Not node:readline, which also splits at U+2028, a legal character inside JSON.
      let rest = ''
      running.stdout.setEncoding('utf8').on('data', (text) => {
        const lines = (rest + text).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) this.#received(line)
      })
      this.options.started?.()
    } catch (error) {
      ended(error instanceof Error ? error.message : String(error))
    }
  }

  /** End the program. */
  async stop() {
    this.#stopped = true
    clearTimeout(this.#restart)
    const child = this.#child
    if (child === undefined) return
    await new Promise((resolve) => {
      const late = setTimeout(() => { child.kill('SIGKILL') }, STOP_MS)
      child.once('close', () => { clearTimeout(late); resolve(undefined) })
      child.stdin?.end()
    })
  }

  /**
   * @param {string} method
   * @param {unknown} params
   * @param {AbortSignal} [signal] - stops the waiting. What the core has begun, it finishes.
   * @param {number} [answerMs] - how long to wait.
   * @returns {Promise<any>} rejects with `sent: false` when the core cannot have seen the request.
   */
  request(method, params, signal, answerMs = this.options.answerMs ?? ANSWER_MS) {
    const input = this.#child?.stdin
    if (input?.writable !== true) return Promise.reject(Object.assign(this.#unavailable(), { sent: false }))
    if (signal?.aborted === true) return Promise.reject(Object.assign(cancelled(), { sent: false }))
    const id = ++this.#lastRequest
    const { promise, resolve, reject } = Promise.withResolvers()
    this.#requests.set(id, { resolve, reject })
    const abort = () => { reject(cancelled()) }
    signal?.addEventListener('abort', abort, { once: true })
    const late = setTimeout(() => {
      reject(quotaError('core_unavailable', 'The quota helper did not answer in time'))
    }, answerMs)
    input.write(`${JSON.stringify({ id, method, params })}\n`)
    return promise.finally(() => {
      clearTimeout(late)
      signal?.removeEventListener('abort', abort)
      this.#requests.delete(id)
    })
  }

  /** @param {string} line */
  #received(line) {
    try {
      const answer = JSON.parse(line)
      const request = this.#requests.get(answer.id)
      if (answer.ok === true) request?.resolve(answer.value)
      else request?.reject(quotaError(answer.error.code, answer.error.message))
    } catch {
      // Without the line itself, which can hold account names.
      this.options.log('the quota helper sent something that is not an answer')
    }
  }

  #unavailable() {
    return quotaError('core_unavailable', `The quota helper is not running: ${this.#problem}`)
  }
}

const cancelled = () => quotaError('core_unavailable', 'The request was cancelled')

/**
 * Some ways to install a package drop the permission to run its programs.
 * @param {string} path
 * @param {(message: string) => void} log
 */
function executable(path, log) {
  try {
    accessSync(path, constants.X_OK)
  } catch {
    try {
      chmodSync(path, 0o755)
    } catch (error) {
      log(`cannot make ${path} executable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
