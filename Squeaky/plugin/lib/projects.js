// @ts-check
/**
 * What DSH knows: the folders of its projects, and the threads that work in them.
 *
 * DSH keeps no date for an archived thread, so this keeps its own.
 */
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { basename, sep } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { isRecord, Stored } from './store.js'

/** What DSH does not announce shows after this time. */
const FRESH_MS = 60_000

/**
 * @typedef {object} Thread
 * @property {string} id
 * @property {string} title
 * @property {string | null} folder - where it works.
 * @property {string | undefined} parent
 * @property {string | undefined} origin - `subagent` and `side` belong to another thread, and nobody sees them in a list.
 * @property {boolean} blank - nobody has written in it.
 * @property {number} usedAt
 * @property {number | null} archivedAt
 */

/**
 * @typedef {object} Folder - one folder, whichever projects use it.
 * @property {string} id
 * @property {string} path
 * @property {string} title
 * @property {{ id: string, title: string, folders: string[], threads: string[] }[]} uses - the projects it belongs to.
 * @property {Thread[]} threads - those that people see, archived or not.
 * @property {number} usedAt
 * @property {number | null} archivedAt - since when all of its threads are archived.
 */

/** @typedef {{ folders: Folder[], elsewhere: number, threads: Map<string, Thread> }} Known */

/** @param {string} text @param {number} length */
export const hash = (text, length) => createHash('sha256').update(text).digest('hex').slice(0, length)

/** @param {string} outer @param {string} inner */
export const holds = (outer, inner) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)

/** @param {Thread} thread */
const visible = thread => !thread.blank && thread.origin !== 'subagent' && thread.origin !== 'side'

export class Projects {
  /** @type {{ at: number, known: Promise<Known> } | undefined} */
  #last
  /** Threads that were archived since the dates were last written. @type {Map<string, number>} */
  #archivedNow = new Map()

  /**
   * @param {any} ctx - with `workspaceRegistry` and `sessionController`.
   * @param {string} folder - where Squeaky keeps its files.
   */
  constructor(ctx, folder) {
    this.ctx = ctx
    /** Since when each thread is archived. */
    this.archived = new Stored(`${folder}/archived.json`, value => /** @type {Record<string, number>} */ (isRecord(value) ? value : {}))
    const again = () => { this.#last = undefined }
    // These run inside the queue of DSH's registry. To wait for it in here would stop it for good.
    ctx.on('workspace/session-archived', (/** @type {{ sessionId: string }} */ { sessionId }) => {
      this.#archivedNow.set(sessionId, Date.now())
      again()
      setTimeout(() => { this.known().catch(() => {}) }, 500).unref()
    })
    ctx.on('workspace/session-deleted', again)
    ctx.on('domain/changed', (/** @type {{ domain: string }} */ { domain }) => { if (domain === 'workspace') again() })
    ctx.on('api-session/added', again)
    ctx.on('api-session/activity', again)
  }

  /** @returns {Promise<Known>} */
  known() {
    const now = Date.now()
    if (this.#last === undefined || now - this.#last.at > FRESH_MS) {
      const last = { at: now, known: this.#read() }
      this.#last = last
      last.known.catch(() => { if (this.#last === last) this.#last = undefined })
    }
    return this.#last.known
  }

  /** @returns {Promise<Known>} */
  async #read() {
    const { workspaceRegistry: registry, sessionController } = this.ctx
    const { items } = await sessionController.list({}, new AbortController().signal)
    const dates = await this.#dates(registry.archivedSessionIds)
    /** @type {Map<string, Thread>} */
    const threads = new Map(items.map((/** @type {any} */ item) => {
      const { title, workingDirectory } = item.projections?.values ?? {}
      return [item.sessionId, {
        id: item.sessionId,
        title: typeof title === 'string' ? title : '',
        folder: (typeof workingDirectory === 'string' ? workingDirectory : item.cwd) ?? null,
        parent: item.parentSessionId,
        origin: item.origin,
        blank: item.blank,
        usedAt: item.updatedAt,
        archivedAt: dates[item.sessionId] ?? null,
      }]
    }))

    const placeholders = await realpath(dshHomePath('data', 'client-ui-exec-host', 'workspaces')).catch(() => undefined)
    /** @type {Map<string, Folder>} */
    const folders = new Map()
    let elsewhere = 0
    for (const project of registry.list()) {
      /** @type {string[]} */
      const paths = registry.environments.require(project.defaultEnvironmentId).resources.map((/** @type {any} */ resource) => resource.path)
      // DSH has an empty folder here for each project on another computer.
      if (placeholders !== undefined && paths.some(path => holds(placeholders, path))) {
        elsewhere++
        continue
      }
      const use = { id: project.id, title: titleOf(project.title), folders: paths, threads: [...project.sessionIds] }
      for (const path of paths) {
        const folder = folders.get(path)
        if (folder !== undefined) folder.uses.push(use)
        else {
          const title = path === paths[0] ? use.title : basename(path)
          folders.set(path, { id: hash(path, 12), path, title, uses: [use], threads: [], usedAt: Date.parse(project.createdAt) || 0, archivedAt: null })
        }
      }
    }
    for (const thread of threads.values()) {
      const folder = visible(thread) && thread.folder !== null ? innermost(folders, thread.folder) : undefined
      if (folder === undefined) continue
      folder.threads.push(thread)
      folder.usedAt = Math.max(folder.usedAt, thread.usedAt)
    }
    for (const folder of folders.values()) {
      const members = folder.uses.flatMap(use => use.threads.flatMap(id => threads.get(id) ?? [])).filter(visible)
      const dates = [...folder.threads, ...members].map(thread => thread.archivedAt)
      if (dates.length > 0 && dates.every(date => date !== null)) folder.archivedAt = Math.max(...dates)
    }
    return { folders: [...folders.values()], elsewhere, threads }
  }

  /** Somebody wants these threads back. Those that are still archived count from now on. @param {readonly string[]} ids */
  renew(ids) {
    const { archivedSessionIds } = this.ctx.workspaceRegistry
    for (const id of ids) if (archivedSessionIds.includes(id)) this.#archivedNow.set(id, Date.now())
    this.#last = undefined
  }

  /** @param {string} id */
  async folder(id) {
    return (await this.known()).folders.find(folder => folder.id === id)
  }

  /**
   * Since when these threads are archived. One that was archived before Squeaky saw it counts from now on.
   * @param {readonly string[]} ids
   */
  async #dates(ids) {
    const now = Date.now()
    const known = await this.archived.get()
    if (this.#archivedNow.size === 0 && ids.length === Object.keys(known).length && ids.every(id => Object.hasOwn(known, id))) return known
    // A thread that somebody brought back and archived again starts anew, so the others are forgotten.
    const dates = (/** @type {Record<string, number>} */ stored) => Object.fromEntries(ids.map(id => [id, this.#archivedNow.get(id) ?? stored[id] ?? now]))
    const written = await this.archived.change(dates).catch(() => undefined)
    if (written === undefined) return dates(known)
    this.#archivedNow.clear()
    return written
  }

  /**
   * The threads that are archived according to the file, which another DSH may have changed.
   * @returns {Promise<Set<string>>}
   */
  async archivedOnDisk() {
    const state = JSON.parse(await readFile(dshHomePath('storages', 'workspace.json'), 'utf8'))
    return new Set(state.global.archivedSessionIds)
  }
}

/** DSH shows this one under a name of its own. @param {string} title */
const titleOf = title => title === 'default-workspace' ? 'Default workspace' : title

/** @param {Map<string, Folder>} folders @param {string} path */
function innermost(folders, path) {
  let best
  for (const folder of folders.values()) {
    if (holds(folder.path, path) && (best === undefined || folder.path.length > best.path.length)) best = folder
  }
  return best
}
