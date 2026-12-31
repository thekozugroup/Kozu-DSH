// @ts-check
/**
 * Keeps temporary files temporary. Each thread gets a folder of its own for
 * them, which goes away with the thread. What a thread writes elsewhere is
 * noted, and can go to the Trash when the thread is archived.
 *
 * Subagents and side conversations share the folder of the thread they belong to.
 */
import { realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { messageOf } from './failure.js'
import { Latest, within } from './latest.js'
import { hash, holds } from './projects.js'
import { isRecord, list, Stored } from './store.js'

/** Archiving a thread by mistake should not cost its files at once. */
const GRACE_MS = 600_000
/** A new thread that nobody has written in is not stored yet, and another DSH may have it. */
const UNKNOWN_MS = 86_400_000
/** The latest files of the latest threads are noted. */
const NOTED = { files: 200, threads: 200 }
/** What went to the Trash is remembered for a while. */
const MOVED = { names: 50, ms: 30 * 86_400_000 }
/** Looking through the folders each time the page asks would be too much work. */
const USAGE_MS = 15_000
/** DSH waits with a thread for its folder. Without one it works as well. */
const PATIENCE_MS = 1000

/** @typedef {{ path: string, bytes: number, changedAt: number }} Stray - a file as the thread left it. */
/** @typedef {{ at: number, strays: Stray[], made: string[] }} Notes - `strays`: files in the system's folder for temporary files. `made`: those in a project. `at`: when one was noted last. */

/** Where the folders of threads are. No other user can write there, and no other DSH uses it. */
export function scratchFolder() {
  // Short, because the path of a Unix socket in it may not be longer than about 100 characters.
  return join(realpathSync(tmpdir()), `squeaky-${hash(`${process.getuid?.() ?? 0}\0${dshHomePath()}`, 6)}`)
}

export class ThreadFolders {
  /** Folders that are there. @type {Set<string>} */
  #ready = new Set()
  /** Those that the engine was asked for. @type {Map<string, Promise<unknown>>} */
  #making = new Map()
  /** What Linux was told to let a thread write to. @type {Map<string, { folder: string, dispose: () => void }>} */
  #grants = new Map()
  /** Threads whose files go soon. @type {Map<string, NodeJS.Timeout>} */
  #leaving = new Map()
  #closed = false

  /**
   * @param {any} ctx - with DSH's `agents`, `sessions`, `shellEnv`, `systemPrompt` and `sandboxPolicy`.
   * @param {object} options
   * @param {import('./core.js').Core} options.core
   * @param {string} options.base - from `scratchFolder`.
   * @param {string} options.folder - where Squeaky keeps its files.
   * @param {() => boolean} options.on - whether threads get a folder.
   * @param {() => boolean} options.clears - whether files that a thread made elsewhere go to the Trash after it.
   * @param {() => Promise<Set<string>>} options.archived - the threads that are archived, also for another DSH.
   * @param {(made: string[]) => Promise<string[]>} options.discard - moves those that look like throwaway files out of the projects, and tells which.
   * @param {(text: string) => void} options.log
   */
  constructor(ctx, { core, base, folder, on, clears, archived, discard, log }) {
    this.ctx = ctx
    this.core = core
    this.base = base
    this.on = on
    this.clears = clears
    this.archived = archived
    this.discard = discard
    this.log = log
    this.notes = new Stored(`${folder}/files.json`, value => /** @type {Record<string, Notes>} */ (
      Object.fromEntries(Object.entries(isRecord(value) ? value : {}).map(([id, notes]) => [id, { at: notes?.at ?? 0, strays: list(notes?.strays).filter(isRecord), made: list(notes?.made).filter(path => typeof path === 'string') }]))))
    /** What went to the Trash, the latest first. */
    this.moved = new Stored(`${folder}/moved.json`, value => /** @type {{ at: number, name: string }[]} */ (list(value).filter(isRecord)))
    /** What threads have in their folders. */
    this.usage = new Latest(async () => {
      /** @type {{ bytes: number, files: number }[]} */
      const held = (await core.request('scratch.list')).filter((/** @type {any} */ { files }) => files > 0)
      return { threads: held.length, bytes: held.reduce((sum, { bytes }) => sum + bytes, 0) }
    }, USAGE_MS)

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
      await this.#make(folder, name)
      if (!this.#ready.has(folder)) return
    }
    // There the sandbox gives each command an empty /tmp. A Mac lets threads write to the real one.
    const { id } = session.header
    if (process.platform === 'linux' && this.#grants.get(id)?.folder !== folder) {
      this.#revoke(id)
      this.#grants.set(id, { folder, dispose: this.ctx.sandboxPolicy.registerWritableRoot(session, folder) })
    }
  }

  /**
   * Nobody waits long for this, and nobody waits again for a request that is still on its way.
   * @param {string} folder
   * @param {string} name
   */
  async #make(folder, name) {
    if (!this.#making.has(folder)) {
      const made = this.core.request('scratch.open', { names: [name] })
        .then(() => { this.#ready.add(folder) })
        .finally(() => { this.#making.delete(folder) })
      this.#making.set(folder, within(made, PATIENCE_MS))
    }
    await this.#making.get(folder)
  }

  /** @param {string} id */
  #revoke(id) {
    this.#grants.get(id)?.dispose()
    this.#grants.delete(id)
  }

  /**
   * Note the files that a thread creates with DSH's own tools: those outside
   * its folder but in the one for temporary files, and those in a project.
   * Always, so that turning this on also helps threads that are at work.
   * @param {any} call
   * @param {any} result
   */
  async #note(call, result) {
    const session = call.agent?.session
    if (this.#closed || session === undefined || call.host !== undefined) return
    const paths = created(call.name, result)
    if (paths.length === 0) return
    const at = this.ctx.get('workingDirectory')?.get(session) ?? session.header.cwd
    const temporary = await Promise.all([tmpdir(), '/tmp'].map(path => realpath(path).catch(() => path)))
    /** @type {Notes} */
    const found = { at: Date.now(), strays: [], made: [] }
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
      const { [root]: { strays, made } = { strays: [], made: [] }, ...others } = all
      return Object.fromEntries([...Object.entries(others).slice(1 - NOTED.threads), [root, {
        at: found.at,
        strays: [...strays.filter(old => !found.strays.some(({ path }) => path === old.path)), ...found.strays].slice(-NOTED.files),
        made: [...new Set([...made, ...found.made])].slice(-NOTED.files),
      }]])
    })
  }

  /**
   * The files of a thread go soon, unless somebody brings it back.
   * @param {string} id
   * @param {{ wait?: number, deleted?: boolean }} [how] - `deleted`: the thread is gone for good.
   */
  leave(id, { wait = GRACE_MS, deleted = false } = {}) {
    if (this.#closed) return
    clearTimeout(this.#leaving.get(id))
    const timer = setTimeout(() => { this.#remove(id, deleted).catch((error) => { this.log(`cannot delete the temporary files of a thread: ${messageOf(error)}`) }) }, wait)
    timer.unref()
    this.#leaving.set(id, timer)
  }

  /** @param {string} id */
  stay(id) {
    clearTimeout(this.#leaving.get(id))
    this.#leaving.delete(id)
  }

  /** @param {string} id @param {boolean} deleted */
  async #remove(id, deleted) {
    this.#leaving.delete(id)
    // Somebody can have brought it back in another DSH.
    if (!deleted && !(await this.archived()).has(id)) return
    const name = hash(id, 12)
    const folder = join(this.base, name)
    // First, because a folder that is allowed but missing makes every command of the thread fail.
    for (const [thread, grant] of this.#grants) if (grant.folder === folder) this.#revoke(thread)
    this.#ready.delete(folder)
    await this.core.request('scratch.close', { names: [name] })
    this.usage.forget()
    await this.#clear(id)
  }

  /** The files that a thread made elsewhere go to the Trash, if somebody wants that. @param {string} id */
  async #clear(id) {
    const { strays, made } = (await this.notes.get())[id] ?? { strays: [], made: [] }
    if (this.clears()) {
      /** @type {string[]} */
      const paths = []
      if (strays.length > 0) paths.push(...(await this.core.request('strays', { files: strays, roots: [tmpdir(), '/tmp'] })).paths)
      if (made.length > 0) paths.push(...await this.discard(made))
      const at = Date.now()
      if (paths.length > 0) await this.moved.change(moved => [...paths.map(path => ({ at, name: basename(path) })), ...moved].slice(0, MOVED.names))
    }
    if (strays.length + made.length > 0) await this.notes.change(({ [id]: _, ...others }) => others)
  }

  /** What went to the Trash lately. @returns {Promise<{ at: number, names: string[] } | null>} */
  async lately() {
    const moved = (await this.moved.get()).filter(({ at }) => Date.now() - at < MOVED.ms)
    return moved[0] === undefined ? null : { at: moved[0].at, names: moved.map(({ name }) => name) }
  }

  /**
   * Remove what is left of threads that are archived or gone.
   * @param {Iterable<{ id: string, archivedAt: number | null }>} threads - all that DSH knows.
   * @param {boolean} [all] - also the folders of every other thread that nothing runs in.
   */
  async sweep(threads, all = false) {
    const now = Date.now()
    const archived = await this.archived()
    const every = [...threads]
    /** For how long the files of a thread still stay, if it is archived. */
    const rest = (/** @type {{ id: string, archivedAt: number | null }} */ { id, archivedAt }) => (
      archivedAt === null || !archived.has(id) ? Infinity : Math.min(archivedAt + GRACE_MS - now, GRACE_MS))
    const ended = (/** @type {{ id: string, archivedAt: number | null }} */ thread) => rest(thread) <= 0
    // DSH was closed before their time had come.
    for (const thread of every) if (!ended(thread) && rest(thread) < Infinity && !this.#leaving.has(thread.id)) this.leave(thread.id, { wait: rest(thread) })
    const byId = new Map(every.map(thread => [thread.id, thread]))
    for (const [id, { at }] of Object.entries(await this.notes.get())) {
      const thread = byId.get(id)
      if (thread === undefined ? now - at > UNKNOWN_MS : ended(thread)) await this.#clear(id).catch((error) => { this.log(`cannot clear what a thread left: ${messageOf(error)}`) })
    }
    const known = new Map(every.map(thread => [hash(thread.id, 12), thread]))
    /** @type {string[]} */
    const names = []
    for (const { name, changedAt } of await this.core.request('scratch.list')) {
      const thread = known.get(name)
      if (thread === undefined ? now - changedAt > UNKNOWN_MS : ended(thread) || all && !await this.#isUsed(thread.id, now - changedAt)) names.push(name)
    }
    if (names.length === 0) return { count: 0, bytes: 0 }
    const gone = new Set(names.map(name => join(this.base, name)))
    for (const [thread, grant] of this.#grants) if (gone.has(grant.folder)) this.#revoke(thread)
    for (const folder of gone) this.#ready.delete(folder)
    const closed = await this.core.request('scratch.close', { names })
    this.usage.forget()
    return closed
  }

  /** Whether something of a thread is running, also in the background or in a subagent. @param {string} id @param {number} idleMs - since its files were changed. */
  async #isUsed(id, idleMs) {
    // It may be open in another DSH, where nobody can see whether it works.
    if (this.ctx.sessions.get(id) === undefined && idleMs < GRACE_MS) return true
    if (this.ctx.agents.list().some((/** @type {any} */ { status, session }) => status === 'running' && this.rootOf(session) === id)) return true
    return (await this.ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))).length > 0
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
