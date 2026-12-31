// @ts-check
/**
 * Moves projects to the Trash and brings them back: the folder through the
 * engine, and what DSH has about it through DSH.
 *
 * Each step is written down before it happens. A Host that ends halfway finds
 * that at its next start, and finishes or undoes it.
 */
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { messageOf, reason, squeakyError } from './failure.js'
import { holds } from './projects.js'
import { isRecord, list, Stored } from './store.js'

/** How many removed projects are remembered. */
const REMEMBERED = 50

/**
 * @typedef {object} Entry - a project that was removed, or is about to be.
 * @property {string} id
 * @property {boolean} done
 * @property {number} by - the Host that does it.
 * @property {string} title
 * @property {string} path
 * @property {number} at
 * @property {{ id: string, title: string, folders: string[], threads: string[], archived: string[] }[]} uses - what DSH had. `archived`: the threads that were archived for this.
 * @property {string | null} trash
 * @property {string | null} inode - tells the folder from another one with its name.
 * @property {number} bytes
 * @property {{ host: string, project: string, branch: string } | null} server
 * @property {string | null} commit
 * @property {boolean} [byHand] - somebody wants it back, and has to take it out of the Trash themselves.
 */

/**
 * Whether something is there. Nothing: macOS does not let us see, as in the Trash.
 * @param {string} path
 * @param {string | null} [inode] - of the one that is meant. Another one can have its name by now.
 */
const exists = (path, inode) => stat(path, { bigint: true }).then(
  about => inode == null || String(about.ino) === inode,
  error => error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : undefined)

/** @param {number} program */
const runs = (program) => {
  try {
    return process.kill(program, 0)
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

export class Removal {
  /** Paths that something happens with right now. @type {Map<string, 'removing' | 'clearing'>} */
  busy = new Map()

  /**
   * @param {any} ctx - with DSH's `workspaceRegistry`.
   * @param {object} options
   * @param {import('./core.js').Core} options.core
   * @param {import('./projects.js').Projects} options.projects
   * @param {import('./checks.js').Checks} options.checks
   * @param {string} options.folder - where Squeaky keeps its files.
   * @param {(path: string) => Promise<Record<string, unknown>>} options.about
   * @param {(text: string) => void} options.log
   */
  constructor(ctx, { core, projects, checks, folder, about, log }) {
    this.ctx = ctx
    this.core = core
    this.projects = projects
    this.checks = checks
    this.about = about
    this.log = log
    this.stored = new Stored(`${folder}/removed.json`, value => /** @type {Entry[]} */ (list(value).filter(entry => isRecord(entry) && Array.isArray(entry.uses))))
  }

  /** What was removed, the newest first. */
  async removed() {
    return (await this.stored.get()).filter(entry => entry.done)
  }

  /** The same for the page. @returns {Promise<import('../client/types.ts').Removed[]>} */
  async shown() {
    return Promise.all((await this.removed()).map(async ({ id, title, path, at, bytes, server, commit, trash, inode, byHand = false }) => {
      const gone = trash !== null && await exists(trash, inode) === false && await exists(path) === false
      return { id, title, path, at, bytes, server, commit, byHand: byHand && !gone, place: gone ? 'gone' : trash === null ? 'hidden' : 'trash' }
    }))
  }

  /**
   * Move projects to the Trash, one after the other.
   * @param {{ id: string, seen: string }[]} items - `seen` stands for the list of files somebody agreed to lose.
   * @returns {Promise<import('../client/types.ts').Outcome>}
   */
  async remove(items) {
    /** @type {import('../client/types.ts').Outcome} */
    const outcome = { done: [], failed: [], bytes: 0 }
    const known = await this.projects.known()
    const chosen = items.flatMap(({ id, seen }) => {
      const folder = known.folders.find(folder => folder.id === id)
      if (folder !== undefined && !this.busy.has(folder.path)) return [{ folder, seen }]
      outcome.failed.push({ id, title: folder?.title ?? '', ...folder ? { code: 'busy', message: 'Squeaky' } : { code: 'missing', message: 'This project is not in the list any more' } })
      return []
    })
    for (const { folder } of chosen) this.busy.set(folder.path, 'removing')
    for (const { folder, seen } of chosen) {
      try {
        const { entry, freed } = await this.#removeOne(folder, seen)
        outcome.done.push(entry.id)
        outcome.bytes += freed + entry.bytes
      } catch (error) {
        this.checks.note(folder.path, error)
        outcome.failed.push({ id: folder.id, title: folder.title, ...reason(error) })
      } finally {
        this.busy.delete(folder.path)
      }
    }
    return outcome
  }

  /**
   * @param {import('./projects.js').Folder} folder
   * @param {string} seen
   */
  async #removeOne(folder, seen) {
    await this.#free(folder)
    /** @type {Entry} */
    const entry = {
      id: randomUUID(), done: false, by: process.pid, title: folder.title, path: folder.path, at: Date.now(),
      uses: folder.uses.map(use => ({ ...use, archived: [] })), trash: null, inode: null, bytes: 0, server: null, commit: null,
    }
    await this.#write(entry)
    let moved = false
    let freed = 0
    try {
      await this.#archive(entry, folder)
      await this.#write(entry)
      const { trash, inode, trashed, at, report, ...removed } = await this.core.request('remove', { ...await this.about(folder.path), seen })
      moved = true
      freed = removed.freed
      const { server, commit } = report
      Object.assign(entry, { done: true, trash, inode, bytes: trashed, at, server: server && { host: server.host, project: server.project, branch: server.branch }, commit: commit?.id ?? null })
      await this.#write(entry)
    } catch (error) {
      if (!moved) await this.#undo(entry)
      throw error
    }
    await this.#forget(entry)
    return { entry, freed }
  }

  /** Fails when DSH still needs the folder. @param {import('./projects.js').Folder} folder */
  async #free(folder) {
    const threads = new Set([...folder.threads.map(thread => thread.id), ...folder.uses.flatMap(use => use.threads)])
    for (const sessionId of threads) {
      const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      if (activity.length > 0) throw squeakyError('working', 'A thread in this project is working')
    }
    const tasks = await this.ctx.get('schedule')?.catalog() ?? []
    const uses = new Set(folder.uses.map(use => use.id))
    const needs = tasks.some((/** @type {any} */ { status, target }) => {
      const { workspaceId, cwd } = target.create ?? {}
      return status !== 'ended' && (threads.has(target.sessionId) || uses.has(workspaceId) || cwd !== undefined && holds(folder.path, cwd))
    })
    if (needs) throw squeakyError('scheduled', 'An automation task works in this project')
  }

  /**
   * Archive the threads that lose their folder. DSH refuses while one of them works.
   * @param {Entry} entry
   * @param {import('./projects.js').Folder} folder
   */
  async #archive(entry, folder) {
    const { workspaceRegistry: registry } = this.ctx
    try {
      for (const use of entry.uses) {
        if (use.folders.length === 1) {
          use.archived = [...await registry.archiveAllSessions(use.id) ?? []]
          continue
        }
        // The project stays, with another folder. So do its threads there.
        for (const { id, archivedAt } of folder.threads) {
          if (archivedAt !== null || !use.threads.includes(id)) continue
          await registry.archiveSession(id)
          use.archived.push(id)
        }
      }
    } catch (error) {
      if (error instanceof Error && /^WorkspaceActiveSessions?Error$/.test(error.name)) throw squeakyError('working', 'A thread in this project is working')
      throw error
    }
  }

  /** Nothing was removed: bring everything back that was changed for it. @param {Entry} entry */
  async #undo(entry) {
    for (const id of entry.uses.flatMap(use => use.archived)) await this.#bring(() => this.ctx.workspaceRegistry.unarchiveSession(id))
    await this.stored.change(entries => entries.filter(({ id }) => id !== entry.id)).catch(() => {})
  }

  /** The folder is gone. Else DSH would make an empty one there for the next thread. @param {Entry} entry */
  async #forget(entry) {
    const { workspaceRegistry: registry } = this.ctx
    for (const use of entry.uses) {
      try {
        if (use.folders.length === 1) await registry.delete(use.id)
        else {
          const project = registry.get(use.id)
          if (project === undefined) continue
          const resources = registry.environments.require(project.defaultEnvironmentId).resources.filter((/** @type {any} */ resource) => resource.path !== entry.path)
          if (resources.length > 0) await registry.environments.setResources(project.defaultEnvironmentId, resources)
        }
      } catch (error) {
        this.log(`cannot remove a project from the list: ${messageOf(error)}`)
      }
    }
  }

  /** @param {Entry} entry */
  async #write(entry) {
    await this.stored.change((entries) => {
      const others = entries.filter(({ id }) => id !== entry.id)
      return [entry, ...others].slice(0, REMEMBERED)
    })
  }

  /**
   * Bring projects back, with their threads.
   * @param {string[]} ids
   * @returns {Promise<import('../client/types.ts').Outcome>}
   */
  async restore(ids) {
    /** @type {import('../client/types.ts').Outcome} */
    const outcome = { done: [], failed: [], bytes: 0 }
    const entries = await this.removed()
    for (const id of ids) {
      const entry = entries.find(entry => entry.id === id)
      try {
        if (entry === undefined) throw squeakyError('missing', 'This project is not remembered any more')
        await this.#restoreOne(entry)
        outcome.done.push(id)
      } catch (error) {
        const why = reason(error)
        // Once it is back in its place, the rest can be done.
        if (entry !== undefined && why.code === 'refused') await this.#write({ ...entry, byHand: true })
        outcome.failed.push({ id, title: entry?.title ?? '', ...why })
      }
    }
    return outcome
  }

  /** @param {Entry} entry */
  async #restoreOne(entry) {
    if (this.busy.has(entry.path)) throw squeakyError('busy', 'Squeaky')
    this.busy.set(entry.path, 'removing')
    try {
      if (await exists(entry.path) === false) {
        if (entry.trash === null) throw squeakyError('refused', 'It is not known where in the Trash it is')
        await this.core.request('restore', { from: entry.trash, to: entry.path, inode: entry.inode })
      } else if (entry.trash !== null && await exists(entry.trash, entry.inode) === true) {
        throw squeakyError('exists', 'There is something else in its place now')
      }
      // Else somebody put it back in Finder, and only DSH has to learn of it.
      await this.#remember(entry)
      await this.dismiss(entry.id)
    } finally {
      this.busy.delete(entry.path)
    }
  }

  /** Finish with what somebody took out of the Trash because Squeaky may not. */
  async returned() {
    for (const { id, path, byHand } of await this.removed()) {
      if (byHand === true && await exists(path) === true) await this.restore([id])
    }
  }

  /** @param {Entry} entry */
  async #remember({ path, uses }) {
    const { workspaceRegistry: registry } = this.ctx
    for (const use of uses) {
      const project = registry.get(use.id)
      if (project === undefined) {
        const made = await registry.create(path, use.title)
        // Each one goes to the top.
        for (const id of use.threads.toReversed()) await this.#bring(() => made.attachSession(id))
      } else {
        const { resources } = registry.environments.require(project.defaultEnvironmentId)
        if (!resources.some((/** @type {any} */ resource) => resource.path === path)) {
          // The first folder is the one that new threads start in.
          const place = (/** @type {{ path: string }} */ resource) => use.folders.indexOf(resource.path)
          const all = [...resources, { kind: 'dir', path }].sort((a, b) => place(a) - place(b))
          await registry.environments.setResources(project.defaultEnvironmentId, all)
        }
      }
      for (const id of use.archived) await this.#bring(() => registry.unarchiveSession(id))
      // The next cleanup would find it as old as before.
      this.projects.renew(use.threads)
    }
  }

  /** One thread that is not there any more should not keep the others away. @param {() => Promise<void>} back */
  async #bring(back) {
    await back().catch((error) => { this.log(`cannot bring a thread back: ${messageOf(error)}`) })
  }

  /** @param {string} id */
  async dismiss(id) {
    await this.stored.change(entries => entries.filter(entry => entry.id !== id))
  }

  /** Finish or undo what the last Host could not. */
  async recover() {
    for (const entry of await this.stored.get()) {
      // Another DSH on this computer may be at it right now.
      if (entry.done || this.busy.has(entry.path) || entry.by !== process.pid && runs(entry.by)) continue
      if (await exists(entry.path) !== false) await this.#undo(entry)
      else {
        await this.#forget(entry)
        await this.#write({ ...entry, done: true })
      }
    }
  }

  /**
   * @param {string} id
   * @param {'clear' | 'discard'} method - caches, or throwaway files.
   * @param {string[]} [names]
   * @returns {Promise<{ bytes: number, gone: string[], kept: { path: string, code: string, message: string }[] }>}
   */
  async tidy(id, method, names) {
    const folder = await this.projects.folder(id)
    if (folder === undefined) throw squeakyError('missing', 'This project is not in the list any more')
    if (this.busy.has(folder.path)) throw squeakyError('busy', 'Squeaky')
    this.busy.set(folder.path, 'clearing')
    try {
      const cleared = await this.core.request(method, { ...await this.about(folder.path), ...names && { names } })
      this.checks.note(folder.path, undefined)
      return cleared
    } finally {
      this.busy.delete(folder.path)
      this.checks.check([folder.path], { quick: method === 'discard' }).catch(() => {})
    }
  }
}
