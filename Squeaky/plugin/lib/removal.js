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
import { dirname } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { messageOf, reason, squeakyError } from './failure.js'
import { holds } from './projects.js'
import { bootedAt, isRecord, list, Stored } from './store.js'

/** How many removed projects are remembered. */
const REMEMBERED = 50
/** The engine starts again by itself after a crash. */
const BACK = { tries: 30, everyMs: 500 }
/** An engine whose Host is gone still finishes a removal, and takes less for that. */
const FAREWELL_MS = 3000

/**
 * @typedef {object} Entry - a project that was removed, or is about to be.
 * @property {string} id - also the name under which the engine keeps what it did.
 * @property {boolean} done
 * @property {number} by - the Host that does it.
 * @property {string} title
 * @property {string} path
 * @property {number} at
 * @property {{ id: string, title: string, folders: string[], threads: string[], archived: string[] }[]} uses - what DSH had. `archived`: the threads that are archived for this.
 * @property {string | null} trash
 * @property {string | null} inode - tells the folder from another one with its name.
 * @property {number} bytes
 * @property {import('../client/types.ts').Source | null} server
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

/** Whether a folder was taken away, and not the whole disk with it. @param {string} path */
const isTaken = async path => await exists(path) === false && await exists(dirname(path)) === true

/** The disk that a path is on, when it is not connected. @param {string} path @returns {Promise<string | null>} */
export async function missingDisk(path) {
  const [top, name] = /^\/(?:Volumes|media\/[^/]+|run\/media\/[^/]+)\/([^/]+)/.exec(path) ?? []
  return top !== undefined && name !== undefined && await exists(top) === false ? name : null
}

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

  /** @param {Entry} entry @returns {Promise<Pick<import('../client/types.ts').Removed, 'place' | 'disk'>>} */
  async #place({ trash, inode, path }) {
    const disk = await missingDisk(path)
    if (disk !== null) return { place: 'away', disk }
    if (trash === null) return { place: 'hidden', disk }
    return { place: await exists(trash, inode) === false && await exists(path) === false ? 'gone' : 'trash', disk }
  }

  /** The same for the page. @returns {Promise<import('../client/types.ts').Removed[]>} */
  async shown() {
    return Promise.all((await this.removed()).map(async (entry) => {
      const { id, title, path, at, bytes, server, commit, byHand = false } = entry
      const { place, disk } = await this.#place(entry)
      return { id, title, path, at, bytes, server, commit, place, disk, byHand: byHand && place !== 'gone' }
    }))
  }

  /** The threads that come back with a project from the Trash. */
  async threads() {
    const all = await Promise.all((await this.stored.get()).map(async entry => (
      entry.done && (await this.#place(entry)).place === 'gone' ? [] : entry.uses.flatMap(use => use.threads))))
    return all.flat()
  }

  /**
   * Move projects to the Trash, one after the other.
   * @param {{ id: string, seen: string }[]} items - `seen` stands for everything somebody agreed to lose.
   * @returns {Promise<import('../client/types.ts').Outcome>}
   */
  async remove(items) {
    /** @type {import('../client/types.ts').Outcome} */
    const outcome = { done: [], failed: [], bytes: 0, freed: 0, kept: [] }
    const known = await this.projects.known(true)
    const chosen = items.flatMap(({ id, seen }) => {
      const folder = known.folders.find(folder => folder.id === id)
      if (folder !== undefined && !this.busy.has(folder.path)) return [{ folder, seen }]
      outcome.failed.push({ id, title: folder?.title ?? '', ...folder ? { code: 'busy', message: 'Squeaky' } : { code: 'missing', message: 'This project is not in the list any more' } })
      return []
    })
    for (const { folder } of chosen) this.busy.set(folder.path, 'removing')
    for (const { folder: { id, title, path }, seen } of chosen) {
      try {
        // The ones before it can have taken minutes.
        const folder = await this.projects.folder(id)
        if (folder === undefined) throw squeakyError('missing', 'This project is not in the list any more')
        const { entry, freed, kept } = await this.#removeOne(folder, seen)
        outcome.done.push({ id: entry.id, title: entry.title })
        outcome.bytes += entry.bytes
        outcome.freed += freed
        outcome.kept.push(...kept)
      } catch (error) {
        this.checks.note(path, error)
        outcome.failed.push({ id, title, ...reason(error) })
      } finally {
        this.busy.delete(path)
      }
    }
    return outcome
  }

  /**
   * @param {import('./projects.js').Folder} folder
   * @param {string} seen
   */
  async #removeOne(folder, seen) {
    if (await exists(folder.path) === false) throw squeakyError('missing', 'The folder does not exist any more')
    await this.#idle(folder)
    await this.#unscheduled(folder)
    // Without the engine its threads would be archived for nothing.
    await this.core.request('about')
    /** @type {Entry} */
    const entry = {
      id: randomUUID(), done: false, by: process.pid, title: folder.title, path: folder.path, at: Date.now(),
      uses: folder.uses.map(use => ({ ...use, archived: this.#losing(use, folder) })), trash: null, inode: null, bytes: 0, server: null, commit: null,
    }
    await this.#write(entry)
    let removed
    try {
      await this.#archive(entry)
      removed = await this.core.request('remove', { ...await this.about(folder.path), seen, receipt: entry.id })
    } catch (error) {
      if (!await isTaken(folder.path)) {
        await this.#undo(entry)
        throw error
      }
      // The engine ended after it moved the folder, and before it could say so. The next start can ask it.
      if (this.core.stopped) throw error
      removed = await this.#outcome(entry.id).catch(() => null)
    }
    await this.#finish(entry, removed)
    return { entry, freed: removed?.freed ?? 0, kept: removed?.kept ?? [] }
  }

  /** What the engine did, when its answer got lost. @param {string} id */
  async #outcome(id) {
    for (let tries = 1; ; tries++) {
      try {
        return await this.core.request('outcome', { receipt: id })
      } catch (error) {
        if (tries === BACK.tries) throw error
        await pause(BACK.everyMs, undefined, { ref: false })
      }
    }
  }

  /** The folder is in the Trash. @param {Entry} entry @param {any} removed - what the engine said about it, if that is known. */
  async #finish(entry, removed) {
    const { trash = null, inode = null, trashed = 0, at = entry.at, report } = removed ?? {}
    const { host, project, branch, address } = report?.server ?? {}
    Object.assign(entry, { done: true, trash, inode, bytes: trashed, at, server: host === undefined ? null : { host, project, branch, address }, commit: report?.commit?.id ?? null })
    // It is in there either way, and the next start can still write this down.
    await this.#write(entry).catch((error) => { this.log(`cannot remember a project that is in the Trash: ${messageOf(error)}`) })
    await this.#forget(entry)
  }

  /** Fails while a thread works in the folder. @param {import('./projects.js').Folder} folder */
  async #idle(folder) {
    for (const sessionId of threadsOf(folder)) {
      const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      if (activity.length > 0) throw squeakyError('working', 'A thread in this project is working')
    }
  }

  /** Fails when an automation task needs the folder. @param {import('./projects.js').Folder} folder */
  async #unscheduled(folder) {
    const tasks = await this.ctx.get('schedule')?.catalog() ?? []
    const threads = threadsOf(folder)
    const uses = new Set(folder.uses.map(use => use.id))
    const needs = tasks.some((/** @type {any} */ { status, target }) => {
      const { workspaceId, cwd } = target.create ?? {}
      return status !== 'ended' && (threads.has(target.sessionId) || uses.has(workspaceId) || cwd !== undefined && holds(folder.path, cwd))
    })
    if (needs) throw squeakyError('scheduled', 'An automation task works in this project')
  }

  /**
   * The threads of a project that lose their folder.
   * @param {import('./projects.js').Folder['uses'][number]} use
   * @param {import('./projects.js').Folder} folder
   */
  #losing({ folders, threads }, folder) {
    const { archivedSessionIds } = this.ctx.workspaceRegistry
    // A project with another folder stays, and so do its threads there.
    const here = new Set(folder.threads.map(thread => thread.id))
    return threads.filter(id => !archivedSessionIds.includes(id) && (folders.length === 1 || here.has(id)))
  }

  /** Archive the threads that lose their folder. DSH refuses while one of them works. @param {Entry} entry */
  async #archive(entry) {
    const { workspaceRegistry: registry } = this.ctx
    try {
      for (const use of entry.uses) {
        if (use.folders.length === 1) use.archived = [...await registry.archiveAllSessions(use.id) ?? []]
        else for (const id of use.archived) await registry.archiveSession(id)
      }
    } catch (error) {
      if (error instanceof Error && /^WorkspaceActiveSessions?Error$/.test(error.name)) throw squeakyError('working', 'A thread in this project is working')
      throw error
    }
  }

  /** Nothing was removed: bring everything back that was changed for it. @param {Entry} entry */
  async #undo(entry) {
    const { workspaceRegistry: registry } = this.ctx
    const archived = entry.uses.flatMap(use => use.archived).filter(id => registry.archivedSessionIds.includes(id))
    for (const id of archived) await this.#bring(() => registry.unarchiveSession(id))
    await this.stored.change(entries => entries.filter(({ id }) => id !== entry.id)).catch(() => {})
  }

  /** The folder is gone. Else DSH would make an empty one there for the next thread. @param {Entry} entry */
  async #forget(entry) {
    const { workspaceRegistry: registry } = this.ctx
    for (const use of entry.uses) {
      try {
        const project = registry.get(use.id)
        if (project === undefined) continue
        const { resources } = registry.environments.require(project.defaultEnvironmentId)
        const others = resources.filter((/** @type {any} */ resource) => resource.path !== entry.path)
        // Somebody can have given it another folder meanwhile.
        if (others.length === resources.length) continue
        if (others.length > 0) await registry.environments.setResources(project.defaultEnvironmentId, others)
        else {
          // Or started a thread, and that one comes back with the others.
          const added = project.sessionIds.filter((/** @type {string} */ id) => !use.threads.includes(id))
          const archived = await registry.archiveAllSessions(use.id).catch(() => []) ?? []
          if (added.length + archived.length > 0) {
            use.threads = [...added, ...use.threads]
            use.archived = [...use.archived, ...archived]
            await this.#write(entry)
          }
          await registry.delete(use.id)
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
    const outcome = { done: [], failed: [], bytes: 0, freed: 0, kept: [] }
    const entries = await this.removed()
    for (const id of ids) {
      const entry = entries.find(entry => entry.id === id)
      try {
        if (entry === undefined) throw squeakyError('missing', 'This project is not remembered any more')
        await this.#restoreOne(entry)
        outcome.done.push({ id, title: entry.title })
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

  /** Finish with what somebody put back in Finder. */
  async returned() {
    for (const { id, path, inode, byHand } of await this.removed()) {
      // It is the same folder, or somebody was told to do this.
      if ((byHand === true || inode !== null) && await exists(path, byHand === true ? null : inode) === true) await this.restore([id])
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

  /** Whether DSH still has a project of which the folder is gone. @param {Entry} entry */
  async #lingers({ uses, path }) {
    const { workspaceRegistry: registry } = this.ctx
    const has = uses.some(({ id }) => {
      const project = registry.get(id)
      return project !== undefined && registry.environments.require(project.defaultEnvironmentId).resources.some((/** @type {any} */ resource) => resource.path === path)
    })
    return has && await isTaken(path)
  }

  /** Finish or undo what the last Host could not. */
  async recover() {
    const entries = await this.stored.get()
    // Another DSH may be at it right now, but nothing goes on from before this computer was started.
    const left = entries.filter(({ done, at, by }) => !done && (at < bootedAt() || by === process.pid || !runs(by)))
    if (left.length > 0) await pause(FAREWELL_MS)
    for (const entry of entries) {
      if (this.busy.has(entry.path)) continue
      try {
        if (entry.done) {
          if (await this.#lingers(entry)) await this.#forget(entry)
        } else if (!left.includes(entry)) continue
        else if (await isTaken(entry.path)) await this.#finish(entry, await this.#outcome(entry.id))
        // Without its disk nobody can tell.
        else if (await missingDisk(entry.path) === null) await this.#undo(entry)
      } catch (error) {
        this.log(`cannot tell yet what became of a project: ${messageOf(error)}`)
      }
    }
  }

  /**
   * @param {string} id
   * @param {'clear' | 'discard'} method - caches, or throwaway files.
   * @param {string[]} [names]
   * @returns {Promise<import('../client/types.ts').Cleared>}
   */
  async tidy(id, method, names) {
    const folder = await this.projects.folder(id)
    if (folder === undefined) throw squeakyError('missing', 'This project is not in the list any more')
    if (this.busy.has(folder.path)) throw squeakyError('busy', 'Squeaky')
    this.busy.set(folder.path, 'clearing')
    try {
      await this.#idle(folder)
      const cleared = await this.core.request(method, { ...await this.about(folder.path), ...names && { names } })
      this.checks.note(folder.path, undefined)
      return cleared
    } finally {
      this.busy.delete(folder.path)
      // Nobody asked for the others.
      if (this.checks.report(folder.path) !== undefined) this.checks.check([folder.path], { quick: method === 'discard' }).catch(() => {})
    }
  }
}

/** @param {import('./projects.js').Folder} folder */
const threadsOf = folder => new Set([...folder.threads.map(thread => thread.id), ...folder.uses.flatMap(use => use.threads)])
