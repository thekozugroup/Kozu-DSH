// @ts-check
/**
 * Makes sessions on other devices part of this Host's own API.
 *
 * DSH's UI reaches its Host through one unary call and one kind of stream. This
 * sits exactly there: a request that names something on a device goes to that
 * device, the few lists that cover every session are merged, and everything
 * else stays untouched. The UI therefore needs no knowledge of devices.
 *
 * What a device says is data, not an order: it can only ever add to the lists,
 * and an id this Host knows as its own is never sent elsewhere.
 */
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { away, failed, LinkLost, remoteError } from './failure.js'
import { Feed } from './feed.js'
import { isHere } from './here.js'
import { Mirror } from './mirror.js'
import { Questions } from './questions.js'
import { isEntries, isObject, isSchedulePage, isSearchFrame, isText, isWorkspace } from './shapes.js'
import { pause } from './time.js'
import { applied, foldersOf, idsOf, NONE, withoutDevice, WorkspaceList } from './workspaces.js'

const EVENTS = '$events'
const EVENTS_RESULT = '$events/result'
/** Request fields that can name a session or workspace. */
const ID_FIELDS = ['sessionId', 'agentId', 'workspaceId', 'workspaceFileScopeId', 'childSessionId', 'parentSessionId']
/**
 * Calls that name something else on a device, and the field with its name. In
 * any other call such a field means something of this computer.
 */
const TASKS = new Map([
  ['schedule/edit', 'id'], ['schedule/history', 'id'], ['schedule/run', 'id'], ['schedule/view', 'id'], ['job/follow', 'jobId'],
])
/** Stands in for the path of a project on a device, see lib/client.js. */
const THERE = 'dsh-remote:'
/** A device that is slower than this is left out of an answer about all of them. */
const PATIENCE_MS = 4000
/** The end of a stream can arrive before the news that its device left. */
const SETTLE_MS = 1000
const NO_PRESET = new Set(['agent-preset/not-found', 'agent-preset/invalid'])

/** Streams a device cannot pick up again after a break. */
const BOUND = new Set(['terminal/attach', 'terminal/retain', 'toolResults/watch'])
/** Streams the UI does not open again by itself, but whose start it understands at any time. */
const RESUMED = new Set(['workspaceFiles/changes'])
/**
 * Streams about what a device does not have, and what they say at first: what
 * runs on a screen, which nobody sees there, and what a plugin of this Host found.
 * @type {Map<string, unknown[]>}
 */
const SILENT = new Map([['appCast/events', [[]]], ['cuaAccess/sessionApps', [[]]], ['forgePanel/follow', []]])
/** Calls about code that runs in the window itself. No device may answer one of them, whatever it names. */
const IN_WINDOW = /^(cordis|dynamicCordisRunner)\//
/** Calls that act on this computer's screen, with a path that may be elsewhere. */
const DESKTOP = new Set(['desktopFiles/open', 'desktopFiles/applications'])

/**
 * @typedef {import('./device.js').Device} Device
 * @typedef {import('./device.js').CallResult} CallResult
 * @typedef {import('./mirror.js').Workspaces} Workspaces
 * @typedef {import('./mirror.js').Frame} Frame
 * @typedef {{ load(id: string): any, save(id: string, value: unknown): void, remove(id: string): void }} Store
 * @typedef {{ args?: any }} Payload
 * @typedef {(signal: AbortSignal) => Promise<AsyncIterable<any>>} OpenLocal
 */

export class Federation {
  /** @type {Map<string, Mirror>} */
  #mirrors = new Map()
  /** Sessions, workspaces and schedules of this Host. No device can claim one of them. @type {Set<string>} */
  #here = new Set()
  #workspaces = new WorkspaceList(() => this.#mirrors.values(), id => this.#here.has(id))
  #questions
  /** @type {Set<Feed<any>>} */
  #controlFeeds = new Set()
  /** @type {Set<Feed<any>>} */
  #readFeeds = new Set()
  /** Resolvers waiting for a device to return. @type {Set<() => void>} */
  #returning = new Set()
  /** @type {() => void} */
  #begin = () => {}
  #begun = new Promise((resolve) => { this.#begin = () => { resolve(undefined) } })

  /**
   * Called with every session made on a device, before the UI learns of it.
   * @type {(device: Device, sessionId: string, signal: AbortSignal) => Promise<void>}
   */
  created = () => Promise.resolve()

  /**
   * The agent preset the user wants new sessions to start with, if any.
   * @type {() => string | undefined}
   */
  preset = () => undefined

  /**
   * Called when the user chose a model for a session on a device.
   * @type {(selection: { provider: string, model: string, reasoningEffort?: string }) => void}
   */
  chosen = () => {}

  /**
   * Opens one of this Host's own streams.
   * @type {(endpoint: string, payload: Payload, signal: AbortSignal) => Promise<AsyncIterable<any>>}
   */
  openLocal = () => Promise.reject(new Error('the Host is not connected'))

  /** @param {{ log: (message: string) => void, changed?: () => void }} options */
  constructor({ log, changed = () => {} }) {
    this.log = log
    /** Something in {@link places} may be different. */
    this.changed = changed
    this.#questions = new Questions(log, (text) => { this.notice(text) })
  }

  /**
   * Requests wait until this is called: the first lists the UI reads decide
   * which session it opens, so the devices have to be in them.
   * @param {Store} [store] - last known state per device; without one there are no devices.
   */
  begin(store) {
    if (store !== undefined && this.store === undefined) {
      this.store = store
      this.#workspaces.restore(store)
    }
    this.#begin()
  }

  /**
   * Add a device, or take note of a change.
   * @param {Device} device
   */
  update(device) {
    if (this.store === undefined) return
    let mirror = this.#mirrors.get(device.id)
    if (mirror === undefined) {
      const added = new Mirror(device, {
        workspaces: () => { this.#workspaces.publish(); this.changed() },
        control: (frame) => { if (!this.#here.has(frame.sessionId)) for (const feed of this.#controlFeeds) feed.push(frame) },
        read: (state) => { if (!this.#here.has(state.sessionId)) for (const feed of this.#readFeeds) feed.push({ type: 'changed', state }) },
        emit: (event, args) => {
          const [first] = /** @type {any[]} */ (args)
          if (this.#here.has(first?.sessionId ?? first)) return
          this.emit(event, args)
          if (event === 'api-session/added' || event === 'api-session/removed') this.changed()
        },
        ask: (frame) => { if (!this.#here.has(frame.agentId)) this.#questions.ask(added, frame) },
        withdraw: (eventId) => { this.#questions.withdraw(added, eventId) },
      }, this.store, this.log)
      mirror = added
      this.#mirrors.set(device.id, mirror)
      this.#workspaces.publish()
      for (const summary of mirror.sessions.values()) this.emit('api-session/added', [summary])
    } else {
      // Its name may be part of the title of a workspace.
      this.#workspaces.publish()
    }
    const generation = device.online ? device.info.hostGeneration : undefined
    if (generation === mirror.generation) return
    if (mirror.generation !== undefined) mirror.disconnect()
    mirror.generation = generation
    if (generation === undefined) return
    mirror.connect()
    this.#wake()
  }

  /** @param {string} deviceId */
  remove(deviceId) {
    const mirror = this.#mirrors.get(deviceId)
    if (mirror === undefined) {
      this.store?.remove(deviceId)
      return
    }
    this.#mirrors.delete(deviceId)
    mirror.forget()
    this.#wake()
    this.changed()
  }

  /** @param {string} deviceId */
  mirror(deviceId) {
    return this.#mirrors.get(deviceId)
  }

  /**
   * What is on one device.
   * @param {string} deviceId
   */
  places(deviceId) {
    const mirror = this.#mirrors.get(deviceId)
    if (mirror === undefined) return { sessionIds: [], workspaceIds: [] }
    const { items } = mirror.workspaces
    const theirs = (/** @type {string} */ id) => !this.#here.has(id)
    return {
      sessionIds: [...new Set([...mirror.sessions.keys(), ...items.flatMap(item => item.sessionIds)])].filter(theirs),
      workspaceIds: items.map(item => item.workspaceId).filter(theirs),
    }
  }

  /**
   * Send one notification to every connected UI.
   * @param {string} event
   * @param {unknown[]} args
   */
  emit(event, args) {
    this.#questions.broadcast({ type: 'emit', event, args })
  }

  /**
   * Tell the person something in every open window.
   * @param {string} text
   */
  notice(text) {
    this.emit('dshRemote/notice', [{ text }])
  }

  /** The UI opens its streams again at once, and then sees only this Host. */
  dispose() {
    this.#begin()
    const mirrors = [...this.#mirrors.values()]
    for (const mirror of mirrors) mirror.dispose()
    this.#mirrors.clear()
    this.#workspaces.end()
    for (const feed of [...this.#controlFeeds, ...this.#readFeeds]) feed.end()
    this.#questions.end()
    this.#wake()
  }

  // ---- Unary calls ----

  /**
   * @param {() => Promise<CallResult>} local - the Host's own answer.
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AbortSignal} signal
   * @returns {Promise<CallResult>}
   */
  async call(local, endpoint, payload, signal) {
    try {
      await this.#begun
      switch (endpoint) {
        case EVENTS_RESULT: return this.#questions.answer(payload?.args ?? {}) ? { ok: true } : await local()
        case 'session/list': return this.#sessionList(await local())
        case 'session/create': return await this.#sessionCreate(local, payload, signal)
        case 'session/selectModel': return await this.#sessionModel(local, payload, signal)
        case 'workspace/create': return this.#workspaceThere(payload) ?? await local()
        case 'workspace/insertBefore': return await this.#workspaceMove(local, payload, signal)
        case 'workspace/rename': return await this.#workspaceRename(local, payload, signal)
        case 'workspace/checkResources': return await this.#workspaceCheck(local, payload, signal)
        case 'workspace/archiveSession':
        case 'workspace/unarchiveSession':
        case 'workspace/archiveAllSessions':
        case 'workspace/pinSession':
        case 'workspace/unpinSession': return await this.#workspaceSets(local, endpoint, payload, signal)
        case 'schedule/create': return await this.#scheduleCreate(local, payload, signal)
        case 'schedule/edit': return await this.#scheduleEdit(local, payload, signal)
        case 'schedule/catalog': return await this.#scheduleCatalog(local, payload, signal)
        case 'schedule/list': return await this.#scheduleList(local, payload, signal)
        case 'schedule/deleteInactive': return await this.#scheduleDeleteInactive(local, payload, signal)
        default: {
          const mirror = DESKTOP.has(endpoint) ? await this.#ownerOfPath(payload?.args?.request?.path) : this.#owner(endpoint, payload)
          if (mirror === undefined) return await local()
          if (DESKTOP.has(endpoint)) throw this.elsewhere(mirror.device, endpoint === 'desktopFiles/open')
          return await this.#forward(mirror, endpoint, payload, signal)
        }
      }
    } catch (error) {
      return /** @type {CallResult} */ (failed(error))
    }
  }

  /**
   * @param {Mirror} mirror
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #forward(mirror, endpoint, payload, signal) {
    if (!mirror.device.online) throw away(mirror.device)
    const result = await mirror.device.call(endpoint, payload, signal)
    if (!result.ok) return result
    // The UI asks about a session made there, or one of its subagents, before any list has it.
    this.#learn(mirror.ids, [result.value?.sessionId, payload?.args?.request?.address?.childSessionId])
    if (!endpoint.startsWith('workspace/')) return result
    // It puts the workspace of an answer into its list as it is.
    const workspace = result.value?.workspace
    if (workspace === undefined) return result
    if (!isWorkspace(workspace)) throw unexpected(mirror)
    return { ...result, value: { ...result.value, workspace: this.#workspaces.shown(mirror, workspace) } }
  }

  /** @param {CallResult} local */
  #sessionList(local) {
    if (!local.ok) return local
    /** @type {import('./mirror.js').Summary[]} */
    const items = [...local.value.items]
    for (const { sessionId } of items) this.#here.add(sessionId)
    for (const mirror of this.#mirrors.values()) {
      for (const summary of mirror.sessions.values()) if (!this.#here.has(summary.sessionId)) items.push(summary)
    }
    items.sort((left, right) => right.updatedAt - left.updatedAt)
    return { ...local, value: { ...local.value, items } }
  }

  /**
   * The workspace decides where a session is made. A blank session the UI
   * offers for reuse counts only on the machine that has it.
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #sessionCreate(local, payload, signal) {
    const request = payload.args?.request ?? {}
    const reused = this.#ownerOf(request.sessionId)
    const target = this.#ownerOf(request.workspaceId)
      ?? (request.workspaceId === undefined ? await this.#ownerOfPath(request.cwd) : undefined)
      ?? (request.workspaceId === undefined && request.cwd === undefined ? reused : undefined)
    if (target === undefined) {
      if (reused !== undefined) delete request.sessionId
      const made = await local()
      if (made.ok) this.#here.add(made.value.sessionId)
      return made
    }
    const { sessionId, ...rest } = request
    const wanted = reused === target ? { ...rest, sessionId } : rest
    const ask = (/** @type {object} */ more) => this.#forward(target, 'session/create', { args: { request: { ...more, ...wanted } } }, signal)
    const preset = this.preset()
    let made = await ask(preset === undefined ? {} : { agentPreset: preset })
    // The user may have made it, and then only this Host has it. A device starts with its own default then.
    if (!made.ok && NO_PRESET.has(made.error.code) && rest.agentPreset === undefined) made = await ask({})
    if (made.ok && !isText(made.value?.sessionId)) throw unexpected(target)
    if (made.ok) {
      // Also one that was blank for days: the user may have chosen another model since.
      await this.created(target.device, made.value.sessionId, signal).catch((/** @type {unknown} */ error) => { this.log(String(error)) })
    }
    return made
  }

  /**
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #sessionModel(local, payload, signal) {
    const mirror = this.#owner('session/selectModel', payload)
    if (mirror === undefined) return local()
    const result = await this.#forward(mirror, 'session/selectModel', payload, signal)
    if (result.ok) this.chosen(payload.args.request)
    else if (result.error.code === 'session/model-unavailable') result.error.message = `${mirror.device.info.name} cannot use this model. Choose another one`
    return result
  }

  /**
   * DSH's own way to add a project ends with a folder, which it then looks up
   * here. For a new project on a device our UI passes its id instead.
   * @param {Payload} payload
   * @returns {CallResult | undefined}
   */
  #workspaceThere(payload) {
    const path = payload?.args?.request?.path
    if (typeof path !== 'string' || !path.startsWith(THERE)) return undefined
    const id = path.slice(THERE.length), mirror = this.#ownerOf(id)
    const workspace = mirror?.workspaces.items.find(item => item.workspaceId === id)
    if (mirror === undefined || workspace === undefined) throw remoteError('dshRemote/failed', 'This project is no longer on the device')
    return { ok: true, value: { workspace: this.#workspaces.shown(mirror, workspace), created: false } }
  }

  /**
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #workspaceMove(local, payload, signal) {
    const list = this.#workspaces
    const { workspaceId, beforeWorkspaceId } = payload.args.request
    const moved = list.moved(await this.#localWorkspaces(), workspaceId, beforeWorkspaceId)
    // Its own registry only knows its own workspaces, so give it the next of those.
    const mirror = this.#ownerOf(workspaceId)
    const next = moved.slice(moved.indexOf(workspaceId) + 1).find(id => this.#ownerOf(id) === mirror)
    const request = { workspaceId, ...(next === undefined ? {} : { beforeWorkspaceId: next }) }
    let result
    if (mirror === undefined) {
      payload.args.request = request
      result = await local()
    } else {
      result = await this.#forward(mirror, 'workspace/insertBefore', { args: { request } }, signal)
    }
    if (!result.ok) return result
    list.arrange(moved)
    return { ...result, value: { workspaceIds: moved } }
  }

  /**
   * The UI starts from the title it shows, which may name the device.
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #workspaceRename(local, payload, signal) {
    const mirror = this.#owner('workspace/rename', payload)
    if (mirror === undefined) return local()
    // The dialog does not say why it failed.
    if (!mirror.device.online) this.notice(away(mirror.device).message)
    const { request } = payload.args
    const title = typeof request.title === 'string' ? withoutDevice(request.title, mirror.device.info.name) : request.title
    return this.#forward(mirror, 'workspace/rename', { args: { request: { ...request, title } } }, signal)
  }

  /**
   * Which folders are missing. The UI asks about paths alone, also about those
   * of a device, which are not here.
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #workspaceCheck(local, payload, signal) {
    const here = await local()
    if (!here.ok) return here
    /** @type {{ path: string }[]} */
    const unavailable = here.value.unavailable
    const owners = await Promise.all(unavailable.map(({ path }) => this.#ownerOfPath(path)))
    const patience = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)])
    /** What its device misses as well. Without an answer nobody knows, so nothing is said. @type {Set<string>} */
    const missing = new Set()
    await Promise.all([...new Set(owners)].map(async (mirror) => {
      const resources = unavailable.filter((_resource, index) => owners[index] === mirror)
      const result = mirror === undefined
        ? here : mirror.device.online ? await mirror.device.call('workspace/checkResources', { args: { request: { resources } } }, patience) : undefined
      const paths = result?.ok === true && Array.isArray(result.value?.unavailable) ? result.value.unavailable.map((/** @type {any} */ resource) => resource?.path) : []
      for (const { path } of resources) if (paths.includes(path)) missing.add(path)
    }))
    return { ...here, value: { ...here.value, unavailable: unavailable.filter(({ path }) => missing.has(path)) } }
  }

  /**
   * Archive and pin calls answer with the complete set, which spans every device.
   * @param {() => Promise<CallResult>} local
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #workspaceSets(local, endpoint, payload, signal) {
    const list = this.#workspaces
    const mirror = this.#owner(endpoint, payload)
    let here = await this.#localWorkspaces()
    const result = mirror === undefined ? await local() : await this.#forward(mirror, endpoint, payload, signal)
    if (!result.ok) return result
    if (!isObject(result.value)) throw unexpected(mirror)
    const key = 'pinnedSessionIds' in result.value ? 'pinnedSessionIds' : 'archivedSessionIds'
    const changed = { [key]: result.value[key] }
    if (mirror === undefined) here = { ...here, ...changed }
    else mirror.setWorkspaceSets(changed)
    if (endpoint === 'workspace/pinSession') list.pin(here, payload.args.request.sessionId)
    list.publish()
    return { ...result, value: { ...result.value, [key]: list.merge(here)[key] } }
  }

  /**
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #scheduleCreate(local, payload, signal) {
    const mirror = this.#owner('schedule/create', payload) ?? await this.#ownerOfPath(payload?.args?.request?.target?.create?.cwd)
    if (mirror === undefined) {
      const made = await local()
      if (made.ok) this.#here.add(made.value.id)
      return made
    }
    const made = await this.#forward(mirror, 'schedule/create', payload, signal)
    if (made.ok) this.#learn(mirror.tasks, [made.value?.id])
    return made
  }

  /**
   * A schedule stays on the machine that has it, so it cannot be pointed at a
   * session or folder of another one.
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #scheduleEdit(local, payload, signal) {
    const mirror = this.#owner('schedule/edit', payload)
    const target = payload?.args?.request?.patch?.target
    const machines = [undefined, ...this.#mirrors.values()]
    /** @type {(machine: Mirror | undefined) => boolean} */
    let has = () => false
    const here = await this.#localWorkspaces()
    const id = target?.sessionId ?? target?.create?.workspaceId
    if (isText(id)) {
      has = machine => machine === undefined ? this.#here.has(id) || idsOf(here).includes(id) : this.#ownerOf(id) === machine
    } else if (isText(target?.create?.cwd)) {
      has = machine => foldersOf(machine?.workspaces ?? here).some(folder => inside(target.create.cwd, folder))
    }
    if (!has(mirror) && machines.some(has)) {
      const text = `This scheduled task runs on ${mirror?.device.info.name ?? 'this Mac'} and cannot move to another computer. Create a new one there instead.`
      this.notice(text)
      throw remoteError('dshRemote/elsewhere', text)
    }
    return mirror === undefined ? local() : this.#forward(mirror, 'schedule/edit', payload, signal)
  }

  /**
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #scheduleCatalog(local, payload, signal) {
    const [here, there] = await this.#schedules(local, 'schedule/catalog', payload, signal, isEntries, value => value)
    if (!here.ok) return here
    return { ...here, value: [...here.value, ...there.flat()] }
  }

  /**
   * One page of a list that spans all devices: this Host's schedules first.
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #scheduleList(local, payload, signal) {
    const request = payload.args?.request ?? {}
    const page = await local()
    if (!page.ok || this.#online().length === 0) return page
    const { limit, offset } = page.value
    // Every source is asked from its start, so that the pages of all of them add up.
    request.offset = 0
    request.limit = offset + limit
    const [here, there] = await this.#schedules(local, 'schedule/list', payload, signal, isSchedulePage, value => value.items)
    if (!here.ok) return here
    const items = [...here.value.items, ...there.flatMap(value => value.items)].slice(offset, offset + limit)
    const total = there.reduce((sum, value) => sum + value.total, here.value.total)
    return { ...here, value: { items, shown: items.length, total, limit, offset } }
  }

  /**
   * Ask this Host and all devices for schedules, and note where each one is.
   * @param {() => Promise<CallResult>} local
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AbortSignal} signal
   * @param {(value: unknown) => boolean} fits - whether an answer has the shape this call has.
   * @param {(value: any) => { id: string }[]} entries - the schedules in one answer.
   * @returns {Promise<[CallResult, any[]]>} the Host's answer, and the values of the devices that gave one.
   */
  async #schedules(local, endpoint, payload, signal, fits, entries) {
    const mirrors = this.#online()
    const [answer, ...there] = await Promise.all([local(), ...this.#askAll(endpoint, payload, signal)])
    const here = /** @type {CallResult} */ (answer)
    if (here.ok) for (const { id } of entries(here.value)) this.#here.add(id)
    const values = there.flatMap((result, index) => {
      const mirror = mirrors[index]
      if (mirror === undefined || !result.ok || !fits(result.value)) return []
      this.#learn(mirror.tasks, entries(result.value).map(entry => entry.id))
      return [result.value]
    })
    return [here, values]
  }

  /**
   * @param {() => Promise<CallResult>} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #scheduleDeleteInactive(local, payload, signal) {
    const [here, ...there] = await Promise.all([local(), ...this.#askAll('schedule/deleteInactive', payload, signal)])
    if (here === undefined || !here.ok) return here ?? local()
    const deleted = there.reduce((sum, result) => sum + (result.ok && Number.isSafeInteger(result.value?.deleted) ? result.value.deleted : 0), here.value.deleted)
    return { ...here, value: { ...here.value, deleted } }
  }

  /**
   * Ask every device that is there, in the order of {@link Federation.#online}.
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  #askAll(endpoint, payload, signal) {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)])
    return this.#online().map(mirror => mirror.device.call(endpoint, payload, limited))
  }

  // ---- Streams ----

  /**
   * @param {OpenLocal} local - opens the Host's own stream.
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AsyncIterable<unknown>} uplink
   * @param {AbortSignal} signal
   * @returns {Promise<AsyncIterable<any>>}
   */
  async open(local, endpoint, payload, uplink, signal) {
    await this.#begun
    switch (endpoint) {
      case EVENTS: return this.#events(local, signal)
      case 'workspace/follow': return this.#followWorkspaces(local, signal)
      case 'session/searchStream': return this.#search(local, payload, signal)
      case 'session/control': return this.#followControl(local, signal)
      case 'sessionStatus/follow': return this.#followReads(local, signal)
      default: {
        const mirror = this.#owner(endpoint, payload)
        if (mirror === undefined) return local(signal)
        const known = SILENT.get(endpoint)
        if (known !== undefined) return silence(known, signal)
        this.#learn(mirror.ids, [payload?.args?.request?.address?.childSessionId])
        return BOUND.has(endpoint)
          ? this.#whileThere(mirror, endpoint, payload, uplink, signal)
          : this.#acrossBreaks(mirror, endpoint, payload, signal)
      }
    }
  }

  /**
   * A stream that ends with the connection it started on.
   * @param {Mirror} mirror
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AsyncIterable<unknown>} uplink
   * @param {AbortSignal} signal
   */
  async *#whileThere({ device }, endpoint, payload, uplink, signal) {
    if (!device.online) throw away(device)
    try {
      yield* await device.open(endpoint, payload, { signal, uplink })
    } catch (error) {
      throw error instanceof LinkLost ? away(device) : error
    }
  }

  /**
   * A stream that only pauses while its device is away: it stays silent, so the
   * UI keeps what it shows, or keeps loading.
   *
   * Once the device is back, a stream that has said something ends. The UI then
   * asks again, as it does after losing its own Host. One that has not said
   * anything yet is opened again here, because to the UI its end would be a
   * failure.
   * @param {Mirror} mirror
   * @param {string} endpoint
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async *#acrossBreaks(mirror, endpoint, payload, signal) {
    let silent = true
    for (;;) {
      await this.#untilOnline(mirror, signal)
      if (signal.aborted || !(silent || RESUMED.has(endpoint))) return
      try {
        for await (const item of await mirror.device.open(endpoint, payload, { signal })) {
          if (endpoint === 'job/list' && isEntries(item?.jobs)) this.#learn(mirror.tasks, item.jobs.map((/** @type {{ id: string }} */ job) => job.id))
          silent = false
          yield item
        }
        return
      } catch (error) {
        if (!(error instanceof LinkLost)) throw error
      }
      await pause(SETTLE_MS, signal)
    }
  }

  /**
   * @param {OpenLocal} local
   * @param {AbortSignal} signal
   */
  async #events(local, signal) {
    /** @type {string | undefined} */
    let window
    return this.#merged(local, signal, (feed, frame) => {
      feed.push(frame)
      if (frame.event === 'api-session/added') this.#here.add(frame.args[0].sessionId)
      if (window !== undefined) return
      const id = /** @type {string} */ (frame.clientId)
      window = id
      this.#questions.joined(id, feed)
    }, () => { if (window !== undefined) this.#questions.left(window) })
  }

  /**
   * @param {OpenLocal} local
   * @param {AbortSignal} signal
   */
  async #followWorkspaces(local, signal) {
    /** @type {ReturnType<WorkspaceList['join']> | undefined} */
    let follower
    let ours = NONE
    return this.#merged(local, signal, (feed, frame) => {
      ours = applied(ours, frame)
      // Before the list is made, because no device can add one of these to it.
      for (const id of idsOf(ours)) this.#here.add(id)
      if (follower === undefined) follower = this.#workspaces.join(feed, ours)
      else follower.update(ours)
    }, () => { follower?.leave() })
  }

  /**
   * What is found here and on every device that is there, as it is found. The
   * UI takes the last frame, which says how much was searched, only once.
   * @param {OpenLocal} local
   * @param {Payload} payload
   * @param {AbortSignal} signal
   */
  async #search(local, payload, signal) {
    const stop = new AbortController()
    const lifetime = AbortSignal.any([signal, stop.signal])
    const patience = AbortSignal.any([lifetime, AbortSignal.timeout(PATIENCE_MS)])
    /** @type {Feed<any>} */
    const feed = new Feed()
    /** @type {any[]} */
    const ends = []
    const take = (/** @type {any} */ frame) => {
      if (frame.type === 'done') ends.push(frame)
      else if (frame.items.length > 0) feed.push(frame)
    }
    const here = await local(lifetime)
    const searches = [
      (async () => { for await (const frame of here) take(frame) })(),
      ...this.#online().map(async (mirror) => {
        try {
          for await (const frame of await mirror.device.open('session/searchStream', payload, { signal: patience })) {
            if (!isSearchFrame(frame)) return
            // Nothing else is known to the UI, and a device has no say about another one.
            take(frame.type === 'done' ? frame : { type: 'matches', items: frame.items.filter((/** @type {any} */ item) => this.#ownerOf(item.sessionId) === mirror) })
          }
        } catch {
          // It went away, or has no such search. The others still count.
        }
      }),
    ]
    Promise.all(searches).then(() => { feed.push(searchEnd(ends)); feed.end() }, (error) => { feed.fail(error) })
    return (async function* () {
      try {
        yield* feed.read(signal)
      } finally {
        stop.abort()
        await Promise.allSettled(searches)
      }
    })()
  }

  /**
   * @param {OpenLocal} local
   * @param {AbortSignal} signal
   */
  async #followControl(local, signal) {
    return this.#withBaseline(local, signal, this.#controlFeeds, (frame) => {
      const projections = { ...frame.value.projections }
      for (const mirror of this.#mirrors.values()) {
        for (const [id, block] of mirror.projections) projections[id] ??= { asOfSeq: block.asOfSeq, values: { ...block.values } }
      }
      return { ...frame, value: { ...frame.value, projections } }
    })
  }

  /**
   * @param {OpenLocal} local
   * @param {AbortSignal} signal
   */
  async #followReads(local, signal) {
    return this.#withBaseline(local, signal, this.#readFeeds, frame => ({
      ...frame, items: [...frame.items, ...[...this.#mirrors.values()].flatMap(mirror => [...mirror.reads.values()])],
    }))
  }

  /**
   * @param {OpenLocal} local
   * @param {AbortSignal} signal
   * @param {Set<Feed<any>>} feeds - receives device updates once the baseline is out.
   * @param {(frame: any) => any} extend - adds the devices to the baseline.
   */
  async #withBaseline(local, signal, feeds, extend) {
    /** @type {Feed<any> | undefined} */
    let started
    return this.#merged(local, signal, (feed, frame) => {
      if (started !== undefined) { feed.push(frame); return }
      started = feed
      feed.push(extend(frame))
      feeds.add(feed)
    }, () => { if (started !== undefined) feeds.delete(started) })
  }

  /**
   * One UI stream fed by the Host's own stream and by devices.
   * @param {OpenLocal} local
   * @param {AbortSignal} signal
   * @param {(feed: Feed<any>, frame: any) => void} onFrame - handles each frame of the Host's stream.
   * @param {() => void} close
   */
  async #merged(local, signal, onFrame, close) {
    const stop = new AbortController()
    const lifetime = AbortSignal.any([signal, stop.signal])
    const source = await local(lifetime)
    /** @type {Feed<any>} */
    const feed = new Feed()
    const pump = async () => {
      try {
        for await (const frame of source) onFrame(feed, frame)
        feed.end()
      } catch (error) {
        feed.fail(error)
      }
    }
    return (async function* () {
      const pumping = pump()
      try {
        yield* feed.read(signal)
      } finally {
        close()
        stop.abort()
        await pumping
      }
    })()
  }

  /** This Host's own workspaces, from a running stream when there is one. */
  async #localWorkspaces() {
    if (this.#workspaces.followed && this.#workspaces.local !== undefined) return this.#workspaces.local
    const stop = new AbortController()
    try {
      for await (const frame of await this.openLocal('workspace/follow', { args: {} }, stop.signal)) return /** @type {Workspaces} */ (frame.value)
    } finally {
      stop.abort()
    }
    return NONE
  }

  // ---- Lookup ----

  /**
   * The device a plain HTTP request is about, if any.
   * @param {URL} url
   * @param {(device: Device, path: string, signal: AbortSignal) => Promise<boolean>} [has] - whether a device has a file.
   * @returns {Promise<Device | undefined>}
   */
  async requested(url, has) {
    await this.#begun
    const sessionId = url.searchParams.get('sessionId')
    if (sessionId !== null) return this.#ownerOf(sessionId)?.device
    const path = url.searchParams.get('path')
    return (await this.#ownerOfPath(path))?.device ?? (has === undefined ? undefined : await this.#finder(path, has))
  }

  /**
   * @param {unknown} path
   * @returns {Promise<Device | undefined>} the device whose projects contain a path.
   */
  async holder(path) {
    await this.#begun
    return (await this.#ownerOfPath(path))?.device
  }

  /**
   * The device that has a file which is neither here nor in any project, such
   * as a picture a session left in a folder for scratch work.
   * @param {string | null} path
   * @param {(device: Device, path: string, signal: AbortSignal) => Promise<boolean>} has
   * @returns {Promise<Device | undefined>}
   */
  async #finder(path, has) {
    if (path === null || !isAbsolute(path) || this.#online().length === 0 || await isHere(path)) return undefined
    const patience = AbortSignal.timeout(PATIENCE_MS)
    const devices = this.#online().map(mirror => mirror.device)
    const found = await Promise.all(devices.map(device => has(device, path, patience).catch(() => false)))
    return devices.find((_device, index) => found[index])
  }

  /**
   * Every project folder in use, so that a device does not give the same path
   * to a new one: pictures and files are looked up by their path alone.
   * @param {string} deviceId - the device that knows its own.
   */
  async foldersElsewhere(deviceId) {
    const local = await this.#localWorkspaces()
    const others = [...this.#mirrors.values()].filter(mirror => mirror.device.id !== deviceId)
    return [local, ...others.map(mirror => mirror.workspaces)].flatMap(foldersOf)
  }

  /**
   * Why something cannot open on this screen.
   * @param {Device} device
   * @param {boolean} [asked] - whether the user is waiting for it. DSH only says that it failed, so the page explains.
   */
  elsewhere(device, asked = true) {
    if (asked) this.emit('dshRemote/elsewhere', [{ device: device.id }])
    return remoteError('dshRemote/elsewhere', `This is on ${device.info.name}. Open it there`, { deviceId: device.id })
  }

  /**
   * @param {string} endpoint
   * @param {Payload} payload
   */
  #owner(endpoint, payload) {
    if (this.#mirrors.size === 0 || IN_WINDOW.test(endpoint)) return undefined
    for (const id of namedIn(payload)) {
      if (this.#here.has(id)) return undefined
      const mirror = this.#ownerOf(id)
      if (mirror !== undefined) return mirror
    }
    const task = payload?.args?.request?.[TASKS.get(endpoint) ?? '']
    if (typeof task !== 'string' || this.#here.has(task)) return undefined
    return [...this.#mirrors.values()].find(mirror => mirror.tasks.has(task))
  }

  /** @param {unknown} id */
  #ownerOf(id) {
    if (typeof id !== 'string' || this.#here.has(id)) return undefined
    for (const mirror of this.#mirrors.values()) if (mirror.owns(id)) return mirror
    return undefined
  }

  /**
   * The device a path is on. A path says nothing about its machine, so the
   * closest project folder decides, and this computer has the first word: what
   * exists here is from here, whatever a device calls its projects. A folder
   * around everything a person has is no project.
   * @param {unknown} path
   * @returns {Promise<Mirror | undefined>}
   */
  async #ownerOfPath(path) {
    if (typeof path !== 'string' || this.#mirrors.size === 0) return undefined
    const home = homedir()
    const depth = (/** @type {string[]} */ folders) =>
      Math.max(0, ...folders.filter(folder => inside(path, folder) && !inside(home, folder)).map(folder => folder.length))
    let best = { depth: depth(foldersOf(this.#workspaces.local ?? NONE)), mirror: /** @type {Mirror | undefined} */ (undefined) }
    for (const mirror of this.#mirrors.values()) {
      // Sessions stay when their project is removed.
      const folders = [...mirror.sessions.values()].flatMap(session => session.cwd ?? [])
      const there = depth([mirror.device.info.projectsRoot, ...foldersOf(mirror.workspaces), ...folders])
      if (there > best.depth) best = { depth: there, mirror }
    }
    return best.mirror === undefined || await isHere(path) ? undefined : best.mirror
  }

  /**
   * @param {Set<string>} known - what a device is known to have.
   * @param {unknown[]} ids
   */
  #learn(known, ids) {
    for (const id of ids) if (isText(id) && !this.#here.has(id)) known.add(id)
  }

  #online() {
    return [...this.#mirrors.values()].filter(mirror => mirror.device.online)
  }

  #wake() {
    for (const resolve of [...this.#returning]) resolve()
  }

  /**
   * @param {Mirror} mirror
   * @param {AbortSignal} signal
   */
  async #untilOnline(mirror, signal) {
    while (!mirror.device.online && !signal.aborted) {
      if (this.#mirrors.get(mirror.device.id) !== mirror) throw away(mirror.device)
      await new Promise((resolve) => {
        const done = () => {
          this.#returning.delete(done)
          signal.removeEventListener('abort', done)
          resolve(undefined)
        }
        this.#returning.add(done)
        signal.addEventListener('abort', done, { once: true })
      })
    }
  }
}

/** @param {Mirror | undefined} mirror */
const unexpected = mirror => remoteError('dshRemote/protocol', `${mirror?.device.info.name ?? 'The device'} gave an answer that this computer does not understand`)

/**
 * A stream without any news.
 * @param {unknown[]} known - what it says at first.
 * @param {AbortSignal} signal
 */
async function* silence(known, signal) {
  yield* known
  if (!signal.aborted) await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
}

/**
 * @param {string} path
 * @param {string} folder
 */
function inside(path, folder) {
  return path === folder || path.startsWith(folder.endsWith('/') ? folder : `${folder}/`)
}

/**
 * How much several searches covered together. While one still builds its index,
 * the UI asks again.
 * @param {any[]} ends - the last frame of each.
 */
function searchEnd(ends) {
  const partial = ends.filter(end => !end.complete)
  const { progress } = partial.find(end => (end.progress?.state ?? 'indexing') === 'indexing') ?? partial[0] ?? {}
  return {
    type: 'done', hasMore: ends.some(end => end.hasMore), available: ends.some(end => end.available), complete: partial.length === 0,
    ...(progress === undefined ? {} : { progress: { state: progress.state } }),
  }
}

/**
 * Every id a request names, most specific place first.
 * @param {Payload} payload
 * @returns {string[]}
 */
function namedIn(payload) {
  const args = payload?.args
  /** @type {string[]} */
  const ids = []
  for (const place of [args, args?.target, args?.request, args?.request?.address, args?.request?.target, args?.request?.target?.create]) {
    if (typeof place !== 'object' || place === null) continue
    for (const field of ID_FIELDS) if (typeof place[field] === 'string') ids.push(place[field])
  }
  return ids
}
