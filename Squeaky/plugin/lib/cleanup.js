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
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { messageOf, squeakyError } from './failure.js'
import { deleteThread } from './threads.js'
import { isRecord, list, Stored } from './store.js'

const DAY_MS = 86_400_000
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

/** @typedef {import('./projects.js').Folder} Folder */
/** @typedef {import('../client/types.ts').Tidied} Tidied */
/** @typedef {{ threads: string[], projects: { id: string, seen: string }[], caches: string[], shown: Tidied }} Plan */
/** @typedef {{ often: string, next: number | null, last: import('../client/types.ts').CleanupState['last'], held: string[] }} State - `held`: threads that go once DSH lets go of them. */

export class Cleanup {
  running = false
  /** What somebody was shown last. @type {{ ticket: string, at: number, plan: Plan } | undefined} */
  #shown
  /** @type {NodeJS.Timeout[]} */
  #timers = []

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
      often: 'off', next: null, last: null, ...isRecord(value) ? value : {}, held: list(value?.held),
    }))
  }

  start() {
    const tick = () => { this.#tick().catch((error) => { this.options.log(`cleanup failed: ${messageOf(error)}`) }) }
    const first = setTimeout(() => {
      this.#release().catch(() => {}).then(tick)
      const every = setInterval(tick, TICK_MS)
      every.unref()
      this.#timers.push(every)
    }, START_MS)
    first.unref()
    this.#timers.push(first)
  }

  stop() {
    for (const timer of this.#timers) clearInterval(timer)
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
    return this.stored.change(state => ({ ...state, often, next: often === 'off' ? null : Date.now() + EVERY[often] }))
  }

  async #tick() {
    const { next } = await this.#timed()
    if (next === null || Date.now() < next || this.running) return
    await this.#pass(async () => {
      // Another DSH may have done it a moment ago.
      if ((await this.stored.get()).next !== next) return
      await this.#run(await this.#plan())
    }).catch((error) => { if (error.code !== 'other_dsh') throw error })
  }

  /** Delete threads that DSH held on to when they were due. It has been started again since. */
  async #release() {
    const { held } = await this.stored.get()
    if (held.length === 0) return
    await this.#pass(async () => {
      for (const id of held) await deleteThread(this.ctx, this.options.projects, id)
      await this.stored.change(state => ({ ...state, held: [] }))
    })
  }

  /** One at a time, also with another DSH on this computer. @template T @param {() => Promise<T>} work */
  async #pass(work) {
    if (this.running) throw squeakyError('busy', 'Squeaky')
    this.running = true
    try {
      return await withFileLock(`${this.options.folder}/cleanup-pass`, work, { waitMs: 0 })
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'FILE_LOCK_TIMEOUT') throw squeakyError('other_dsh', 'Another DeepSeek Harness is cleaning up right now')
      throw error
    } finally {
      this.running = false
    }
  }

  /** @returns {Promise<import('../client/types.ts').Preview>} */
  async preview() {
    const plan = await this.#plan()
    const ticket = randomUUID()
    this.#shown = { ticket, at: Date.now(), plan }
    return { ticket, ...plan.shown }
  }

  /** @param {string} ticket - from `preview`. What was shown is what goes, or less. */
  async use(ticket) {
    const shown = this.#shown
    if (shown?.ticket !== ticket || Date.now() - shown.at > PREVIEW_MS) throw squeakyError('expired', 'Have a look at what goes once more')
    this.#shown = undefined
    return this.#pass(() => this.#run(shown.plan))
  }

  /** What there is to remove now. @returns {Promise<Plan>} */
  async #plan() {
    const { projects, checks, core } = this.options
    const { threadsAfter, projectsAfter, cachesAfter } = this.options.settings()
    const now = Date.now()
    const { folders, threads } = await projects.known()
    const old = (/** @type {number} */ days, /** @type {number | null} */ since) => days > 0 && since !== null && now - since >= days * DAY_MS

    const archived = folders.filter(folder => old(projectsAfter, folder.archivedAt))
    const unused = folders.filter(folder => !archived.includes(folder) && old(cachesAfter, folder.usedAt))
    await checks.check([...archived, ...unused].map(folder => folder.path))

    /** @type {Plan} */
    const plan = { threads: [], projects: [], caches: [], shown: { threads: 0, projects: [], caches: [], leftovers: { count: 0, bytes: 0 }, waiting: [], later: 0 } }
    for (const folder of archived.toSorted((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0))) {
      const { title, path } = folder
      const report = checks.report(path)
      const why = checks.problem(path) !== undefined || report === undefined ? 'unknown' : keeps(report)
      if (why === 'gone') continue
      if (why !== undefined || report === undefined) plan.shown.waiting.push({ title, path, why: why ?? 'unknown' })
      else if (plan.projects.length < MOST.projects) {
        plan.projects.push({ id: folder.id, seen: report.seen })
        plan.shown.projects.push({ title, path, bytes: report.bytes })
      }
    }
    for (const { id, title, path } of unused) {
      const report = checks.report(path)
      const bytes = report?.caches.reduce((sum, cache) => sum + cache.bytes, 0) ?? 0
      // Somebody may work in it without DSH.
      if (report === undefined || checks.problem(path) !== undefined || bytes < WORTH || !old(cachesAfter, report.changedAt)) continue
      plan.caches.push(id)
      plan.shown.caches.push({ title, path, bytes })
    }
    const due = [...threads.values()].filter(thread => thread.origin !== 'subagent' && thread.origin !== 'side' && old(threadsAfter, thread.archivedAt))
    plan.threads = due.sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0)).slice(0, MOST.threads).map(thread => thread.id)
    plan.shown.threads = plan.threads.length
    plan.shown.leftovers = await core.request('leftovers', { root: tmpdir(), clear: false })
    return plan
  }

  /** @param {Plan} plan */
  async #run(plan) {
    const { projects, removal, core, scratch, log } = this.options
    const done = { ...plan.shown, threads: 0, projects: /** @type {Tidied['projects']} */ ([]), caches: /** @type {Tidied['caches']} */ ([]), later: 0, at: 0, bytes: 0, failed: 0 }

    for (const [index, item] of plan.projects.entries()) {
      const shown = /** @type {Tidied['projects'][number]} */ (plan.shown.projects[index])
      // One of its threads may be in use again.
      if ((await projects.folder(item.id))?.archivedAt == null) continue
      const { bytes, failed } = await removal.remove([item])
      if (failed.length > 0) done.waiting = [...done.waiting, { title: shown.title, path: shown.path, why: 'unknown' }]
      else done.projects.push({ ...shown, bytes })
    }
    const { threads } = await projects.known()
    /** @type {string[]} */
    const held = []
    for (const id of plan.threads) {
      if (threads.get(id)?.archivedAt == null) continue
      try {
        const end = await deleteThread(this.ctx, projects, id)
        if (end === 'gone') done.threads++
        else if (end === 'later') held.push(id)
        else if (end === 'unsupported') break
      } catch (error) {
        done.failed++
        log(messageOf(error))
      }
    }
    done.later = held.length
    for (const [index, id] of plan.caches.entries()) {
      try {
        const { bytes } = await removal.tidy(id, 'clear')
        if (bytes > 0) done.caches.push({ .../** @type {Tidied['caches'][number]} */ (plan.shown.caches[index]), bytes })
      } catch (error) {
        done.failed++
        log(`cannot clear the caches of a project: ${messageOf(error)}`)
      }
    }
    const ended = await scratch()?.sweep(threads.values()).catch(() => undefined) ?? { count: 0, bytes: 0 }
    const logs = await core.request('leftovers', { root: tmpdir(), clear: true }).catch(() => ({ count: 0, bytes: 0 }))
    done.leftovers = { count: ended.count + logs.count, bytes: ended.bytes + logs.bytes }
    done.bytes = done.leftovers.bytes + [...done.projects, ...done.caches].reduce((sum, { bytes }) => sum + bytes, 0)
    done.at = Date.now()

    const { cleanup: often } = this.options.settings()
    await this.stored.change(state => ({ ...state, often, next: often === 'off' ? null : done.at + EVERY[often], last: done, held: [...new Set([...state.held, ...held])] }))
    return done
  }
}

/**
 * Why an archived project does not go by itself. Only somebody who reads the list can say that a file is not needed.
 * @param {import('./checks.js').Full} report
 * @returns {Tidied['waiting'][number]['why'] | 'gone' | undefined}
 */
function keeps(report) {
  if (report.state === 'missing') return 'gone'
  if (report.state === 'unknown') return 'unknown'
  if (report.state !== 'backedUp') return 'notBackedUp'
  if (report.stays !== null) return 'stays'
  if (report.private.length + report.onlyHereCount + report.tags.length > 0) return 'private'
  return undefined
}
