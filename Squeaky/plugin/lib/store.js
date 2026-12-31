// @ts-check
/** Small files that last longer than the Host. Two DSH on one computer share them. */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** @template T */
export class Stored {
  /**
   * @param {string} path
   * @param {(value: any) => T} read - makes a usable value of whatever is in the file, or of `undefined`.
   */
  constructor(path, read) {
    this.path = path
    this.read = read
  }

  /** @returns {Promise<T>} */
  async get() {
    try {
      return this.read(JSON.parse(await readFile(this.path, 'utf8')))
    } catch {
      // No file yet, or a damaged one. What is in here can be found out again or done without.
      return this.read(undefined)
    }
  }

  /**
   * Read, change and write as one step.
   * @param {(value: T) => T | undefined} change - returns the new value, or nothing to leave the file alone.
   * @returns {Promise<T>} what is in the file now.
   */
  async change(change) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    return withFileLock(this.path, async () => {
      const value = await this.get()
      const next = change(value)
      if (next === undefined) return value
      await writeFileAtomic(this.path, JSON.stringify(next), { mode: 0o600, dirMode: 0o700 })
      return next
    })
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {any} value @returns {any[]} */
export const list = value => Array.isArray(value) ? value : []
