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

/** What DSH does not announce, such as a new title, shows after this time. */
const FRESH_MS = 900_000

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
 * @property {number | null} archivedAt - since when all of its threads are archived, also if they were deleted since.
 */

/** @typedef {{ folders: Folder[], elsewhere: number, threads: Map<string, Thread> }} Known */
/** @typedef {{ threads: Record<string, number>, folders: Record<string, number> }} Dates */

/** @param {string} text @param {number} length */
export const hash = (text, length) => createHash('sha256').update(text).digest('hex').slice(0, length)

/** @param {string} outer @param {string} inner */
export const holds = (outer, inner) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)

/** Subagents and side conversations go where their thread goes. @param {Thread} thread */
export const standsAlone = thread => thread.origin !== 'subagent' && thread.origin !== 'side'
/** @param {Thread} thread */
const visible = thread => !thread.blank && standsAlone(thread)

export class Projects {
  /** DSH's own list, by id. It takes a while to make, so it follows DSH's events. @type {{ at: number, items: Promise<Map<string, any>> } | undefined} */
  #listed
  /** What follows from it. @type {Promise<Known> | undefined} */
  #known
  /** Threads that were archived since the dates were last written. @type {Map<string, number>} */
  #archivedNow = new Map()

  /**
   * @param {any} ctx - with `workspaceRegistry`, `sessionController` and `sessions`.
   * @param {string} folder - where Squeaky keeps its files.
   */
  constructor(ctx, folder) {
    this.ctx = ctx
    /** Since when threads and whole projects are archived. */
    this.archived = new Stored(`${folder}/archived.json`, value => /** @type {Dates} */ ({
      threads: isRecord(value?.threads) ? value.threads : {}, folders: isRecord(value?.folders) ? value.folders : {},
    }))
    // These run inside the queue of DSH's registry. To wait for it in here would stop it for good.
    ctx.on('workspace/session-archived', (/** @type {{ sessionId: string }} */ { sessionId }) => {
      this.#archivedNow.set(sessionId, Date.now())
      this.#known = undefined
      setTimeout(() => { this.known().catch(() => {}) }, 500).unref()
    })
    ctx.on('domain/changed', (/** @type {{ domain: string }} */ { domain }) => { if (domain === 'workspace') this.#known = undefined })
    // A thread can move to another folder while it works.
    ctx.on('api-session/status', () => { this.#known = undefined })

    /** @type {(change: (items: Map<string, any>) => void) => void} */
    const follow = (change) => {
      this.#listed?.items.then(change, () => {})
      this.#known = undefined
    }
    ctx.on('api-session/added', (/** @type {any} */ item) => { follow((items) => { items.set(item.sessionId, item) }) })
    ctx.on('api-session/activity', (/** @type {string} */ id, /** @type {number} */ at) => {
      follow((items) => {
        const item = items.get(id)
        if (item !== undefined) items.set(id, { ...item, blank: false, updatedAt: Math.max(item.updatedAt, at) })
      })
    })
    // It is only not open any more. DSH keeps all but those that nobody has written in.
    ctx.on('api-session/removed', (/** @type {string} */ id) => { follow((items) => { if (items.get(id)?.blank === true) items.delete(id) }) })
    ctx.on('workspace/session-deleted', (/** @type {{ sessionIds: string[] }} */ { sessionIds }) => { follow((items) => { for (const id of sessionIds) items.delete(id) }) })
  }

  /**
   * @param {boolean} [anew] - ask DSH for all of its threads again, because something is about to be removed.
   * @returns {Promise<Known>}
   */
  known(anew = false) {
    const now = Date.now()
    if (anew || this.#listed === undefined || Math.abs(now - this.#listed.at) > FRESH_MS) {
      const listed = { at: now, items: this.#list() }
      this.#listed = listed
      this.#known = undefined
      listed.items.catch(() => { if (this.#listed === listed) this.#listed = undefined })
    }
    if (this.#known === undefined) {
      const known = this.#read(this.#listed.items)
      this.#known = known
      known.catch(() => { if (this.#known === known) this.#known = undefined })
    }
    return this.#known
  }

  /** @returns {Promise<Map<string, any>>} */
  async #list() {
    const { items } = await this.ctx.sessionController.list({}, new AbortController().signal)
    return new Map(items.map((/** @type {any} */ item) => [item.sessionId, item]))
  }

  /** @param {Promise<Map<string, any>>} listed @returns {Promise<Known>} */
  async #read(listed) {
    const { workspaceRegistry: registry, sessions } = this.ctx
    const directories = this.ctx.get('workingDirectory')
    const items = await listed
    const stored = await this.archived.get()
    /** @type {Map<string, Thread>} */
    const threads = new Map([...items.values()].map((item) => {
      const { title, workingDirectory } = item.projections?.values ?? {}
      const listed = (typeof workingDirectory === 'string' ? workingDirectory : item.cwd) ?? null
      const open = listed === null ? undefined : sessions.get(item.sessionId)
      return [item.sessionId, {
        id: item.sessionId,
        title: typeof title === 'string' ? title : '',
        folder: open === undefined ? listed : directories?.get(open) ?? listed,
        parent: item.parentSessionId,
        origin: item.origin,
        blank: item.blank,
        usedAt: item.updatedAt,
        archivedAt: null,
      }]
    }))
    const dates = this.#dates(registry.archivedSessionIds, stored, threads)
    for (const thread of threads.values()) thread.archivedAt = dates[thread.id] ?? null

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
    /** @type {Dates['folders']} */
    const since = {}
    for (const folder of folders.values()) {
      const all = everyThread(folder, threads).map(thread => thread.archivedAt)
      const date = stored.folders[folder.path]
      if (all.length === 0) folder.archivedAt = date !== undefined && date >= folder.usedAt ? date : null
      else if (all.every(date => date !== null)) folder.archivedAt = Math.max(...all)
      if (folder.archivedAt !== null) since[folder.path] = folder.archivedAt
    }
    await this.#keep(stored, { threads: dates, folders: since })
    return { folders: [...folders.values()], elsewhere, threads }
  }

  /** Somebody wants these threads back. Those that are still archived count from now on. @param {readonly string[]} ids */
  renew(ids) {
    const { archivedSessionIds } = this.ctx.workspaceRegistry
    for (const id of ids) if (archivedSessionIds.includes(id)) this.#archivedNow.set(id, Date.now())
    this.#known = undefined
  }

  /** @param {string} id */
  async folder(id) {
    return (await this.known()).folders.find(folder => folder.id === id)
  }

  /**
   * Since when these threads are archived. One that was archived before Squeaky saw it counts from now on.
   * @param {readonly string[]} ids
   * @param {Dates} stored
   * @param {Map<string, Thread>} threads
   */
  #dates(ids, stored, threads) {
    // A clock that says it is earlier than when somebody last wrote something is wrong.
    const latest = [...threads.values()].reduce((latest, { usedAt }) => Math.max(latest, usedAt), 0)
    const now = Math.max(Date.now(), latest)
    // A thread that somebody brought back and archived again starts anew, so the others are forgotten.
    return Object.fromEntries(ids.map((id) => {
      const lately = this.#archivedNow.get(id)
      // Another DSH may have brought it back and archived it again, and that shows only in its last use.
      return [id, lately !== undefined ? Math.max(lately, latest) : Math.max(stored.threads[id] ?? now, threads.get(id)?.usedAt ?? 0)]
    }))
  }

  /** @param {Dates} stored @param {Dates} next */
  async #keep(stored, next) {
    if (JSON.stringify(stored) === JSON.stringify(next)) return
    const written = [...this.#archivedNow]
    await this.archived.change(() => next).then(() => {
      // More can have been archived meanwhile.
      for (const [id, at] of written) if (this.#archivedNow.get(id) === at) this.#archivedNow.delete(id)
    }, () => {})
  }

  /**
   * The threads that are archived according to the file, which another DSH may have changed.
   * @returns {Promise<Set<string>>}
   */
  async archivedOnDisk() {
    const text = await readFile(dshHomePath('storages', 'workspace.json'), 'utf8').catch((error) => {
      // A DSH that is new has not written it yet. Any other failure has to keep everything here.
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    return new Set(text === undefined ? [] : JSON.parse(text).global.archivedSessionIds)
  }

  /** Whether a project is still archived, also for another DSH. @param {string} id */
  async rests(id) {
    const [{ folders, threads }, archived] = await Promise.all([this.known(true), this.archivedOnDisk()])
    const folder = folders.find(folder => folder.id === id)
    return folder !== undefined && folder.archivedAt !== null && everyThread(folder, threads).every(thread => archived.has(thread.id))
  }
}

/** The threads that work in a folder, and those that belong to its projects. @param {Folder} folder @param {Map<string, Thread>} threads */
const everyThread = (folder, threads) => [...folder.threads, ...folder.uses.flatMap(use => use.threads.flatMap(id => threads.get(id) ?? [])).filter(visible)]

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
