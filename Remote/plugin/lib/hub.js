// @ts-check
/**
 * The Rust half of this plugin, seen from the DSH Host.
 *
 * `dsh-remote hub` keeps the encrypted links to all devices. This starts it,
 * speaks its framing over stdin and stdout, and offers every device as an
 * object. The program ends by itself when this process does.
 *
 * An error nobody catches would end the whole DSH Host, so nothing in here may
 * throw from a callback.
 */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { away, failed, LinkLost, remoteError } from './failure.js'
import { callResult } from './shapes.js'

const byte = (/** @type {string} */ character) => character.charCodeAt(0)
/** Kinds of frames between this process and the hub. */
const OPEN = byte('o'), DATA = byte('d'), SENT = byte('s'), CLOSE = byte('x'), CONTROL = byte('c')
/** First byte of the frames inside a stream or a body. */
const ITEM = byte('i'), END = byte('z'), ERROR = byte('e')
const HEAD = 9
const NOTHING = Buffer.alloc(0)

const RESTART_MS = [1000, 2000, 5000, 10_000]
/** A hub that ran this long did not fail at the start. */
const SETTLED_MS = 30_000
const STOP_MS = 3000
/** What the hub needs from the environment. DSH's own can hold credentials. */
const ENVIRONMENT = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'SSH_AUTH_SOCK', 'DSH_REMOTE_HOME', 'DSH_REMOTE_LOG']
/** The device, or the DSH on it, is not there right now. */
const AWAY = new Set([
  'dshRemote/offline', 'dshRemote/host-starting', 'dshRemote/host-failed', 'dshRemote/host-lost', 'dshRemote/unknown-device',
])

/**
 * @typedef {import('./device.js').DeviceInfo} DeviceInfo
 * @typedef {import('./device.js').CallResult} CallResult
 * @typedef {{ id: string, online: boolean, info: DeviceInfo, addresses: string[], problem?: string, updateProblem?: { message: string } }} Snapshot
 * @typedef {{ baseUrl: string, others?: [string, string][], key?: string, headers: [string, string][] }} Upstream - `others`: request paths that go to another address
 * @typedef {{ invitation: number, name: string, device?: string }} Guest - with its id once it is paired. One that is set up over SSH has more to show, see `Shown` in src/hub/ssh.rs.
 *
 * @typedef {object} Options
 * @property {string} command
 * @property {string[]} [args]
 * @property {(message: string) => void} log
 * @property {(state: { folder: string, name: string, mark: string }) => void} ready - before the devices of a new hub are reported.
 * @property {(device: RemoteDevice) => void} changed - a device is new, or something about it changed.
 * @property {(deviceId: string) => void} forgotten
 * @property {(guest: Guest) => void} invited - a device follows an invitation.
 * @property {(invitation: number) => void} uninvited - an invitation can no longer be followed.
 * @property {(known: { phones: { id: string, name: string, pairedAt: number, online: boolean }[], problem?: string }) => void} phones - the paired phones changed.
 * @property {() => void} trouble - {@link Hub.problem} changed.
 * @property {(provider: string, deviceId: string) => Promise<Upstream>} credentials
 */

/** Cuts a stream of bytes into frames. */
export class Frames {
  /** @type {Buffer[]} */
  #chunks = []
  #size = 0
  #need = HEAD

  /**
   * @param {Buffer} chunk
   * @returns {{ channel: number, kind: number, payload: Buffer }[]}
   */
  push(chunk) {
    this.#chunks.push(chunk)
    this.#size += chunk.length
    const frames = []
    while (this.#size >= this.#need) {
      const bytes = this.#chunks.length === 1 ? chunk : Buffer.concat(this.#chunks)
      const length = 4 + bytes.readUInt32BE(0)
      if (length < HEAD) throw new Error('the hub sent something that is not a frame')
      if (bytes.length < length) {
        this.#chunks = [bytes]
        this.#need = length
        break
      }
      frames.push({ channel: bytes.readUInt32BE(4), kind: bytes.readUInt8(8), payload: bytes.subarray(HEAD, length) })
      chunk = bytes.subarray(length)
      this.#chunks = chunk.length > 0 ? [chunk] : []
      this.#size = chunk.length
      this.#need = HEAD
    }
    return frames
  }
}

/**
 * @param {number} channel
 * @param {number} kind
 * @param {Uint8Array} payload
 */
export function encode(channel, kind, payload) {
  const head = Buffer.allocUnsafe(HEAD)
  head.writeUInt32BE(HEAD - 4 + payload.length, 0)
  head.writeUInt32BE(channel, 4)
  head.writeUInt8(kind, 8)
  return Buffer.concat([head, payload])
}

const json = (/** @type {unknown} */ value) => Buffer.from(JSON.stringify(value))
const tagged = (/** @type {number} */ tag, /** @type {Uint8Array} */ bytes) => Buffer.concat([Buffer.of(tag), bytes])

/** One stream to one device. */
class Channel {
  /** @type {Buffer[]} */
  #frames = []
  /** @type {(() => void) | undefined} */
  #wake
  /** Resolvers of sends the hub has not confirmed yet, oldest first. @type {((alive: boolean) => void)[]} */
  #unsent = []
  #ended = false
  /** @type {Error | undefined} */
  #failure
  /** Whether this side ended the stream. */
  left = false

  /**
   * @param {(kind: number, payload: Uint8Array) => void} write
   * @param {() => void} forget
   */
  constructor(write, forget) {
    this.write = write
    this.forget = forget
  }

  /**
   * The next frame, or undefined when the stream is over.
   * @returns {Promise<Buffer | undefined>}
   */
  async next() {
    for (;;) {
      const frame = this.#frames.shift()
      if (frame !== undefined) {
        if (!this.#ended) this.write(SENT, NOTHING)
        return frame
      }
      if (this.#failure !== undefined) throw this.#failure
      if (this.#ended) return undefined
      await new Promise((resolve) => { this.#wake = () => { resolve(undefined) } })
    }
  }

  /**
   * Resolves when the frame has left, with false when it no longer matters.
   * Waiting for that keeps a large upload from piling up in memory.
   * @param {Uint8Array} bytes
   * @returns {Promise<boolean>}
   */
  send(bytes) {
    if (this.#ended) return Promise.resolve(false)
    this.write(DATA, bytes)
    return new Promise((resolve) => { this.#unsent.push(resolve) })
  }

  /** Give the stream up from this side. */
  close() {
    if (this.#ended) return
    this.left = true
    this.write(CLOSE, NOTHING)
    this.#frames.length = 0
    this.finish()
  }

  /** @param {Buffer} payload */
  received(payload) {
    this.#frames.push(payload)
    this.#wake?.()
  }

  confirmed() {
    this.#unsent.shift()?.(true)
  }

  /**
   * The stream is over. Frames that arrived before can still be read.
   * @param {Error} [failure]
   */
  finish(failure) {
    if (this.#ended) return
    this.#ended = true
    this.#failure = failure
    this.forget()
    for (const resolve of this.#unsent.splice(0)) resolve(false)
    this.#wake?.()
  }
}

/** One paired device. The object stays the same for as long as it is paired. */
export class RemoteDevice {
  #hub

  /**
   * @param {Hub} hub
   * @param {Snapshot} snapshot
   */
  constructor(hub, snapshot) {
    this.#hub = hub
    this.id = snapshot.id
    /** @type {Snapshot} */
    this.snapshot = snapshot
  }

  get info() {
    return this.snapshot.info
  }

  /** Whether the program on it can be reached right now. */
  get linked() {
    return this.snapshot.online
  }

  /** Whether its DSH can be reached right now. */
  get online() {
    return this.linked && this.info.host.state === 'ready'
  }

  /**
   * One DSH call. Never rejects.
   * @param {string} endpoint
   * @param {unknown} payload
   * @param {AbortSignal} [signal]
   * @returns {Promise<CallResult>}
   */
  async call(endpoint, payload, signal) {
    try {
      const channel = this.#open({ op: 'call', endpoint }, signal)
      try {
        void channel.send(json(payload))
        const { result: raw, attachments } = await answer(channel)
        const result = callResult(raw)
        if (attachments.length === 0 || !result.ok) return result
        const parts = []
        for (const path of attachments) parts.push({ path, bytes: await expected(channel) })
        return { ...result, attachments: parts }
      } finally {
        channel.close()
      }
    } catch (error) {
      return /** @type {CallResult} */ (failed(error instanceof LinkLost ? away(this) : error))
    }
  }

  /**
   * One DSH stream.
   * @param {string} endpoint
   * @param {unknown} payload
   * @param {{ signal: AbortSignal, uplink?: AsyncIterable<unknown> }} options
   * @returns {Promise<AsyncIterable<any>>} reading throws LinkLost when the device goes away.
   */
  async open(endpoint, payload, { signal, uplink }) {
    const channel = this.#open({ op: 'open', endpoint }, signal)
    try {
      void channel.send(json(payload))
      await answer(channel)
    } catch (error) {
      channel.close()
      throw lost(error)
    }
    if (uplink !== undefined) void sendAll(channel, uplink, json)
    return items(channel)
  }

  /**
   * One plain HTTP request to the device's DSH.
   * @param {{ method: string, target: string, headers: [string, string][], body?: AsyncIterable<Uint8Array>, signal?: AbortSignal }} request
   * @returns {Promise<{ status: number, headers: [string, string][], body: AsyncIterable<Buffer> }>}
   */
  async fetch({ method, target, headers, body, signal }) {
    const channel = this.#open({ op: 'fetch', method, target, headers }, signal)
    try {
      if (method === 'POST') void sendAll(channel, body ?? none(), bytes => bytes)
      return { ...await answer(channel), body: chunks(channel) }
    } catch (error) {
      channel.close()
      throw error instanceof LinkLost ? away(this) : error
    }
  }

  /**
   * One request to the program on the device rather than to its DSH.
   * @param {{ op: string, [key: string]: unknown }} request
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>}
   */
  async ask(request, signal) {
    const channel = this.#open(request, signal)
    try {
      return await answer(channel)
    } catch (error) {
      throw error instanceof LinkLost ? away(this) : error
    } finally {
      channel.close()
    }
  }

  /**
   * @param {{ op: string, [key: string]: unknown }} request
   * @param {AbortSignal | undefined} signal
   */
  #open(request, signal) {
    return this.#hub.open(this.id, request, signal)
  }
}

export class Hub {
  /** @type {Map<string, RemoteDevice>} */
  devices = new Map()
  /** Why no device can be reached, if that is so. @type {string | undefined} */
  problem

  /** @type {import('node:child_process').ChildProcess | undefined} */
  #child
  /** @type {Map<number, Channel>} */
  #channels = new Map()
  #lastChannel = 0
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  #requests = new Map()
  #lastRequest = 0
  #failures = 0
  /** @type {NodeJS.Timeout | undefined} */
  #restart
  #stopped = false

  /** @param {Options} options */
  constructor(options) {
    this.options = options
  }

  /**
   * Report something. Whatever goes wrong there must not end this Host, nor
   * keep the hub from going on.
   * @param {() => void} report
   */
  #tell(report) {
    try {
      report()
    } catch (error) {
      this.options.log(`cannot take note of a change: ${error instanceof Error ? error.stack : String(error)}`)
    }
  }

  start() {
    const { command, args = ['hub'], log } = this.options
    const environment = Object.fromEntries(ENVIRONMENT.flatMap((name) => {
      const value = process.env[name]
      return value === undefined ? [] : [[name, value]]
    }))
    const started = Date.now()
    /** @type {import('node:child_process').ChildProcess | undefined} */
    let child
    let said = ''
    const frames = new Frames()
    /** @type {(reason: string) => void} */
    const ended = (reason) => {
      if (this.#child !== child) return
      this.#child = undefined
      child?.kill()
      this.#lose()
      if (this.#stopped) return
      if (Date.now() - started > SETTLED_MS) this.#failures = 0
      const wait = RESTART_MS[Math.min(this.#failures++, RESTART_MS.length - 1)] ?? 0
      log(`the connection service stopped: ${reason}. Next start in ${wait / 1000} s`)
      this.#setProblem(reason)
      this.#restart = setTimeout(() => { this.start() }, wait)
      this.#restart.unref()
    }
    try {
      child = spawn(command, args, { cwd: homedir(), env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      ended(error instanceof Error ? error.message : String(error))
      return
    }
    this.#child = child
    child.on('error', (error) => { ended(error.message) })
    child.on('close', (code, signal) => {
      ended(said.trim().split('\n').at(-1) || `it ended with ${signal ?? `code ${code}`}`)
    })
    // A program that could not start may have no pipes. The end of one that
    // did is reported by 'close'; writing to it until then may fail.
    child.stdin?.on('error', () => {})
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.stderr?.setEncoding('utf8').on('data', (text) => { said = (said + text).slice(-2000) })
    child.stdout?.on('data', (chunk) => {
      let received
      try {
        received = frames.push(chunk)
      } catch (error) {
        ended(String(error))
        return
      }
      for (const frame of received) {
        try {
          this.#received(frame)
        } catch (error) {
          log(`cannot handle a message of the connection service: ${error instanceof Error ? error.stack : String(error)}`)
        }
      }
    })
  }

  /** End the program and every link it holds. */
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
   * Add the device that showed this code.
   * @param {string} code
   * @returns {Promise<string>} its id.
   */
  async pair(code) {
    const snapshot = await this.request({ op: 'pair', code })
    // Its own report may still be on the way, or be newer already.
    if (!this.devices.has(snapshot.id)) this.#update(snapshot)
    return snapshot.id
  }

  /**
   * Ask the hub itself for something.
   * @param {{ op: string, [key: string]: unknown }} command
   * @returns {Promise<any>}
   */
  request(command) {
    if (this.#child === undefined) return Promise.reject(this.#unavailable())
    const id = ++this.#lastRequest
    return new Promise((resolve, reject) => {
      this.#requests.set(id, { resolve, reject })
      this.tell({ ...command, id })
    })
  }

  /**
   * Tell the hub something it does not answer.
   * @param {{ op: string, [key: string]: unknown }} command
   */
  tell(command) {
    this.#write(0, CONTROL, json(command))
  }

  /**
   * @param {string} device
   * @param {{ op: string, [key: string]: unknown }} request
   * @param {AbortSignal} [signal] - closes the stream.
   */
  open(device, request, signal) {
    signal?.throwIfAborted()
    if (this.#child === undefined) throw new LinkLost()
    const id = ++this.#lastChannel
    const close = () => { channel.close() }
    const channel = new Channel((kind, payload) => { this.#write(id, kind, payload) }, () => {
      this.#channels.delete(id)
      signal?.removeEventListener('abort', close)
    })
    this.#channels.set(id, channel)
    signal?.addEventListener('abort', close, { once: true })
    this.#write(id, OPEN, json({ device, request }))
    return channel
  }

  /**
   * @param {number} channel
   * @param {number} kind
   * @param {Uint8Array} payload
   */
  #write(channel, kind, payload) {
    const input = this.#child?.stdin
    if (input?.writable === true) input.write(encode(channel, kind, payload))
  }

  /** @param {{ channel: number, kind: number, payload: Buffer }} frame */
  #received({ channel: id, kind, payload }) {
    if (kind === CONTROL) {
      this.#heard(JSON.parse(payload.toString()))
      return
    }
    // One this side has closed can still have frames on the way.
    const channel = this.#channels.get(id)
    if (channel === undefined) return
    if (kind === DATA) channel.received(payload)
    else if (kind === SENT) channel.confirmed()
    else if (kind === CLOSE) channel.finish(payload.length === 0 ? undefined : failure(JSON.parse(payload.toString())))
  }

  /** @param {any} message */
  #heard(message) {
    if (message.event === 'ready') {
      this.#setProblem(undefined)
      this.#tell(() => { this.options.ready({ folder: message.state, name: message.name, mark: message.mark }) })
      const known = new Set(message.devices.map((/** @type {Snapshot} */ snapshot) => snapshot.id))
      for (const id of [...this.devices.keys()]) if (!known.has(id)) this.#forget(id)
      for (const snapshot of message.devices) this.#update(snapshot)
    } else if (message.event === 'device') {
      this.#update(message.device)
    } else if (message.event === 'forgotten') {
      this.#forget(message.device)
    } else if (message.event === 'invited') {
      this.#tell(() => { this.options.invited(message.guest) })
    } else if (message.event === 'invitationEnded') {
      this.#tell(() => { this.options.uninvited(message.invitation) })
    } else if (message.event === 'phones') {
      this.#tell(() => { this.options.phones(message) })
    } else if (message.reply !== undefined) {
      const request = this.#requests.get(message.reply)
      this.#requests.delete(message.reply)
      if (message.ok) request?.resolve(message.value)
      else request?.reject(failure(message.error))
    } else if (message.ask !== undefined) {
      const answered = (/** @type {object} */ outcome) => { this.tell({ op: 'answer', id: message.ask, ...outcome }) }
      this.options.credentials(message.provider, message.device).then(
        (value) => { answered({ value }) },
        (error) => { answered({ error: failed(error).error }) },
      )
    }
  }

  /** @param {Snapshot} snapshot */
  #update(snapshot) {
    let device = this.devices.get(snapshot.id)
    if (device === undefined) {
      device = new RemoteDevice(this, snapshot)
      this.devices.set(snapshot.id, device)
    }
    device.snapshot = snapshot
    this.#tell(() => { this.options.changed(device) })
  }

  /** @param {string} id */
  #forget(id) {
    if (this.devices.delete(id)) this.#tell(() => { this.options.forgotten(id) })
  }

  /** The hub is gone, and with it every link. */
  #lose() {
    for (const channel of [...this.#channels.values()]) channel.finish(new LinkLost())
    for (const { reject } of this.#requests.values()) reject(this.#unavailable())
    this.#requests.clear()
    for (const device of this.devices.values()) {
      if (device.snapshot.online) this.#update({ ...device.snapshot, online: false })
    }
  }

  #unavailable() {
    return remoteError('dshRemote/hub', 'The connection service is not running. Try again in a moment')
  }

  /** @param {string | undefined} problem */
  #setProblem(problem) {
    if (this.problem === problem) return
    this.problem = problem
    this.#tell(() => { this.options.trouble() })
  }
}

/**
 * The value of the reply every request gets first.
 * @param {Channel} channel
 */
async function answer(channel) {
  const reply = JSON.parse((await expected(channel)).toString())
  if (!reply.ok) throw failure(reply.error)
  return reply.value
}

/** @param {Channel} channel */
async function expected(channel) {
  const frame = await channel.next()
  if (frame === undefined) throw new LinkLost()
  return frame
}

/** @param {Channel} channel */
async function* items(channel) {
  try {
    for (;;) {
      const frame = await channel.next()
      if (channel.left) return
      if (frame === undefined) throw new LinkLost()
      if (frame[0] === END) return
      const value = JSON.parse(frame.toString('utf8', 1))
      if (frame[0] === ERROR) throw failure(value)
      yield value
    }
  } catch (error) {
    throw lost(error)
  } finally {
    channel.close()
  }
}

/** @param {Channel} channel */
async function* chunks(channel) {
  try {
    for (;;) {
      const frame = await expected(channel)
      if (frame[0] === END) return
      if (frame[0] === ERROR) throw new Error(frame.toString('utf8', 1))
      yield frame.subarray(1)
    }
  } finally {
    channel.close()
  }
}

/**
 * Send what `source` yields. Reading it is also what ends it, so its own
 * failure means only that the other side left.
 * @template T
 * @param {Channel} channel
 * @param {AsyncIterable<T>} source
 * @param {(item: T) => Uint8Array} bytes
 */
async function sendAll(channel, source, bytes) {
  try {
    for await (const item of source) if (!await channel.send(tagged(ITEM, bytes(item)))) return
    await channel.send(tagged(END, NOTHING))
  } catch {
    channel.close()
  }
}

async function* none() {}

/** @param {{ code: string, message: string, details?: Record<string, unknown> }} error */
function failure(error) {
  return remoteError(error.code, error.message, error.details)
}

/** @param {unknown} error */
function lost(error) {
  const code = /** @type {any} */ (error)?.code
  return AWAY.has(code) ? new LinkLost() : error
}
