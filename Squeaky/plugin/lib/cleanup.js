// @ts-check
/**
 * Regular cleanup: archived projects and threads, and caches of projects that
 * nobody uses. It runs while DSH does, and catches up when DSH was closed.
 *
 * What it would remove is worked out first and can be shown. While it works,
 * each thing is looked at once more.
 */
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { messageOf, reason, squeakyError } from './failure.js'
import { within } from './latest.js'
import { standsAlone } from './projects.js'
import { isRecord, list, locked, Stored } from './store.js'
import { deleteThread, scheduled } from './threads.js'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const EVERY = { daily: DAY_MS, weekly: 7 * DAY_MS, monthly: 30 * DAY_MS }
/** A sleeping Mac stops timers, so the time is compared again and again. */
const TICK_MS = 300_000
/** DSH and its user have better things to do right after the start. */
const START_MS = 60_000
/** Somebody read what goes, and has to say yes in this time. */
const PREVIEW_MS = 900_000
/** The rest waits for the next time. */
const MOST = { threads: 200, projects: 20 }
/** Smaller caches are not worth making the project's tools work again. */
const WORTH = 1_000_000
/** Without a network it waits this many hours for one, and then does what it can. */
const PATIENCE = 24
/** How many files are named that keep a project here. */
const NAMED = 3
/** Everything looks old to a clock that is ahead. A computer without a battery corrects that once it is online. */
const JUMP = { back: HOUR_MS, ahead: 7 * DAY_MS, wait: HOUR_MS }
/** So long DSH waits for a cleanup that has to stop halfway. */
const FAREWELL_MS = 1000

/** @typedef {import('../client/types.ts').Tidied} Tidied */
/** @typedef {import('../client/types.ts').Waiting} Waiting */
/** @typedef {{ threads: string[], projects: { id: string, seen: string }[], caches: string[], shown: Tidied, first: number | null }} Plan - `first`: when the next thing is old enough. */
/** @typedef {{ often: string, next: number | null, last: import('../client/types.ts').CleanupState['last'], held: string[], tries: number, seen: number | null, quiet: number }} State - `held`: threads that go once DSH lets go of them. `seen`: when it looked at the clock. `quiet`: nothing goes before that. */

/** When something that is so old goes, or nothing if it stays. @param {number} days @param {number | null} since */
const due = (days, since) => days > 0 && since !== null ? since + days * DAY_MS : null

/** @param {any} last @returns {State['last']} */
const usable = last => isRecord(last) && typeof last.at === 'number' && isRecord(last.leftovers)
  && [last.threads, last.projects, last.caches, last.waiting, last.failed].every(Array.isArray) ? /** @type {any} */ (last) : null

export class Cleanup {
  running = false
  /** What somebody was shown last. @type {{ ticket: string, at: number, plan: Plan } | undefined} */
  #shown
  /** @type {NodeJS.Timeout[]} */
  #timers = []
  #stopped = false
  /** Threads that DSH held on to when it was closed were seen to. */
  #released = false
  /** @type {Promise<unknown>} */
  #passing = Promise.resolve()

  /**
   * @param {any} ctx - with DSH's `workspaceRegistry`, `sessions` and `agents`.
   * @param {object} options
   * @param {import('./core.js').Core} options.core
   * @param {import('./projects.js').Projects} options.projects
   * @param {import('./checks.js').Checks} options.checks
   * @param {import('./removal.js').Removal} options.removal
   * @param {() => import('./scratch.js').ThreadFolders | undefined} options.scratch
   * @param {() => import('../client/types.ts').Settings} options.settings
   * @param {string} options.folder - where Squeaky keeps its files.
   * @param {(text: string) => void} options.log
   */
  constructor(ctx, options) {
    this.ctx = ctx
    this.options = options
    this.stored = new Stored(`${options.folder}/cleanup.json`, value => /** @type {State} */ ({
      often: 'off', next: null, tries: 0, seen: null, quiet: 0, ...isRecord(value) ? value : {}, held: list(value?.held), last: usable(value?.last),
    }))
  }

  start() {
    const tick = () => { this.#tick().catch((error) => { this.options.log(`cleanup failed: ${messageOf(error)}`) }) }
    const first = setTimeout(() => {
      tick()
      const every = setInterval(tick, TICK_MS)
      every.unref()
      this.#timers.push(every)
    }, START_MS)
    first.unref()
    this.#timers.push(first)
  }

  stop() {
    this.#stopped = true
    for (const timer of this.#timers) clearInterval(timer)
  }

  /** Give one that is going on the time to write down what it did. */
  async close() {
    this.stop()
    await within(this.#passing, FAREWELL_MS)
  }

  /** @returns {Promise<import('../client/types.ts').CleanupState>} */
  async state() {
    const { next, last } = await this.#timed()
    return { running: this.running, next, last }
  }

  /** The stored state, with a time that belongs to what is set now. */
  async #timed() {
    const state = await this.stored.get()
    const { cleanup: often } = this.options.settings()
    if (state.often === often) return state
    /** @param {State} state @returns {State} */
    const timed = state => ({ ...state, often, tries: 0, ...often === 'off'
      // Nothing goes by itself once it is off, also not what was put off.
      ? { next: null, held: [], last: state.last && { ...state.last, later: 0 } }
      : { next: Date.now() + EVERY[often] } })
    // On a full disk it holds until somebody asks again.
    return this.stored.change(timed).catch(() => timed(state))
  }

  async #tick() {
    const { next, held, seen, quiet } = await this.#timed()
    const { cleanup: often } = this.options.settings()
    if (this.running || next === null && held.length === 0) return
    const now = Date.now()
    if (seen === null || Math.abs(now - seen) > HOUR_MS) {
      const jumped = seen !== null && (now < seen - JUMP.back || now > seen + JUMP.ahead)
      await this.stored.change(state => ({ ...state, seen: now, ...jumped && {
        quiet: now + JUMP.wait, next: next === null || often === 'off' ? null : Math.min(next, now + EVERY[often]),
      } }))
      if (jumped) return
    }
    if (now < quiet) return
    try {
      if (!this.#released) await this.#release()
      if (next !== null && now >= next) await this.#pass(() => this.#regular(next))
    } catch (error) {
      // Somebody else is at it, and it looks again soon.
      if (!['other_dsh', 'busy'].includes(/** @type {any} */ (error).code)) throw error
    }
  }

  /** @param {number} next - when it was due. */
  async #regular(next) {
    const state = await this.stored.get()
    // Another DSH may have done it a moment ago.
    if (state.next !== next) return
    const plan = await this.#plan(state.tries < PATIENCE)
    if (plan === undefined) await this.stored.change(state => ({ ...state, next: Date.now() + HOUR_MS, tries: state.tries + 1 }))
    else await this.#run(plan, true)
  }

  /** Delete threads that DSH held on to when they were due. It has been started again since. */
  async #release() {
    if ((await this.stored.get()).held.length > 0) {
      await this.#pass(async () => {
        const { held } = await this.stored.get()
        const { threads } = await this.options.projects.known(true)
        const old = new Set((await this.#oldThreads(threads)).map(({ id }) => id))
        const { gone, later } = await this.#deleteThreads(held.filter(id => old.has(id)), () => !this.#stopped)
        await this.stored.change(state => ({ ...state, held: later, last: state.last && { ...state.last, threads: [...state.last.threads, ...gone], later: later.length } }))
      })
    }
    this.#released = true
  }

  /** One at a time, also with another DSH on this computer. @template T @param {() => Promise<T>} work */
  async #pass(work) {
    if (this.running) throw squeakyError('busy', 'Squeaky')
    this.running = true
    const passing = locked(`${this.options.folder}/cleanup-pass`, work, { waitMs: 0 })
    this.#passing = passing.catch(() => {})
    try {
      return await passing
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'FILE_LOCK_TIMEOUT') throw squeakyError('other_dsh', 'Another DeepSeek Harness is cleaning up right now')
      throw error
    } finally {
      this.running = false
    }
  }

  /** @returns {Promise<import('../client/types.ts').Preview>} */
  async preview() {
    const plan = /** @type {Plan} */ (await this.#plan())
    const ticket = randomUUID()
    this.#shown = { ticket, at: Date.now(), plan }
    return { ticket, first: plan.first, ...plan.shown }
  }

  /** @param {string} ticket - from `preview`. What was shown is what goes, or less. */
  async use(ticket) {
    const shown = this.#shown
    if (shown?.ticket !== ticket || Date.now() - shown.at > PREVIEW_MS) throw squeakyError('expired', 'Have a look at what goes once more')
    this.#shown = undefined
    return this.#pass(() => this.#run(shown.plan))
  }

  /** Threads that an automation task needs, or a project that can come back from the Trash with them. */
  async #needed() {
    return new Set([...await scheduled(this.ctx), ...await this.options.removal.threads()])
  }

  /**
   * Archived threads that are old enough, the oldest first. Those that something else needs are left out.
   * @param {Map<string, import('./projects.js').Thread>} threads - all that DSH has.
   */
  async #oldThreads(threads) {
    const { threadsAfter } = this.options.settings()
    const needed = await this.#needed()
    const now = Date.now()
    return [...threads.values()]
      .filter(thread => standsAlone(thread) && !needed.has(thread.id) && (due(threadsAfter, thread.archivedAt) ?? Infinity) <= now)
      .sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0))
  }

  /**
   * What there is to remove now.
   * @param {boolean} [patient] - rather nothing at all while no server can be reached.
   * @returns {Promise<Plan | undefined>}
   */
  async #plan(patient) {
    const { projects, checks, core } = this.options
    const { threadsAfter, projectsAfter, cachesAfter } = this.options.settings()
    const now = Date.now()
    const { folders, threads } = await projects.known(true)
    const old = (/** @type {number} */ days, /** @type {number | null} */ since) => (due(days, since) ?? Infinity) <= now
    /** Somebody may work in it without DSH. */
    const restsSince = (/** @type {import('./projects.js').Folder} */ { path, archivedAt }) => archivedAt === null ? null : Math.max(archivedAt, checks.report(path)?.changedAt ?? 0)

    const archived = folders.filter(folder => old(projectsAfter, folder.archivedAt)).sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0))
    // Somebody who waits for the list learns from the removal itself when a server does not answer.
    await checks.check(archived.map(({ path }) => path), { ask: patient !== undefined })
    const found = archived.flatMap(({ path }) => checks.report(path) ?? [])
    if (patient === true && found.some(isOffline) && !found.some(({ asked }) => asked)) return undefined
    const unused = folders.filter(folder => !archived.includes(folder) && old(cachesAfter, folder.usedAt))
    const measured = await checks.measure(unused.map(({ path }) => path))

    /** @type {Plan} */
    const plan = { threads: [], projects: [], caches: [], shown: { threads: [], projects: [], caches: [], leftovers: { count: 0, bytes: 0 }, waiting: [], later: 0 }, first: null }
    // Those of a project that goes come back with it. If it only cannot be checked now, it goes the next time.
    /** @type {Set<string>} */
    const kept = new Set()
    for (const folder of archived) {
      const { id, title, path, uses } = folder
      const report = checks.report(path)
      if (report?.state === 'missing' || !old(projectsAfter, restsSince(folder))) continue
      const why = checks.problem(path) !== undefined || report === undefined ? { why: /** @type {const} */ ('unknown') } : keeps(report)
      if (why === undefined && report !== undefined && plan.projects.length < MOST.projects) {
        plan.projects.push({ id, seen: report.seen })
        plan.shown.projects.push({ title, path, bytes: report.bytes })
      } else if (why !== undefined) plan.shown.waiting.push({ title, path, ...why })
      if (why === undefined || why.why === 'unknown' || why.why === 'offline') for (const thread of uses.flatMap(use => use.threads)) kept.add(thread)
    }
    for (const { id, title, path } of unused) {
      const report = measured.get(path)
      const bytes = report?.caches.reduce((sum, cache) => sum + cache.bytes, 0) ?? 0
      if (report === undefined || bytes < WORTH || !old(cachesAfter, report.changedAt ?? 0)) continue
      plan.caches.push(id)
      plan.shown.caches.push({ title, path, bytes })
    }
    const titles = titlesOf(folders)
    for (const { id, title } of (await this.#oldThreads(threads)).filter(({ id }) => !kept.has(id)).slice(0, MOST.threads)) {
      plan.threads.push(id)
      plan.shown.threads.push({ title, project: titles.get(id) ?? null })
    }
    plan.shown.leftovers = await core.request('leftovers', { root: tmpdir(), clear: false })
    const dates = [...[...threads.values()].filter(standsAlone).map(({ archivedAt }) => due(threadsAfter, archivedAt)), ...folders.map(folder => due(projectsAfter, restsSince(folder)))]
    const first = dates.reduce((/** @type {number} */ first, at) => at !== null && at > now ? Math.min(first, at) : first, Infinity)
    plan.first = first === Infinity ? null : first
    return plan
  }

  /**
   * @param {Plan} plan
   * @param {boolean} [byItself] - nobody asked for it just now.
   * @returns {Promise<NonNullable<State['last']>>}
   */
  async #run(plan, byItself = false) {
    const { projects, removal, core, scratch, settings, log } = this.options
    const goesOn = () => !this.#stopped && !(byItself && settings().cleanup === 'off')
    /** @type {NonNullable<State['last']>} */
    const done = { ...plan.shown, threads: [], projects: [], caches: [], later: 0, at: 0, bytes: 0, failed: [] }

    for (const [index, item] of plan.projects.entries()) {
      const shown = /** @type {Tidied['projects'][number]} */ (plan.shown.projects[index])
      if (!goesOn()) break
      if (!await projects.rests(item.id)) continue
      const { bytes, freed, failed: [failure], kept } = await removal.remove([item])
      if (failure !== undefined) done.waiting = [...done.waiting, { title: shown.title, path: shown.path, why: 'failed', problem: { code: failure.code, message: failure.message } }]
      else {
        done.projects.push({ ...shown, bytes })
        done.bytes += freed
        // Its caches can be somewhere else, and in use.
        done.failed.push(...kept.map(({ path, code, message }) => ({ title: path, code, message })))
      }
    }
    const { gone, later, failed } = await this.#deleteThreads(plan.threads, goesOn)
    done.threads = gone
    done.failed.push(...failed)
    for (const [index, id] of plan.caches.entries()) {
      const shown = /** @type {Tidied['caches'][number]} */ (plan.shown.caches[index])
      if (!goesOn()) break
      try {
        const { bytes, kept: [stuck] } = await removal.tidy(id, 'clear')
        if (bytes > 0) done.caches.push({ ...shown, bytes })
        if (stuck !== undefined) done.failed.push({ title: shown.title, code: stuck.code, message: stuck.message })
      } catch (error) {
        done.failed.push({ title: shown.title, ...reason(error) })
      }
    }
    done.leftovers = { count: 0, bytes: 0 }
    if (goesOn()) {
      const { threads } = await projects.known()
      const ended = await scratch()?.sweep(threads.values()).catch(() => undefined) ?? { count: 0, bytes: 0 }
      const logs = await core.request('leftovers', { root: tmpdir(), clear: true }).catch(() => ({ count: 0, bytes: 0 }))
      done.leftovers = { count: ended.count + logs.count, bytes: ended.bytes + logs.bytes }
    }
    done.bytes += done.leftovers.bytes + done.caches.reduce((sum, { bytes }) => sum + bytes, 0)
    done.at = Date.now()
    for (const { title, message } of done.failed) log(`cannot clean up ${JSON.stringify(title)}: ${message}`)

    const { cleanup: often } = settings()
    // Nothing goes by itself once it is off.
    const dropped = often === 'off' && byItself
    done.later = dropped ? 0 : later.length
    await this.stored.change(state => ({
      ...state, often, tries: 0, last: done, held: dropped ? [] : [...new Set([...state.held, ...later])],
      // One that had to stop goes on at the next start.
      next: often === 'off' ? null : this.#stopped ? state.next : done.at + EVERY[often],
    })).catch((error) => { log(`cannot write down what was cleaned up: ${messageOf(error)}`) })
    return done
  }

  /** @param {readonly string[]} ids @param {() => boolean} goesOn */
  async #deleteThreads(ids, goesOn) {
    const { projects } = this.options
    const { folders, threads } = await projects.known()
    const titles = titlesOf(folders)
    /** @type {{ gone: Tidied['threads'], later: string[], failed: NonNullable<State['last']>['failed'] }} */
    const done = { gone: [], later: [], failed: [] }
    for (const id of ids) {
      const thread = threads.get(id)
      if (thread?.archivedAt == null) continue
      if (!goesOn()) {
        done.later.push(id)
        continue
      }
      try {
        // Somebody can have moved its project to the Trash since.
        const isNeeded = async () => (await this.#needed()).has(id)
        const end = await deleteThread(this.ctx, projects, id, threads, isNeeded)
        if (end === 'gone') done.gone.push({ title: thread.title, project: titles.get(id) ?? null })
        else if (end === 'later') done.later.push(id)
        else if (end === 'unsupported') break
      } catch (error) {
        done.failed.push({ title: thread.title, ...reason(error) })
      }
    }
    return done
  }
}

/** In which project each thread is. @param {import('./projects.js').Folder[]} folders */
const titlesOf = folders => new Map(folders.flatMap(({ title, threads }) => threads.map(({ id }) => [id, title])))

/** @param {import('./checks.js').Full} report */
const isOffline = ({ reasons }) => reasons.some(({ kind }) => kind === 'offline')

/**
 * Why an archived project does not go by itself. Only somebody who reads the list can say that a file is not needed.
 * @param {import('./checks.js').Full} report
 * @returns {Omit<Waiting, 'title' | 'path'> | undefined}
 */
function keeps(report) {
  const { state, stays, syncedBy, private: secrets, onlyHere, onlyHereCount, tags, snapshots } = report
  if (state === 'unknown') return { why: isOffline(report) ? 'offline' : 'unknown' }
  if (state !== 'backedUp') return { why: 'notBackedUp' }
  if (stays !== null) return { why: 'stays' }
  if (syncedBy !== null) return { why: 'synced', service: syncedBy }
  const count = secrets.length + onlyHereCount + tags.length + snapshots.count
  if (count > 0) return { why: 'private', count, names: [...[...secrets, ...onlyHere].map(({ path }) => path), ...tags, ...snapshots.names].slice(0, NAMED) }
  return undefined
}
