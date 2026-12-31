// @ts-check
/**
 * The Rust half of this plugin, seen from the DSH Host: one JSON object per
 * line in each direction, see src/core.rs. The program ends when its input
 * closes, so it cannot outlive this process.
 *
 * An error nobody catches would end the whole DSH Host, so nothing in here may
 * throw from a callback.
 */
import { spawn } from 'node:child_process'
import { accessSync, chmodSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { squeakyError } from './failure.js'

const RESTART_MS = [1000, 2000, 5000, 10_000]
/** A core that ran this long did not fail at the start. */
const SETTLED_MS = 30_000
/** The core gives a removal 2.5 s to come to an end. */
const STOP_MS = 3500
/** Looking through a large folder and asking its server can take minutes. */
const ANSWER_MS = 600_000
/** What Git and the core need from the environment. DSH's own can hold other credentials. */
const ENVIRONMENT = [
  'HOME', 'PATH', 'TZ', 'LANG', 'TMPDIR', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_EXEC_PATH', 'GIT_PROXY_SSL_CAINFO', 'GIT_SSH_VARIANT', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'GIT_SSL_NO_VERIFY',
]

/**
 * @typedef {object} Options
 * @property {string} command
 * @property {Record<string, string>} places - the folders it works in, as variables of its environment.
 * @property {(message: string) => void} log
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
  /** Why there is no core right now. @type {string | null} */
  problem = 'it has not started'

  /** @param {Options} options */
  constructor(options) {
    this.options = options
  }

  start() {
    const { command, places, log } = this.options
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
      this.problem = reason
      for (const { reject } of [...this.#requests.values()]) reject(this.#unavailable())
      if (this.#stopped) return
      if (Date.now() - started > SETTLED_MS) this.#failures = 0
      const wait = RESTART_MS[Math.min(this.#failures++, RESTART_MS.length - 1)] ?? 0
      log(`the squeaky helper stopped: ${reason}. Next start in ${wait / 1000} s`)
      this.#restart = setTimeout(() => { this.start() }, wait)
      this.#restart.unref()
    }
    executable(command, log)
    // Most failures to start arrive as 'error', but some are thrown.
    try {
      const running = spawn(command, [], { cwd: homedir(), env: { ...env, ...places }, stdio: ['pipe', 'pipe', 'pipe'] })
      this.#child = child = running
      this.problem = null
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
      /** @type {string[]} */
      let rest = []
      running.stdout.setEncoding('utf8').on('data', (/** @type {string} */ text) => {
        const lines = text.split('\n')
        const last = lines.pop() ?? ''
        // A long answer comes in many pieces, which are put together only once.
        for (const line of lines) {
          this.#received([...rest, line].join(''))
          rest = []
        }
        rest.push(last)
      })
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
   * @param {unknown} [params]
   * @returns {Promise<any>}
   */
  request(method, params = {}) {
    const input = this.#child?.stdin
    if (input?.writable !== true) return Promise.reject(this.#unavailable())
    const id = ++this.#lastRequest
    const { promise, resolve, reject } = Promise.withResolvers()
    this.#requests.set(id, { resolve, reject })
    const late = setTimeout(() => {
      reject(squeakyError('core_unavailable', 'The squeaky helper did not answer in time'))
    }, ANSWER_MS)
    late.unref()
    input.write(`${JSON.stringify({ id, method, params })}\n`)
    return promise.finally(() => {
      clearTimeout(late)
      this.#requests.delete(id)
    })
  }

  /** @param {string} line */
  #received(line) {
    try {
      const answer = JSON.parse(line)
      const request = this.#requests.get(answer.id)
      if (answer.ok === true) request?.resolve(answer.value)
      else request?.reject(squeakyError(answer.error.code, answer.error.message))
    } catch {
      // Without the line itself, which can hold names of files.
      this.options.log('the squeaky helper sent something that is not an answer')
    }
  }

  #unavailable() {
    return squeakyError('core_unavailable', `The squeaky helper is not running: ${this.problem ?? 'it has ended'}`)
  }
}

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
