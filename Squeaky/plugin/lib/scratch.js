// @ts-check
/**
 * Keeps temporary files temporary. Each thread gets a folder of its own for
 * them, which goes away with the thread. What a thread writes elsewhere in the
 * system's folder for temporary files is noted, and goes with it as well.
 *
 * Subagents and side conversations share the folder of the thread they belong to.
 */
import { realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { messageOf } from './failure.js'
import { hash, holds } from './projects.js'
import { isRecord, list, Stored } from './store.js'

/** Archiving a thread by mistake should not cost its files at once. */
const GRACE_MS = 600_000
/** A new thread that nobody has written in is not stored yet, and another DSH may have it. */
const UNKNOWN_MS = 86_400_000
/** More files than this are not noted for one thread. */
const NOTED = 500
/** Looking through the folders each time the page asks would be too much work. */
const USAGE_MS = 15_000

/** @typedef {{ path: string, bytes: number, changedAt: number }} Stray - a file as the thread left it. */
/** @typedef {{ strays: Stray[], made: string[] }} Notes - `made`: files the thread created in a project. */

/** Where the folders of threads are. No other user can write there, and no other DSH uses it. */
export function scratchFolder() {
  // Short, because the path of a Unix socket in it may not be longer than about 100 characters.
  return join(realpathSync(tmpdir()), `squeaky-${hash(`${process.getuid?.() ?? 0}\0${dshHomePath()}`, 6)}`)
}

export class ThreadFolders {
  /** Folders that are there. @type {Set<string>} */
  #ready = new Set()
  /** What Linux was told to let a thread write to. @type {Map<string, { folder: string, dispose: () => void }>} */
  #grants = new Map()
  /** Threads whose files go soon. @type {Map<string, NodeJS.Timeout>} */
  #leaving = new Map()
  #closed = false
  /** @type {{ at: number, threads: number, bytes: number } | undefined} */
  #usage

  /**
   * @param {any} ctx - with DSH's `agents`, `sessions`, `shellEnv`, `systemPrompt` and `sandboxPolicy`.
   * @param {object} options
   * @param {import('./core.js').Core} options.core
   * @param {string} options.base - from `scratchFolder`.
   * @param {string} options.folder - where Squeaky keeps its files.
   * @param {() => boolean} options.on - whether threads get a folder.
   * @param {(id: string, made: string[]) => Promise<void>} options.leaving - called before the files of a thread go.
   * @param {(text: string) => void} options.log
   */
  constructor(ctx, { core, base, folder, on, leaving, log }) {
    this.ctx = ctx
    this.core = core
    this.base = base
    this.on = on
    this.leaving = leaving
    this.log = log
    this.notes = new Stored(`${folder}/files.json`, value => /** @type {Record<string, Notes>} */ (
      Object.fromEntries(Object.entries(isRecord(value) ? value : {}).map(([id, notes]) => [id, { strays: list(notes?.strays), made: list(notes?.made) }]))))

    // DSH waits for this one, and a failure in it would keep the thread from starting.
    ctx.on('agent/created', async (/** @type {any} */ { agent }) => {
      await this.#prepare(agent.session).catch((error) => { log(`a thread has no folder for temporary files: ${messageOf(error)}`) })
    })
    // The system or a person may have emptied the folder since. A failure in here would fail the call.
    ctx.on('tools/pre-execute', async (/** @type {any} */ call, /** @type {() => Promise<unknown>} */ next) => {
      if (call.agent !== undefined && call.host === undefined) await this.#prepare(call.agent.session).catch(() => {})
      return await next()
    })
    ctx.on('tools/result', (/** @type {any} */ call, /** @type {any} */ result) => {
      this.#note(call, result).catch(() => {})
    })
    ctx.on('agent/disposed', (/** @type {any} */ { agent }) => { this.#revoke(agent.session.header.id) })

    ctx.shellEnv.register({
      name: 'squeaky',
      variables: { DSH_SQUEAKY_SCRATCH: { description: 'Folder for temporary files of this conversation. It is deleted automatically.' } },
      resolve: (/** @type {any} */ call) => {
        const folder = call.host === undefined ? this.folderOf(call.agent?.session) : undefined
        return folder === undefined ? {} : { DSH_SQUEAKY_SCRATCH: folder }
      },
    })
    ctx.systemPrompt.context({
      name: 'squeaky:scratch-folder',
      order: ctx.systemPrompt.getContextOrder('OTHER_DIRECTORIES') + 1,
      interpolate: false,
      text: (/** @type {any} */ { agent }) => this.#text(agent?.session),
    })
  }

  /** The thread whose folder this one uses. @param {any} session @returns {string} */
  rootOf(session) {
    let at = session
    for (let step = 0; step < 32; step++) {
      const { origin, parentSession } = at.header
      if (parentSession === undefined || origin !== 'subagent' && origin !== 'side') break
      const parent = this.ctx.sessions.get(parentSession)
      if (parent === undefined) return parentSession
      at = parent
    }
    return at.header.id
  }

  /** @param {any} session */
  folderOf(session) {
    if (session === undefined || !this.on()) return undefined
    const folder = join(this.base, hash(this.rootOf(session), 12))
    return this.#ready.has(folder) ? folder : undefined
  }

  /** @param {any} session */
  #text(session) {
    const folder = this.folderOf(session)
    if (folder === undefined || this.ctx.sandboxPolicy.resolve({ session }).mode === 'read-only') return ''
    // A thread that works on another computer cannot reach this folder.
    if (process.env.INSIDE_DSH_REMOTE === 'yes' || this.ctx.get('workingDirectory')?.host(session) !== undefined) return ''
    return `Folder for temporary files of this conversation: ${JSON.stringify(folder)}. Put temporary files, notes to yourself and scripts you only need once there, by this exact path, and not in the project. It is deleted after the conversation is archived or deleted.`
  }

  /** Make the folder of a thread, if it is not there. @param {any} session */
  async #prepare(session) {
    if (this.#closed || !this.on()) return
    const name = hash(this.rootOf(session), 12)
    const folder = join(this.base, name)
    const there = this.#ready.has(folder) && await lstat(folder).then(about => about.isDirectory(), () => false)
    if (!there) {
      this.#ready.delete(folder)
      const [made] = await this.core.request('scratch.open', { names: [name] })
      this.#ready.add(made)
    }
    // There the sandbox gives each command an empty /tmp. A Mac lets threads write to the real one.
    const { id } = session.header
    if (process.platform === 'linux' && this.#grants.get(id)?.folder !== folder) {
      this.#revoke(id)
      this.#grants.set(id, { folder, dispose: this.ctx.sandboxPolicy.registerWritableRoot(session, folder) })
    }
  }

  /** @param {string} id */
  #revoke(id) {
    this.#grants.get(id)?.dispose()
    this.#grants.delete(id)
  }

  /**
   * Note the files that a thread creates with DSH's own tools: those outside
   * its folder but in the one for temporary files, and those in a project.
   * @param {any} call
   * @param {any} result
   */
  async #note(call, result) {
    const session = call.agent?.session
    if (this.#closed || !this.on() || session === undefined || call.host !== undefined) return
    const paths = created(call.name, result)
    if (paths.length === 0) return
    const at = this.ctx.get('workingDirectory')?.get(session) ?? session.header.cwd
    const temporary = await Promise.all([tmpdir(), '/tmp'].map(path => realpath(path).catch(() => path)))
    /** @type {Notes} */
    const found = { strays: [], made: [] }
    for (const path of paths) {
      const full = await realpath(path).catch(() => path)
      const about = await lstat(full).catch(() => undefined)
      if (about?.isFile() !== true || holds(this.base, full)) continue
      if (at !== undefined && holds(at, full)) found.made.push(full)
      else if (temporary.some(folder => holds(folder, full))) found.strays.push({ path: full, bytes: about.size, changedAt: Math.floor(about.mtimeMs) })
    }
    if (found.strays.length + found.made.length === 0) return
    const root = this.rootOf(session)
    await this.notes.change((all) => {
      const { strays, made } = all[root] ?? { strays: [], made: [] }
      return { ...all, [root]: {
        strays: [...strays.filter(old => !found.strays.some(({ path }) => path === old.path)), ...found.strays].slice(-NOTED),
        made: [...new Set([...made, ...found.made])].slice(-NOTED),
      } }
    })
  }

  /** The files of a thread go soon, unless somebody brings it back. @param {string} id @param {number} [wait] */
  leave(id, wait = GRACE_MS) {
    if (this.#closed) return
    clearTimeout(this.#leaving.get(id))
    const timer = setTimeout(() => { this.#remove(id).catch((error) => { this.log(`cannot delete the temporary files of a thread: ${messageOf(error)}`) }) }, wait)
    timer.unref()
    this.#leaving.set(id, timer)
  }

  /** @param {string} id */
  stay(id) {
    clearTimeout(this.#leaving.get(id))
    this.#leaving.delete(id)
  }

  /** @param {string} id */
  async #remove(id) {
    this.#leaving.delete(id)
    const name = hash(id, 12)
    const folder = join(this.base, name)
    // First, because a folder that is allowed but missing makes every command of the thread fail.
    for (const [thread, grant] of this.#grants) if (grant.folder === folder) this.#revoke(thread)
    this.#ready.delete(folder)
    await this.core.request('scratch.close', { names: [name] })
    const notes = (await this.notes.get())[id]
    if (notes !== undefined) {
      if (notes.strays.length > 0) await this.core.request('strays', { files: notes.strays, roots: [tmpdir(), '/tmp'] })
      if (notes.made.length > 0) await this.leaving(id, notes.made)
      await this.notes.change(({ [id]: _, ...others }) => others)
    }
    this.#usage = undefined
  }

  /** What threads have in their folders. @returns {Promise<{ threads: number, bytes: number }>} */
  async usage() {
    if (this.#usage === undefined || Date.now() - this.#usage.at > USAGE_MS) {
      /** @type {{ bytes: number, files: number }[]} */
      const held = (await this.core.request('scratch.list')).filter((/** @type {any} */ { files }) => files > 0)
      this.#usage = { at: Date.now(), threads: held.length, bytes: held.reduce((sum, { bytes }) => sum + bytes, 0) }
    }
    const { threads, bytes } = this.#usage
    return { threads, bytes }
  }

  /**
   * Remove what is left of threads that are archived or gone.
   * @param {Iterable<{ id: string, archivedAt: number | null }>} threads - all that DSH knows.
   * @param {boolean} [all] - also the folders of threads that nobody works in right now.
   */
  async sweep(threads, all = false) {
    const known = new Map([...threads].map(thread => [hash(thread.id, 12), thread]))
    const now = Date.now()
    /** @type {string[]} */
    const names = []
    for (const { name, changedAt } of await this.core.request('scratch.list')) {
      const thread = known.get(name)
      if (thread === undefined ? now - changedAt > UNKNOWN_MS : all ? this.ctx.agents.get(thread.id)?.status !== 'running' : thread.archivedAt !== null && now - thread.archivedAt > GRACE_MS) names.push(name)
    }
    if (names.length === 0) return { count: 0, bytes: 0 }
    const gone = new Set(names.map(name => join(this.base, name)))
    for (const [thread, grant] of this.#grants) if (gone.has(grant.folder)) this.#revoke(thread)
    for (const folder of gone) this.#ready.delete(folder)
    this.#usage = undefined
    return this.core.request('scratch.close', { names })
  }

  close() {
    this.#closed = true
    for (const timer of this.#leaving.values()) clearTimeout(timer)
    for (const id of [...this.#grants.keys()]) this.#revoke(id)
  }
}

/**
 * The files that one call of DSH's file tools created. Files from shell commands leave no trace in DSH.
 * @param {string} tool
 * @param {any} result
 * @returns {string[]} full paths.
 */
export function created(tool, result) {
  if (result?.isError === true || !isRecord(result?.value)) return []
  const { operation, path, operations } = result.value
  if (tool === 'write') return operation === 'create' && typeof path === 'string' ? [path] : []
  if (tool !== 'apply_patch') return []
  return list(operations).flatMap(({ kind, status, changes }) => (
    kind === 'add' && status === 'completed' ? list(changes).filter(({ before }) => before === null).map(change => change.path) : []))
}
