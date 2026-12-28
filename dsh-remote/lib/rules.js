// @ts-check
/**
 * What the user wrote down on this computer for every agent, for the sessions
 * on devices: the instructions DSH gives to every session here, and the policy
 * for keeping a computer in order.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SEND_MS = 20_000
/** All of it has to fit into one message. */
const LIMIT = 200 * 1024

/** @typedef {import('./hub.js').RemoteDevice} RemoteDevice */

export class Rules {
  /** What each connected device was told last. @type {Map<string, string>} */
  #sent = new Map()
  /** What was logged last about each file and each device. @type {Map<string, string>} */
  #said = new Map()

  /**
   * @param {(message: string) => void} log
   * @param {{ policy: string, instructions: string[] }} [files]
   */
  constructor(log, files = {
    policy: join(homedir(), '.config/ai-development/maintenance-policy.md'),
    instructions: [join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'AGENTS.md'), join(homedir(), '.agents/AGENTS.md')],
  }) {
    this.log = log
    this.files = files
  }

  /**
   * A device is no longer paired. If it comes back, it knows nothing.
   * @param {string} deviceId
   */
  forget(deviceId) {
    this.#sent.delete(deviceId)
  }

  /**
   * Tell a device what it does not know yet. Never rejects.
   * @param {Pick<RemoteDevice, 'id' | 'info' | 'linked' | 'ask'>} device
   */
  async update(device) {
    if (!device.linked) {
      this.#sent.delete(device.id)
      return
    }
    const [policy, ...instructions] = await Promise.all([this.files.policy, ...this.files.instructions].map(path => this.#read(path)))
    const rules = { policy, instructions: instructions.filter(text => text !== undefined).join('\n\n') || undefined }
    const text = JSON.stringify(rules)
    if (this.#sent.get(device.id) === text) return
    this.#sent.set(device.id, text)
    try {
      await device.ask({ op: 'setRules', rules }, AbortSignal.timeout(SEND_MS))
      this.#said.delete(device.id)
    } catch (error) {
      this.#sent.delete(device.id)
      this.#say(device.id, `${device.info.name} did not take over the instructions for agents: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Log something once, however often it comes up.
   * @param {string} about
   * @param {string} text
   */
  #say(about, text) {
    if (this.#said.get(about) === text) return
    this.#said.set(about, text)
    this.log(text)
  }

  /**
   * @param {string} path
   * @returns {Promise<string | undefined>}
   */
  async #read(path) {
    try {
      const text = (await readFile(path, 'utf8')).trim()
      if (text.length > LIMIT) this.#say(path, `${path} is too long for the devices`)
      else {
        this.#said.delete(path)
        return text === '' ? undefined : text
      }
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'ENOENT') this.#say(path, `cannot read ${path}: ${String(error)}`)
    }
    return undefined
  }
}
