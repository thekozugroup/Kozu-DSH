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

/** Each time it waits twice as long before it starts again. */
const RESTART_MS = { first: 1000, longest: 600_000 }
/** Somebody who comes to look does not wait for that, but it is not tried all the time either. */
const WAKE_MS = 5000
/** A core that ran this long did not fail at the start. */
const SETTLED_MS = 30_000
/** The core gives a removal 2.5 s to come to an end. */
const STOP_MS = 3500
/** Looking through a large folder and asking its server can take minutes. */
const ANSWER_MS = 600_000
/** Giving up on these would not stop them, so they get the time they take. */
const PATIENT = new Set(['remove', 'outcome', 'restore', 'clear', 'discard', 'strays', 'scratch.close', 'leftovers'])
/** What Git and the core need from the environment. DSH's own can hold other credentials. */
const ENVIRONMENT = [
  'HOME', 'PATH', 'TZ', 'LANG', 'TMPDIR', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_PROXY_SSL_CAINFO', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'GIT_SSL_NO_VERIFY',
]

/**
 * @typedef {object} Options
 * @property {string} command
 * @property {Record<string, string>} places - the folders it works in, as variables of its environment.
 * @property {(message: string) => void} log
 * @property {() => void} [back] - called when it works again after it stopped.
 */

export class Core {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  #child
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  #requests = new Map()
  #lastRequest = 0
  #failures = 0
  #startedAt = 0
  /** What was last written to DSH's log. @type {string | undefined} */
  #logged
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
    this.#startedAt = Date.now()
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
      if (Date.now() - this.#startedAt > SETTLED_MS) {
        this.#failures = 0
        this.#logged = undefined
      }
      const wait = Math.min(RESTART_MS.first * 2 ** this.#failures++, RESTART_MS.longest)
      // One that cannot start would fill the log.
      if (this.#logged !== reason) log(`the squeaky helper stopped: ${reason}. It starts again by itself`)
      this.#logged = reason
      this.#restart = setTimeout(() => { this.#again() }, wait)
      this.#restart.unref()
    }
    executable(command)
    // Most failures to start arrive as 'error', but some are thrown.
    try {
      // Detached, because Ctrl-C in a terminal ends everything else at once, also a removal that is not finished.
      const running = spawn(command, [], { cwd: homedir(), env: { ...env, ...places }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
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

  #again() {
    this.start()
    this.request('about').then(() => this.options.back?.()).catch(() => {})
  }

  /** Somebody needs it now. */
  wake() {
    if (this.#child !== undefined || this.#stopped || Date.now() - this.#startedAt < WAKE_MS) return
    clearTimeout(this.#restart)
    this.#again()
  }

  /** It was ended, and does not start again. */
  get stopped() {
    return this.#stopped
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
    // A Mac that sleeps takes its time as well.
    const late = PATIENT.has(method) ? undefined : setTimeout(() => {
      reject(squeakyError('core_unavailable', 'The squeaky helper did not answer in time'))
    }, ANSWER_MS)
    late?.unref()
    input.write(`${JSON.stringify({ id, method, params })}\n`)
    return promise.finally(() => {
      clearTimeout(late)
      this.#requests.delete(id)
    })
  }

  /** @param {string} line */
  #received(line) {
    /** @type {any} */
    let answer
    try {
      answer = JSON.parse(line)
    } catch {}
    const request = this.#requests.get(answer?.id)
    if (answer?.ok === true) request?.resolve(answer.value)
    else if (typeof answer?.error?.code === 'string') request?.reject(squeakyError(answer.error.code, String(answer.error.message)))
    else {
      // Without the line itself, which can hold names of files.
      const message = 'the squeaky helper sent something that is not an answer'
      this.options.log(message)
      request?.reject(squeakyError('internal', message))
    }
  }

  #unavailable() {
    return squeakyError('core_unavailable', `The squeaky helper is not running: ${this.problem ?? 'it has ended'}`)
  }
}

/** Some ways to install a package drop the permission to run its programs. @param {string} path */
function executable(path) {
  try {
    accessSync(path, constants.X_OK)
  } catch {
    try {
      chmodSync(path, 0o755)
    } catch {
      // Then it does not start, and that is reported.
    }
  }
}
