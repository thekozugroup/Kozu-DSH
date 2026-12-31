// @ts-check
/** Small files that last longer than the Host. Two DSH on one computer share them. */
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { uptime } from 'node:os'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isFull } from './failure.js'

/** To make a lock and write into it takes less. */
const MADE_MS = 10_000
/** How many want or hold each lock in this process, also in an earlier version of this plugin. @type {Map<string, number>} */
const asking = /** @type {any} */ (globalThis)[Symbol.for('dsh-squeaky.locks')] ??= new Map()

/** When this computer was started. Whatever ran before that has ended. */
export const bootedAt = () => Date.now() - uptime() * 1000

/**
 * DSH's lock, without the ones that nobody holds. DSH waits in vain for an
 * empty one, as a full disk leaves it, and for one with the number of a process
 * that has become another program's.
 * @template T
 * @param {string} path
 * @param {() => Promise<T>} work
 * @param {{ waitMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function locked(path, work, options) {
  const lock = `${path}.lock`
  const count = (/** @type {number} */ more) => { asking.set(lock, (asking.get(lock) ?? 0) + more) }
  let begun = false
  count(1)
  try {
    if (await isAbandoned(lock) && asking.get(lock) === 1) await rm(lock, { force: true })
    return await withFileLock(path, () => {
      begun = true
      return work()
    }, options)
  } catch (error) {
    // The file could be made, but nothing be written into it.
    if (!begun && isFull(error) && await isEmpty(lock)) await rm(lock, { force: true })
    throw error
  } finally {
    count(-1)
    if (asking.get(lock) === 0) asking.delete(lock)
  }
}

/** @param {string} lock */
async function isAbandoned(lock) {
  try {
    const [{ mtimeMs }, holder] = await Promise.all([stat(lock), readFile(lock, 'utf8')])
    if (holder === '') return Math.abs(Date.now() - mtimeMs) > MADE_MS
    // One of this process is held by somebody who counts in `asking`.
    return mtimeMs < bootedAt() || Number(holder) === process.pid
  } catch {
    return false
  }
}

/** @param {string} path */
const isEmpty = path => stat(path).then(({ size }) => size === 0, () => false)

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
    // What is in here can be found out again or done without.
    return this.#load().catch(() => this.read(undefined))
  }

  async #load() {
    const text = await readFile(this.path, 'utf8').catch((error) => { if (error.code !== 'ENOENT') throw error })
    return this.read(text === undefined ? undefined : JSON.parse(text))
  }

  /**
   * Read, change and write as one step.
   * @param {(value: T) => T | undefined} change - returns the new value, or nothing to leave the file alone.
   * @returns {Promise<T>} what is in the file now.
   */
  async change(change) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    return locked(this.path, async () => {
      // One that cannot be read right now must not be replaced by an empty one.
      const value = await this.#load().catch(async (error) => {
        if (!(error instanceof SyntaxError)) throw error
        await copyFile(this.path, `${this.path}.damaged`)
        return this.read(undefined)
      })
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
