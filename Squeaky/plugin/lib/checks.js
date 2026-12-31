// @ts-check
/** What the engine found in each project, and when it has to look again. */
import { reason } from './failure.js'
import { isRecord, list, Stored } from './store.js'

/** Walking through folders is work for the disk. The engine looks at one more at a time, which is for those that cannot wait. */
const AT_ONCE = 3
/** How old a report may be: while somebody looks at the list, and while they only see the marks in the sidebar. */
const RECENT_MS = { list: 120_000, marks: 900_000 }
/** Sizes of caches are measured again after a day. */
const MEASURED_MS = 86_400_000
/** A server that did not answer is asked again, but not all the time. */
const RETRY_MS = 60_000

/** @typedef {Omit<import('../client/types.ts').Report, 'cacheCount' | 'cacheBytes'> & { answers: unknown[], measuredAt: number }} Full - as the engine has it, and when its caches were measured. */
/** @typedef {{ ask?: boolean, quick?: boolean, soon?: boolean }} How - `ask`: the server is asked in any case. `quick`: caches are not measured. `soon`: before all others. */

/** Of the format of a report. Those of another one are made again. */
const VERSION = 1

/** @param {unknown} value @returns {value is Full} */
const isReport = value => isRecord(value) && typeof value.path === 'string'
  && [value.reasons, value.hosts, value.private, value.onlyHere, value.caches, value.answers].every(Array.isArray)

/** One that refused says so again until somebody signs in, and asking it may cost a touch on a security key. @param {Full} report */
const silent = ({ reasons, askedAt }) => reasons.some(({ kind }) => kind === 'offline') && Date.now() - (askedAt ?? 0) > RETRY_MS

/** The servers that answered just now. @param {Full} report */
const heard = ({ asked, hosts, server }) => !asked ? [] : server === null || server.match === 'unknown' ? hosts : [...hosts, server.host]

export class Checks {
  /** @type {Map<string, Full>} */
  #reports = new Map()
  /** @type {Map<string, import('../client/types.ts').Failure>} */
  #problems = new Map()
  /** @type {Map<string, { how: Required<How>, done: Promise<void>, finish: () => void }>} */
  #waiting = new Map()
  /** @type {Map<string, Promise<void>>} */
  #running = new Map()
  /** For the progress: how many there were since nothing was going on. */
  #count = { done: 0, of: 0 }
  /** Servers that did not answer since then, and those that did. */
  #servers = { silent: new Set(), awake: new Set() }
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
    this.stored = new Stored(`${folder}/reports.json`, value => /** @type {{ version: number, reports: Full[] }} */ ({
      version: VERSION, reports: value?.version === VERSION ? list(value.reports).filter(isReport) : [],
    }))
    /** With what an earlier Host found, the list is there at once. */
    this.ready = this.stored.get().then(({ reports }) => {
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
  async check(paths, { ask = false, quick = false, soon = false } = {}) {
    if (this.#closed) return
    const all = [...paths].map((path) => {
      const waiting = this.#waiting.get(path)
      if (waiting !== undefined) {
        waiting.how = { ask: ask || waiting.how.ask, quick: quick && waiting.how.quick, soon: soon || waiting.how.soon }
        return waiting.done
      }
      const { promise, resolve } = Promise.withResolvers()
      this.#waiting.set(path, { how: { ask, quick, soon }, done: promise, finish: () => { resolve(undefined) } })
      this.#count.of++
      return promise
    })
    this.#next()
    await Promise.all(all)
  }

  /**
   * Look again at whatever may have changed.
   * @param {Iterable<string>} paths
   * @param {'list' | 'marks'} seen - what somebody sees of it.
   */
  look(paths, seen) {
    const now = Date.now()
    const old = { quick: /** @type {string[]} */ ([]), full: /** @type {string[]} */ ([]) }
    for (const path of paths) {
      const report = this.#reports.get(path)
      if (this.doing(path) !== null) continue
      if (report === undefined || now - report.measuredAt > MEASURED_MS) old.full.push(path)
      else if (now - report.checkedAt > RECENT_MS[seen] || this.#problems.has(path)) old.quick.push(path)
    }
    if (old.quick.length > 0) this.check(old.quick, { quick: true }).catch(() => {})
    if (old.full.length > 0) this.check(old.full).catch(() => {})
  }

  #next() {
    for (const soon of [true, false]) {
      for (const [path, { how, finish }] of this.#waiting) {
        if (this.#running.size >= (soon ? AT_ONCE + 1 : AT_ONCE)) break
        if (soon && !how.soon || this.#running.has(path)) continue
        this.#waiting.delete(path)
        const running = this.#look(path, how).finally(() => {
          this.#running.delete(path)
          this.#count.done++
          if (this.progress === null) {
            this.#count = { done: 0, of: 0 }
            this.#servers = { silent: new Set(), awake: new Set() }
          }
          finish()
          this.#next()
        })
        this.#running.set(path, running)
      }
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
      // Without this, a server that nobody can reach would hold up every project that it has.
      const quiet = [...this.#servers.silent.difference(this.#servers.awake)]
      /** @type {Full} */
      const report = await this.core.request('check', { ...await this.about(path), quick, quiet, ...!ask && { answers } })
      for (const { kind, names } of report.reasons) if (kind === 'offline') for (const host of names) this.#servers.silent.add(host)
      // A server can be too slow for a single large project.
      for (const host of heard(report)) this.#servers.awake.add(host)
      this.found(report)
      this.#problems.delete(path)
    } catch (error) {
      if (!this.#closed) this.#problems.set(path, reason(error))
    }
  }

  /**
   * What is in these folders, without asking any server. What cannot be looked at is left out.
   * @param {Iterable<string>} paths
   * @returns {Promise<Map<string, Full>>}
   */
  async measure(paths) {
    const found = new Map()
    const left = [...paths]
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let path = left.shift(); path !== undefined; path = left.shift()) {
        const report = await this.core.request('check', { ...await this.about(path), local: true }).catch(() => undefined)
        if (report !== undefined) found.set(path, report)
      }
    }))
    return found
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
      void this.#write()
    }, 1000)
    this.#saving.unref()
  }

  async #write() {
    await this.stored.change(() => ({ version: VERSION, reports: [...this.#reports.values()] })).catch(() => {})
  }

  async close() {
    this.#closed = true
    // Nobody looks at these any more, and somebody may wait for them.
    for (const { finish } of this.#waiting.values()) finish()
    this.#waiting.clear()
    if (this.#saving !== undefined) {
      clearTimeout(this.#saving)
      await this.#write()
    }
  }
}
