/** Stand-ins for a device and for DSH's own API, without any process or network. */
import { Feed } from '../lib/feed.js'
import { LinkLost } from '../lib/failure.js'
import { Federation } from '../lib/federation.js'

const DAY = '2026-12-27T00:00:00.000Z'

export const settled = () => new Promise(resolve => setTimeout(resolve, 5))

/** A session as `session/list` reports it. */
export const summary = (sessionId, updatedAt = 1, more = {}) =>
  ({ sessionId, updatedAt, running: false, agentAvailable: true, blank: false, ...more })

/** A workspace as `workspace/follow` reports it. */
export const workspace = (workspaceId, path, sessionIds = []) =>
  ({ workspaceId, defaultEnvironmentId: `folders of ${workspaceId}`, path, title: workspaceId, sessionIds })

/** The folders of a workspace, the main one first. */
export const environment = ({ defaultEnvironmentId, path }, ...more) =>
  ({ environmentId: defaultEnvironmentId, resources: [path, ...more].map(folder => ({ kind: 'dir', path: folder })), createdAt: DAY, updatedAt: DAY })

/** What `workspace/follow` says at first. */
export const lists = items => ({ items, environments: items.map(item => environment(item)), archivedSessionIds: [], pinnedSessionIds: [] })

/** One DSH: what it answers to calls, and the streams it keeps open. */
class Host {
  /** Every call it got. @type {[string, any][]} */
  calls = []
  /** @type {Record<string, (args: any) => unknown>} */
  answers = {}
  /** The newest stream of each endpoint. @type {Map<string, Feed<any>>} */
  streams = new Map()
  /** @type {Set<Feed<any>>} */
  opened = new Set()

  constructor({ sessions = [], workspaces = [] } = {}) {
    this.sessions = sessions
    this.workspaces = workspaces
    this.answers['session/list'] = () => ({ items: this.sessions })
    this.first = {
      '$events': () => ({ type: 'ready', clientId: `${this.id ?? 'here'}-client` }),
      'workspace/follow': () => ({ type: 'baseline', value: lists(this.workspaces) }),
      'session/control': () => ({ type: 'baseline', value: { projections: {} } }),
      'sessionStatus/follow': () => ({ type: 'baseline', items: [] }),
    }
  }

  async call(endpoint, payload) {
    this.calls.push([endpoint, payload.args])
    const answer = this.answers[endpoint]
    if (answer === undefined) return { ok: false, error: { code: 'gateway/unknown', message: endpoint, details: {} } }
    const value = await answer(payload.args)
    return value?.refused === undefined ? { ok: true, value } : { ok: false, error: { code: value.refused, message: endpoint, details: {} } }
  }

  async open(endpoint, _payload, { signal }) {
    const feed = new Feed()
    this.streams.set(endpoint, feed)
    this.opened.add(feed)
    const first = this.first[endpoint]?.()
    if (first !== undefined) feed.push(first)
    return feed.read(signal)
  }

  /** The calls of one endpoint. */
  asked(endpoint) {
    return this.calls.filter(([name]) => name === endpoint).map(([, args]) => args)
  }
}

export class FakeDevice extends Host {
  online = true
  linked = true

  constructor(id, content) {
    super(content)
    this.id = id
    this.info = { id, name: id.toUpperCase(), projectsRoot: `/${id}`, host: { state: 'ready' }, hostGeneration: 1 }
  }

  async open(endpoint, payload, options) {
    if (!this.online) throw new LinkLost()
    return super.open(endpoint, payload, options)
  }

  /** Break the connection, as a device that went to sleep does. */
  leave(federation) {
    this.online = this.linked = false
    for (const feed of this.opened) feed.fail(new LinkLost())
    federation.update(this)
  }

  return(federation) {
    this.online = this.linked = true
    this.info = { ...this.info, hostGeneration: this.info.hostGeneration + 1 }
    federation.update(this)
  }
}

/** Documents that only live in memory. */
export class FakeStore {
  documents = new Map()
  load(name) { return structuredClone(this.documents.get(name)) }
  save(name, value) { this.documents.set(name, structuredClone(value)) }
  remove(name) { this.documents.delete(name) }
}

/** A federation in front of one Host, used the way DSH's gateway uses it. */
export class Parent {
  constructor(content = {}, { store = new FakeStore(), devices = [] } = {}) {
    this.host = new Host(content)
    this.log = []
    this.federation = new Federation({ log: text => this.log.push(text) })
    this.federation.openLocal = (endpoint, payload, signal) => this.host.open(endpoint, payload, { signal })
    this.federation.begin(store)
    for (const device of devices) this.federation.update(device)
    this.store = store
  }

  async result(endpoint, args = {}, signal = new AbortController().signal) {
    const payload = { args }
    return this.federation.call(() => this.host.call(endpoint, payload), endpoint, payload, signal)
  }

  async call(endpoint, args) {
    const { ok, value, error } = await this.result(endpoint, args)
    if (!ok) throw Object.assign(new Error(error.message), { code: error.code })
    return value
  }

  /** Open a stream and collect what arrives. */
  async watch(endpoint, args = {}) {
    const stop = new AbortController()
    const payload = { args }
    const stream = await this.federation.open(signal => this.host.open(endpoint, payload, { signal }), endpoint, payload, (async function* () {})(), stop.signal)
    const seen = Object.assign([], { over: false, failure: undefined, stop: () => { stop.abort() } })
    void (async () => {
      try {
        for await (const frame of stream) seen.push(frame)
      } catch (error) {
        seen.failure = error
      }
      seen.over = true
    })()
    await settled()
    return seen
  }
}
