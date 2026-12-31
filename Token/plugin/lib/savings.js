// @ts-check
/**
 * Counts what the models read of tool results and what was left out, by day and kind of tool. It keeps numbers only:
 * no text, no command and no path. All numbers are estimates in tokens.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** So many days are kept and shown, today included. */
const DAYS = 30
/** Results come in groups. They are written together after this time, in milliseconds. */
const PAUSE = 5_000

/** @typedef {import('./text.js').Kind} Kind */
/** Tokens left out and read. @typedef {[left: number, read: number]} Sum */
/** @typedef {{ since?: string, days: Record<string, Partial<Record<Kind, Sum>>> }} Counts */

export class Savings {
  /** What is not in the file yet. @type {Counts} */
  #fresh = { days: {} }
  /** @type {NodeJS.Timeout | undefined} */
  #timer
  /** The writes, one after the other. */
  #writing = Promise.resolve()

  /** @param {{ file: string, log: (text: string) => void, now?: () => Date }} options */
  constructor({ file, log, now = () => new Date() }) {
    this.file = file
    this.log = log
    this.now = now
  }

  /** Counts for today. @param {Kind} kind @param {Sum} sum */
  add(kind, sum) {
    const date = dayOf(this.now())
    merge(this.#fresh, { since: date, days: { [date]: { [kind]: sum } } })
    this.#timer ??= setTimeout(() => { void this.flush() }, PAUSE).unref()
  }

  /** Writes what is new. Never rejects: numbers that cannot be written wait for the next time. */
  flush() {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#writing = this.#writing.then(async () => {
      const fresh = this.#fresh
      if (fresh.since === undefined) return
      this.#fresh = { days: {} }
      try {
        await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        // Several DSH can run at once, such as the app and one in a terminal.
        await withFileLock(this.file, async () => {
          const all = merge(await this.#stored(), fresh)
          const first = dayOf(daysBefore(this.now(), DAYS - 1))
          for (const date of Object.keys(all.days)) if (date < first) delete all.days[date]
          await writeFileAtomic(this.file, `${JSON.stringify(all)}\n`, { mode: 0o600 })
        })
      } catch (error) {
        merge(this.#fresh, fresh)
        this.log(`token: could not save the counts: ${error}`)
      }
    })
    return this.#writing
  }

  /** The last 30 days, or those since the first count, without gaps. */
  async report() {
    await this.#writing
    const { since, days } = merge(await this.#stored(), this.#fresh)
    const now = this.now()
    if (since === undefined) return { since: dayOf(now), days: [], tools: [] }
    const dates = Array.from({ length: DAYS }, (_, index) => dayOf(daysBefore(now, DAYS - 1 - index))).filter(date => date >= since)
    /** @type {Partial<Record<Kind, Sum>>} */
    const tools = {}
    const shown = dates.map((date) => {
      const kinds = days[date] ?? {}
      addKinds(tools, kinds)
      const sums = Object.values(kinds)
      return { date, left: sums.reduce((sum, [left]) => sum + left, 0), read: sums.reduce((sum, [, read]) => sum + read, 0) }
    })
    return {
      since, days: shown,
      tools: Object.entries(tools).filter(([, sum]) => sum.some(Boolean)).map(([id, [left, read]]) => ({ id, left, read })),
    }
  }

  /** @returns {Promise<Counts>} */
  async #stored() {
    try {
      const { since, days } = JSON.parse(await readFile(this.file, 'utf8')) ?? {}
      return typeof since === 'string' && typeof days === 'object' && days !== null ? { since, days } : { days: {} }
    } catch (error) {
      // There is none yet, or it is damaged. Then the counting starts again.
      if (error instanceof SyntaxError || /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { days: {} }
      throw error
    }
  }
}

/** @param {Partial<Record<Kind, Sum>>} into @param {Partial<Record<Kind, Sum>>} from */
function addKinds(into, from) {
  for (const [kind, [left, read]] of /** @type {[Kind, Sum][]} */ (Object.entries(from))) {
    const [before, readBefore] = into[kind] ?? [0, 0]
    into[kind] = [before + left, readBefore + read]
  }
}

/** @param {Counts} into @param {Counts} from */
function merge(into, from) {
  if (into.since === undefined || (from.since !== undefined && from.since < into.since)) into.since = from.since
  for (const [date, kinds] of Object.entries(from.days)) addKinds(into.days[date] ??= {}, kinds)
  return into
}

/** A day by the clock of this computer, as in 2026-12-31. @param {Date} date */
function dayOf(date) {
  const two = (/** @type {number} */ number) => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

/** @param {Date} date @param {number} count */
function daysBefore(date, count) {
  // At noon, so that a change of the clocks does not skip a day.
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - count, 12)
}
