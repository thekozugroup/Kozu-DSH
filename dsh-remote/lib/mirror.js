// @ts-check
/**
 * What the Parent knows about the sessions on one device.
 *
 * While the device is reachable this follows the device's own state streams.
 * When it is not, the last known state stays, so its projects and threads
 * remain in the sidebar.
 */
import { LinkLost, remoteError } from './failure.js'
import { asQuestion, isControl, isObject, isReadState, isSessionEvent, isSummary, isText, isWorkspaces } from './shapes.js'
import { pause } from './time.js'
import { applied, idsOf, NONE } from './workspaces.js'

const EMPTY = Object.freeze({ args: Object.freeze({}) })
const RETRY_MS = [250, 1000, 3000, 10_000]
const RELIST_MS = 1500
const SAVE_MS = 1000

/**
 * @typedef {{ sessionId: string, running: boolean, agentAvailable: boolean, blank: boolean, updatedAt: number, cwd?: string, projections?: { kind: 'cached' | 'sequenced', asOfSeq: number, values: Record<string, unknown> } }} Summary
 * @typedef {{ workspaceId: string, defaultEnvironmentId: string, path: string, title: string, sessionIds: string[] }} Workspace
 * @typedef {{ environmentId: string, resources: { path: string }[] }} Environment - the folders of a workspace, the main one first.
 * @typedef {{ items: Workspace[], environments?: Environment[], archivedSessionIds: string[], pinnedSessionIds: string[] }} Workspaces
 * @typedef {{ asOfSeq: number, values: Record<string, unknown> }} Projection
 * @typedef {{ sessionId: string }} ReadState
 * @typedef {{ type: string, [key: string]: any }} Frame
 * @typedef {import('./device.js').Device} Device
 *
 * @typedef {object} Sink
 * @property {() => void} workspaces - the device's workspaces, archive or pins changed.
 * @property {(frame: Frame) => void} control - one `session/control` update.
 * @property {(state: ReadState) => void} read - one `sessionStatus/follow` update.
 * @property {(event: string, args: unknown[]) => void} emit - one notification.
 * @property {(frame: Frame) => void} ask - a question or approval is waiting.
 * @property {(eventId: string) => void} withdraw - a question or approval no longer needs an answer.
 */

export class Mirror {
  /** Sessions and workspaces that live on this device. @type {Set<string>} */
  ids = new Set()
  /** Its schedules and jobs, which only a few calls can name. @type {Set<string>} */
  tasks = new Set()
  /** @type {Map<string, Summary>} */
  sessions = new Map()
  /** @type {Workspaces} */
  workspaces = NONE
  /** @type {Map<string, Projection>} */
  projections = new Map()
  /** @type {Map<string, ReadState>} */
  reads = new Map()
  /** @type {Map<string, Frame>} */
  waiting = new Map()
  /** This Parent's identity on the device's event stream. @type {string | undefined} */
  clientId
  /** Which run of the device's DSH this follows, if any. @type {number | undefined} */
  generation

  /** @type {AbortController | undefined} */
  #live
  /** @type {NodeJS.Timeout | undefined} */
  #relist
  /** @type {NodeJS.Timeout | undefined} */
  #save

  /**
   * @param {Device} device
   * @param {Sink} sink
   * @param {{ load(id: string): any, save(id: string, value: unknown): void, remove(id: string): void }} store
   * @param {(message: string) => void} log
   */
  constructor(device, sink, store, log) {
    this.device = device
    this.sink = sink
    this.store = store
    this.log = log
    const saved = store.load(device.id)
    if (Array.isArray(saved?.sessions)) for (const summary of saved.sessions.filter(isSummary)) this.#remember(asOffline(summary))
    if (isWorkspaces(saved?.workspaces)) this.#setWorkspaces(saved.workspaces)
  }

  /** @param {string} id */
  owns(id) {
    return this.ids.has(id)
  }

  /** Start following a device that became reachable. */
  connect() {
    this.#live?.abort()
    const live = new AbortController()
    this.#live = live
    const follow = (/** @type {string} */ endpoint, /** @type {(frame: any) => void} */ apply) =>
      this.#follow(endpoint, apply, live.signal)
    void follow('$events', frame => { this.#event(frame) })
    void follow('workspace/follow', frame => { this.#workspace(frame) })
    void follow('session/control', frame => { this.#control(frame) })
    void follow('sessionStatus/follow', frame => { this.#read(frame) })
    // The UI keeps the commands and skills of each session, or their absence,
    // and reads the schedules of all machines only when told to.
    this.sink.emit('commands/change', [])
    this.sink.emit('plugin-manager/changed', [{ reason: 'device' }])
    this.sink.emit('schedule/changed', [])
  }

  /** The device is no longer reachable: keep what is known, minus what only a live device can say. */
  disconnect() {
    this.#live?.abort()
    this.#live = undefined
    this.clientId = undefined
    clearTimeout(this.#relist)
    this.#relist = undefined
    this.#withdrawAll()
    for (const id of this.sessions.keys()) this.#idle(id)
  }

  /** Stop, and write down what is known. */
  dispose() {
    this.disconnect()
    this.#saveNow()
  }

  /** Stop, and take everything of the device out of the UI. */
  forget() {
    this.disconnect()
    clearTimeout(this.#save)
    this.store.remove(this.device.id)
    const ids = [...this.sessions.keys()]
    this.sessions.clear()
    this.workspaces = NONE
    this.ids.clear()
    this.tasks.clear()
    this.sink.workspaces()
    for (const id of ids) this.sink.emit('api-session/removed', [id])
    this.sink.emit('schedule/changed', [])
  }

  /**
   * Take over a complete archive or pin set the device returned from a call.
   * @param {Partial<Workspaces>} sets
   * @throws when it is not one.
   */
  setWorkspaceSets(sets) {
    this.#setWorkspaces({ ...this.workspaces, ...sets })
    this.sink.workspaces()
  }

  /**
   * @param {string} endpoint
   * @param {(frame: any) => void} apply
   * @param {AbortSignal} signal
   */
  async #follow(endpoint, apply, signal) {
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        for await (const frame of await this.device.open(endpoint, EMPTY, { signal })) {
          if (signal.aborted) return
          apply(frame)
          attempt = 0
        }
      } catch (error) {
        if (signal.aborted) return
        // The news that the device left stops this in a moment.
        if (!(error instanceof LinkLost)) this.#complain(endpoint, error)
      }
      await pause(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] ?? 10_000, signal)
    }
  }

  /**
   * @param {string} endpoint
   * @param {unknown} error
   */
  #complain(endpoint, error) {
    this.log(`${this.device.info.name}: ${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  /** @param {any} frame */
  #event(frame) {
    if (frame?.type === 'ready' && isText(frame.clientId)) {
      // A new stream delivers every open question again.
      this.#withdrawAll()
      this.clientId = frame.clientId
      void this.#list()
    } else if (frame?.type === 'waterfall') {
      const question = asQuestion(frame)
      if (question === undefined) {
        this.log(`${this.device.info.name}: left out a question that windows here cannot show: ${frame.event}`)
        return
      }
      this.ids.add(question.agentId)
      this.waiting.set(question.eventId, question)
      this.sink.ask(question)
    } else if (frame?.type === 'cancel') {
      if (this.waiting.delete(frame.eventId)) this.sink.withdraw(frame.eventId)
    } else if (frame?.type === 'emit' && isSessionEvent(frame)) {
      if (frame.event === 'api-session/removed') {
        // It only left the device's memory. Whether it is gone, the list knows.
        this.#idle(frame.args[0])
        this.#scheduleList()
        return
      }
      this.#observe(frame.event, frame.args)
      this.sink.emit(frame.event, frame.args)
    }
  }

  /** @param {string} id */
  #idle(id) {
    const summary = this.sessions.get(id)
    if (summary === undefined) return
    this.sessions.set(id, asOffline(summary))
    if (summary.running) this.sink.emit('api-session/status', [id, false])
  }

  /**
   * @param {string} event
   * @param {any[]} args
   */
  #observe(event, args) {
    if (event === 'api-session/added') this.#remember(args[0])
    else if (event === 'api-session/status') this.#patch(args[0], { running: args[1], agentAvailable: true })
    else if (event === 'api-session/activity') this.#patch(args[0], { updatedAt: args[1], blank: false })
    else return
    this.#scheduleSave()
    this.#scheduleList()
  }

  /** @param {Frame} frame */
  #workspace(frame) {
    this.#setWorkspaces(applied(this.workspaces, frame))
    this.sink.workspaces()
  }

  /** @param {Frame} frame */
  #control(frame) {
    if (!isControl(frame)) throw unknownShape()
    if (frame.type === 'baseline') {
      this.projections.clear()
      for (const [sessionId, block] of Object.entries(frame.value.projections)) {
        this.ids.add(sessionId)
        this.#learn(block.values.subagentCatalog)
        this.projections.set(sessionId, { asOfSeq: block.asOfSeq, values: { ...block.values } })
        // A session without a single event has nothing to say, and no number to say it with.
        if (block.asOfSeq < 0) continue
        this.sink.control({ type: 'projection', sessionId, seq: block.asOfSeq,
          changes: Object.entries(block.values).map(([key, val]) => ({ key, val })) })
      }
      return
    }
    this.ids.add(frame.sessionId)
    const known = this.projections.get(frame.sessionId) ?? { asOfSeq: -1, values: {} }
    for (const change of frame.changes) {
      known.values[change.key] = change.val
      if (change.key === 'title') this.#scheduleList()
      if (change.key === 'subagentCatalog') this.#learn(change.val)
    }
    known.asOfSeq = Math.max(known.asOfSeq, frame.seq)
    this.projections.set(frame.sessionId, known)
    this.sink.control(frame)
  }

  /**
   * Sessions of subagents are not always in the list.
   * @param {unknown} catalog
   */
  #learn(catalog) {
    if (Array.isArray(catalog)) for (const entry of catalog) if (isText(entry?.id)) this.ids.add(entry.id)
  }

  /** @param {Frame} frame */
  #read(frame) {
    const states = frame?.type === 'baseline' ? frame.items : [frame?.state]
    if (!Array.isArray(states) || !states.every(isReadState)) throw unknownShape()
    if (frame.type === 'baseline') this.reads.clear()
    for (const state of states) {
      this.reads.set(state.sessionId, state)
      this.sink.read(state)
    }
  }

  #scheduleList() {
    if (this.#relist !== undefined) return
    this.#relist = setTimeout(() => {
      this.#relist = undefined
      void this.#list()
    }, RELIST_MS)
    this.#relist.unref()
  }

  /** Read the full list; notifications only say that something changed. Never rejects. */
  async #list() {
    const live = this.#live
    if (live === undefined) return
    const before = new Map(this.sessions)
    try {
      const result = await this.device.call('session/list', { args: { _request: {} } }, live.signal)
      if (live !== this.#live) return
      if (!result.ok) throw new Error(result.error.message)
      if (!isObject(result.value) || !Array.isArray(result.value.items)) throw unknownShape()
      this.#take(result.value.items, before)
    } catch (error) {
      if (!live.signal.aborted) this.#complain('session/list', error)
    }
  }

  /**
   * @param {unknown[]} all - every session of the device, as it says.
   * @param {ReadonlyMap<string, Summary>} before - what was known when it was asked.
   */
  #take(all, before) {
    const items = all.filter(isSummary)
    if (items.length < all.length) this.log(`${this.device.info.name}: left out ${all.length - items.length} sessions this computer does not understand`)
    // An event that came in the meantime is newer than this answer, and has
    // already asked for the next one.
    const isOld = (/** @type {string} */ id) => this.sessions.get(id) !== before.get(id)
    const listed = new Set(items.map(item => item.sessionId))
    for (const id of before.keys()) {
      if (listed.has(id) || isOld(id)) continue
      this.sessions.delete(id)
      this.projections.delete(id)
      this.reads.delete(id)
      this.sink.emit('api-session/removed', [id])
    }
    for (const summary of items) {
      const id = summary.sessionId
      const known = before.get(id)
      if (isOld(id)) continue
      this.#remember(summary)
      if (JSON.stringify(known) === JSON.stringify(summary)) continue
      this.sink.emit('api-session/added', [summary])
      // An open session learns only from this whether it runs.
      if (known !== undefined && known.running !== summary.running) this.sink.emit('api-session/status', [id, summary.running])
    }
    this.#scheduleSave()
  }

  #withdrawAll() {
    const waiting = [...this.waiting.keys()]
    this.waiting.clear()
    for (const eventId of waiting) this.sink.withdraw(eventId)
  }

  /** @param {Summary} summary */
  #remember(summary) {
    this.ids.add(summary.sessionId)
    this.sessions.set(summary.sessionId, summary)
  }

  /**
   * @param {string} id
   * @param {Partial<Summary>} change
   */
  #patch(id, change) {
    const known = this.sessions.get(id)
    if (known !== undefined) this.sessions.set(id, { ...known, ...change })
  }

  /** @param {Workspaces} next */
  #setWorkspaces(next) {
    if (!isWorkspaces(next)) throw unknownShape()
    // Without the environments: a project on a device has one folder, and its
    // others could only be chosen among the folders of this computer.
    const { items, archivedSessionIds, pinnedSessionIds } = next
    this.workspaces = { items, archivedSessionIds, pinnedSessionIds }
    for (const id of idsOf(this.workspaces)) this.ids.add(id)
    this.#scheduleSave()
  }

  #scheduleSave() {
    if (this.#save !== undefined) return
    this.#save = setTimeout(() => { this.#saveNow() }, SAVE_MS)
    this.#save.unref()
  }

  #saveNow() {
    clearTimeout(this.#save)
    this.#save = undefined
    this.store.save(this.device.id, { sessions: [...this.sessions.values()], workspaces: this.workspaces })
  }
}

const unknownShape = () => remoteError('dshRemote/protocol', 'the device sent something this computer does not understand')

/**
 * A summary that no longer comes from a live device.
 * @param {Summary} summary
 * @returns {Summary}
 */
function asOffline(summary) {
  return {
    ...summary, running: false, agentAvailable: false,
    ...(summary.projections === undefined ? {} : { projections: { ...summary.projections, kind: 'cached' } }),
  }
}
