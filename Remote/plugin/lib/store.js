// @ts-check
/** Small JSON documents that outlive a restart. Each is one file only this user can read. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export class Store {
  /**
   * @param {string} folder
   * @param {(message: string) => void} log
   */
  constructor(folder, log) {
    this.folder = folder
    this.log = log
    mkdirSync(folder, { recursive: true, mode: 0o700 })
  }

  /** @param {string} name */
  load(name) {
    try {
      return JSON.parse(readFileSync(this.#path(name), 'utf8'))
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'ENOENT') this.#failed('read', name, error)
      return undefined
    }
  }

  /**
   * @param {string} name
   * @param {unknown} value
   */
  save(name, value) {
    const path = this.#path(name)
    try {
      // A crash in between leaves the old document, never half of the new one.
      writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 })
      renameSync(`${path}.tmp`, path)
    } catch (error) {
      this.#failed('write', name, error)
    }
  }

  /** @param {string} name */
  remove(name) {
    try {
      rmSync(this.#path(name), { force: true })
    } catch (error) {
      this.#failed('delete', name, error)
    }
  }

  /** @param {string} name */
  #path(name) {
    return join(this.folder, `${encodeURIComponent(name)}.json`)
  }

  /**
   * @param {string} action
   * @param {string} name
   * @param {unknown} error
   */
  #failed(action, name, error) {
    this.log(`cannot ${action} ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
