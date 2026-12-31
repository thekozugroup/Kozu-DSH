// A DSH with projects and threads, and an engine that answers what the test says.
import { at, write } from './setup.js'

const named = (name, message) => Object.assign(new Error(message), { name })
export const refusal = (code, message = '') => Object.assign(new Error(message), { code })
/** DSH writes what it changes to the disk first, so nothing is done at once. */
const later = change => async (...params) => { await new Promise((resolve) => { setImmediate(resolve) }); return change(...params) }

export class Engine {
  calls = []
  /** By method: a value, or a function of the parameters. */
  answers = {
    about: { version: '0.1.0', git: true },
    'scratch.list': [], 'scratch.close': ({ names }) => ({ count: names.length, bytes: names.length * 10 }), 'scratch.open': ({ names }) => names.map(name => `${this.base}/${name}`),
    strays: { paths: [], bytes: 0 }, leftovers: { count: 0, bytes: 0 }, restore: null, outcome: null,
    check: params => report(params.path, { quick: params.quick === true }),
    remove: ({ path }) => ({ trash: `/trash/${path.split('/').at(-1)}`, inode: '7', freed: 5, trashed: 100, at: 77, report: report(path) }),
    clear: { bytes: 9, gone: ['node_modules'], kept: [] }, discard: { bytes: 1, gone: ['tmp_x.py'], kept: [] },
  }

  async request(method, params = {}) {
    this.calls.push([method, params])
    const answer = this.answers[method]
    return structuredClone(await (typeof answer === 'function' ? answer(params) : answer))
  }

  /** What it was asked with a method. */
  asked(method) { return this.calls.filter(([name]) => name === method).map(([, params]) => params) }
}

/** What the engine says about a project that is backed up. */
export const report = (path, more) => ({
  path, state: 'backedUp', reasons: [], partOf: null, checkoutOf: null, branch: 'main', commit: { id: 'c1', at: 1, subject: 'Start' }, push: { id: 'c1', at: 1 },
  server: { host: 'github.com', project: 'alex/a', address: 'https://github.com/alex/a.git', branch: 'main', id: 'c1', match: 'same', ahead: 0, behind: 0 }, hosts: ['github.com'],
  private: [], exposed: [], onlyHere: [], onlyHereCount: 0, tags: [], traces: { count: 0, bytes: 0, names: [] }, snapshots: { count: 0, bytes: 0, names: [] }, scratch: [], caches: [], bytes: 100, partial: false, changedAt: 1, syncedBy: null, disks: [],
  stays: null, seen: `seen:${path}`, asked: true, askedAt: Date.now(), quick: false, checkedAt: Date.now(), answers: [{ url: 'u', at: Date.now() }], ...more,
})

export class Dsh {
  /** What was changed in DSH, in order. */
  changes = []
  warnings = []
  /** How often somebody asked for all threads. */
  listed = 0
  /** Threads that work right now. */
  active = new Set()
  open = new Map()
  agents = new Map()
  tasks = []
  settings = {}
  channels = {}
  #listeners = new Map()
  #disposers = []
  #projects = []
  #places = new Map()
  #threads = []
  #archived = []

  constructor(services = {}) {
    const dsh = this
    this.engine = squeakyTest.engine = new Engine()
    const { base } = services
    this.engine.base = base ?? at('scratch')
    this.workspaceRegistry = {
      get archivedSessionIds() { return [...dsh.#archived] },
      list: () => [...this.#projects],
      get: id => this.#projects.find(project => project.id === id),
      environments: {
        require: id => ({ resources: this.#places.get(id).map(path => ({ kind: 'dir', path })) }),
        setResources: later((id, resources) => { this.#places.set(id, resources.map(({ path }) => path)); this.#changed('folders', id, ...this.#places.get(id)) }),
      },
      create: later((path, title) => {
        const there = this.#projects.find(({ defaultEnvironmentId }) => this.#places.get(defaultEnvironmentId)[0] === path)
        if (there !== undefined) return there
        const project = this.project(title, path)
        this.#changed('create', path, title)
        return project
      }),
      delete: later((id) => { this.#projects = this.#projects.filter(project => project.id !== id); this.#changed('delete', id) }),
      archiveSession: later((id) => { this.#refuseWork([id]); this.#setArchived([...this.#archived, id]); this.#changed('archive', id); this.emit('workspace/session-archived', { sessionId: id }) }),
      unarchiveSession: later((id) => { this.emit('workspace/session-unarchiving', { sessionId: id }); this.#setArchived(this.#archived.filter(other => other !== id)); this.#changed('unarchive', id) }),
      archiveAllSessions: later((id) => {
        const members = this.workspaceRegistry.get(id)?.sessionIds.filter(member => !this.#archived.includes(member))
        if (members === undefined || members.length === 0) return members
        this.#refuseWork(members)
        this.#setArchived([...this.#archived, ...members])
        this.#changed('archiveAll', id)
        for (const sessionId of members) this.emit('workspace/session-archived', { sessionId })
        return members
      }),
      deleteSession: later((id) => {
        if (!this.#threads.some(thread => thread.sessionId === id)) throw named('WorkspaceUnknownSessionError', 'unknown')
        this.#threads = this.#threads.filter(thread => thread.sessionId !== id)
        this.#setArchived(this.#archived.filter(other => other !== id))
        this.#changed('deleteThread', id)
        this.emit('workspace/session-deleted', { sessionIds: [id] })
        return [id]
      }),
    }
    this.sessionController = { list: async () => { this.listed++; return { items: structuredClone(this.#threads) } } }
    this.sessions = { get: id => this.open.get(id) }
    this.agentService = { get: id => this.agents.get(id), list: () => [...this.agents.values()] }
    this.services = { agents: this.agentService, sessionController: this.sessionController, sessions: this.sessions, workspaceRegistry: this.workspaceRegistry, schedule: { catalog: async () => this.tasks }, ...services }
    this.ctx = this.#context()
  }

  #context() {
    const ctx = {
      ...this.services,
      fiber: {},
      logger: { warn: (text) => { this.warnings.push(text) } },
      get: name => this.services[name],
      on: (name, listener) => { this.#listeners.set(name, [...this.#listeners.get(name) ?? [], listener]); return () => {} },
      emit: (name, ...args) => { this.emit(name, ...args) },
      effect: (start) => { this.#disposers.push(start()) },
      inject: (names, apply) => { if (names.every(name => this.services[name] != null)) apply(ctx) },
      waterfall: async (name, { sessionId }, next) => name === 'workspace/session-activity' && this.active.has(sessionId) ? [{ kind: 'turn' }] : next(),
    }
    return ctx
  }

  #refuseWork(ids) { if (ids.some(id => this.active.has(id))) throw named('WorkspaceActiveSessionsError', 'busy') }
  #setArchived(ids) {
    this.#archived = ids
    write(at('storages', 'workspace.json'), { global: { archivedSessionIds: ids } })
  }
  #changed(...what) {
    this.changes.push(what.join(' '))
    this.emit('domain/changed', { domain: 'workspace' })
  }

  emit(name, ...args) { return (this.#listeners.get(name) ?? []).map(listener => listener(...args)) }

  project(title, ...folders) {
    const id = `p-${title}`
    this.#places.set(`e-${title}`, folders)
    const project = { id, title, defaultEnvironmentId: `e-${title}`, sessionIds: [], createdAt: '1970-01-01T00:00:01.000Z', attachSession: later((thread) => { project.sessionIds.unshift(thread); this.changes.push(`attach ${thread}`) }) }
    this.#projects.unshift(project)
    return project
  }

  /** A thread in a folder, listed in the project that has this folder. */
  thread(id, folder, { usedAt = 1000, archived = false, listed = true, ...more } = {}) {
    const item = { sessionId: id, cwd: folder, updatedAt: usedAt, blank: false, projections: { values: { title: id } }, ...more }
    this.#threads.push(item)
    const project = this.#projects.find(({ defaultEnvironmentId }) => this.#places.get(defaultEnvironmentId).includes(folder))
    if (listed) project?.sessionIds.push(id)
    if (archived) this.#setArchived([...this.#archived, id])
    this.emit('api-session/added', structuredClone(item))
  }

  get titles() { return this.#projects.map(({ title }) => title) }
  get archived() { return [...this.#archived] }
  dispose() { return Promise.all(this.#disposers.splice(0).map(dispose => dispose?.())) }
  /** Close it, so that it can be started again with what it has on the disk. */
  async close() {
    await this.dispose()
    this.#listeners.clear()
    this.open.clear()
    this.agents.clear()
    this.active.clear()
  }
}
