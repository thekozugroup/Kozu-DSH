// @ts-check
/** What the engine found in each project, and when it has to look again. */
import { reason } from './failure.js'
import { isRecord, list, Stored } from './store.js'

/** Walking through folders is work for the disk, and the engine does no more than four at a time. */
const AT_ONCE = 3
/** While somebody looks at the list, what it says is not older than this. */
const RECENT_MS = 120_000
/** Sizes of caches are measured again after a day. */
const MEASURED_MS = 86_400_000
/** A server that did not answer is asked again, but not all the time. */
const RETRY_MS = 30_000

/** @typedef {import('../client/types.ts').Report & { answers: unknown[], measuredAt: number }} Full - a report with what only this half needs. */
/** @typedef {{ ask?: boolean, quick?: boolean }} How - `ask`: the server is asked in any case. `quick`: caches are not measured. */

/** @param {Full} report */
const silent = ({ reasons, askedAt }) => reasons.some(({ kind }) => kind === 'offline' || kind === 'refused') && Date.now() - (askedAt ?? 0) > RETRY_MS

export class Checks {
  /** @type {Map<string, Full>} */
  #reports = new Map()
  /** @type {Map<string, import('../client/types.ts').Failure>} */
  #problems = new Map()
  /** @type {Map<string, { how: Required<How>, done: Promise<void>, finish: () => void }>} */
  #waiting = new Map()
  /** @type {Map<string, Promise<Full>>} */
  #running = new Map()
  /** For the progress: how many there were since nothing was going on. */
  #count = { done: 0, of: 0 }
  #closed = false
  /** @type {NodeJS.Timeout | undefined} */
  #saving

  /**
   * @param {object} options
   * @param {import('./core.js').Core} options.core
   * @param {string} options.folder - where Squeaky keeps its files.
   * @param {(path: string) => Promise<Record<string, unknown>>} options.about - what the engine has to know about a project.
   */
  constructor({ core, folder, about }) {
    this.core = core
    this.about = about
    this.stored = new Stored(`${folder}/reports.json`, value => list(value).filter(report => isRecord(report) && typeof report.path === 'string' && Array.isArray(report.answers)))
    /** With what an earlier Host found, the list is there at once. */
    this.ready = this.stored.get().then((reports) => {
      for (const report of reports) if (!this.#reports.has(report.path)) this.#reports.set(report.path, report)
    })
  }

  /** @param {string} path */
  report(path) {
    return this.#reports.get(path)
  }

  /** @param {string} path */
  problem(path) {
    return this.#problems.get(path)
  }

  /** @param {string} path @returns {'checking' | 'waiting' | null} */
  doing(path) {
    return this.#running.has(path) ? 'checking' : this.#waiting.has(path) ? 'waiting' : null
  }

  get progress() {
    return this.#running.size + this.#waiting.size === 0 ? null : { ...this.#count }
  }

  /**
   * Look at projects again. Resolves when all of them were looked at.
   * @param {Iterable<string>} paths
   * @param {How} [how]
   */
  async check(paths, { ask = false, quick = false } = {}) {
    if (this.#closed) return
    const all = [...paths].map((path) => {
      const waiting = this.#waiting.get(path)
      if (waiting !== undefined) {
        waiting.how = { ask: ask || waiting.how.ask, quick: quick && waiting.how.quick }
        return waiting.done
      }
      const { promise, resolve } = Promise.withResolvers()
      this.#waiting.set(path, { how: { ask, quick }, done: promise, finish: () => { resolve(undefined) } })
      this.#count.of++
      return promise
    })
    this.#next()
    await Promise.all(all)
  }

  /**
   * Somebody looks at the list: look again at whatever may have changed.
   * @param {Iterable<string>} paths
   */
  look(paths) {
    const now = Date.now()
    const old = { quick: /** @type {string[]} */ ([]), full: /** @type {string[]} */ ([]) }
    for (const path of paths) {
      const report = this.#reports.get(path)
      if (this.doing(path) !== null) continue
      if (report === undefined || now - report.measuredAt > MEASURED_MS) old.full.push(path)
      else if (now - report.checkedAt > RECENT_MS || this.#problems.has(path) || silent(report)) old.quick.push(path)
    }
    if (old.quick.length > 0) this.check(old.quick, { quick: true }).catch(() => {})
    if (old.full.length > 0) this.check(old.full).catch(() => {})
  }

  #next() {
    for (const [path, { how, finish }] of this.#waiting) {
      if (this.#running.size >= AT_ONCE || this.#closed) return
      if (this.#running.has(path)) continue
      this.#waiting.delete(path)
      const running = this.#look(path, how)
      this.#running.set(path, running)
      running.catch(() => {}).finally(() => {
        this.#running.delete(path)
        this.#count.done++
        if (this.progress === null) this.#count = { done: 0, of: 0 }
        finish()
        this.#next()
      })
    }
  }

  /**
   * @param {string} path
   * @param {Required<How>} how
   */
  async #look(path, { ask, quick }) {
    const earlier = this.#reports.get(path)
    try {
      const answers = earlier === undefined || silent(earlier) ? [] : earlier.answers
      const params = { ...await this.about(path), quick, ...!ask && { answers } }
      /** @type {Full} */
      const report = await this.core.request('check', params)
      this.found(report)
      this.#problems.delete(path)
      return report
    } catch (error) {
      if (!this.#closed) this.#problems.set(path, reason(error))
      throw error
    }
  }

  /** Note a report. @param {Omit<Full, 'measuredAt'>} report */
  found(report) {
    const earlier = this.#reports.get(report.path)
    /** @type {Full} */
    let full = { ...report, measuredAt: report.checkedAt }
    if (report.quick && earlier !== undefined) {
      // What tools make again was not measured this time. It is as large as it was.
      const sizes = new Map(earlier.caches.map(cache => [cache.path, cache.bytes]))
      const caches = [
        ...report.caches.map(cache => ({ ...cache, bytes: sizes.get(cache.path) ?? cache.bytes })),
        // Xcode keeps its own elsewhere, and only a full look finds them.
        ...earlier.caches.filter(cache => cache.path.startsWith('/')),
      ].sort((a, b) => b.bytes - a.bytes)
      const inside = caches.filter(cache => !cache.path.startsWith('/'))
      full = { ...full, caches, bytes: report.bytes + inside.reduce((sum, cache) => sum + cache.bytes, 0), measuredAt: earlier.measuredAt }
    }
    if (report.quick && earlier === undefined) full.measuredAt = 0
    this.#reports.set(report.path, full)
    this.#save()
  }

  /** @param {string} path @param {any} error - or nothing, once it is of no more interest. */
  note(path, error) {
    if (error === undefined) this.#problems.delete(path)
    else this.#problems.set(path, reason(error))
  }

  /** Keep only what is about these folders. @param {ReadonlySet<string>} paths */
  keep(paths) {
    for (const path of [...this.#reports.keys(), ...this.#problems.keys()]) {
      if (paths.has(path)) continue
      this.#reports.delete(path)
      this.#problems.delete(path)
      this.#save()
    }
  }

  #save() {
    if (this.#saving !== undefined || this.#closed) return
    this.#saving = setTimeout(() => {
      this.#saving = undefined
      this.stored.change(() => [...this.#reports.values()]).catch(() => {})
    }, 1000)
    this.#saving.unref()
  }

  async close() {
    this.#closed = true
    if (this.#saving !== undefined) {
      clearTimeout(this.#saving)
      await this.stored.change(() => [...this.#reports.values()]).catch(() => {})
    }
  }
}
