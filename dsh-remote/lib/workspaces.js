// @ts-check
/**
 * One list of workspaces out of this Host's and those of all devices.
 *
 * DSH calls a project a workspace. Every machine keeps its own list, archive
 * and pins. Only the order in which they are mixed is kept here.
 */
import { interleave, moveBefore } from './order.js'

const HERE = ''

/** @type {Workspaces} */
export const NONE = Object.freeze({ items: [], archivedSessionIds: [], pinnedSessionIds: [] })

/**
 * @typedef {import('./feed.js').Feed<any>} Feed
 * @typedef {import('./mirror.js').Mirror} Mirror
 * @typedef {import('./mirror.js').Workspaces} Workspaces
 * @typedef {import('./mirror.js').Frame} Frame
 * @typedef {{ load(id: string): any, save(id: string, value: unknown): void }} Store
 * @typedef {{ feed: Feed, local: Workspaces, sent: string }} Follower
 */

export class WorkspaceList {
  /** This Host's own, once known. @type {Workspaces | undefined} */
  local
  /** Ids in the order last shown. @type {{ workspaces: string[], pins: string[] }} */
  order = { workspaces: [], pins: [] }
  /** @type {Store | undefined} */
  #store
  /** @type {Set<Follower>} */
  #followers = new Set()

  /**
   * @param {() => Iterable<Mirror>} mirrors
   * @param {(id: string) => boolean} isOurs - whether a session or workspace is this Host's own.
   */
  constructor(mirrors, isOurs) {
    this.mirrors = mirrors
    this.isOurs = isOurs
  }

  /** @param {Store} store */
  restore(store) {
    this.#store = store
    this.order = { ...this.order, ...store.load('order') }
  }

  /**
   * @param {Workspaces} local
   * @returns {Workspaces & Record<string, any>}
   */
  merge(local) {
    const all = new Map([[HERE, local], ...[...this.mirrors()].map(mirror => /** @type {const} */ ([mirror.device.id, this.#theirs(mirror)]))])
    /** @type {Map<string, number>} */
    const uses = new Map()
    for (const { items } of all.values()) {
      for (const title of new Set(items.map(item => item.title.toLowerCase()))) uses.set(title, (uses.get(title) ?? 0) + 1)
    }
    for (const mirror of this.mirrors()) {
      const state = all.get(mirror.device.id)
      // The same project on two computers would look like one shown twice.
      if (state !== undefined) state.items = state.items.map(item => (uses.get(item.title.toLowerCase()) ?? 0) < 2 ? item : { ...item, title: withDevice(item.title, mirror.device.info.name) })
    }
    /** @param {(workspaces: Workspaces) => any[]} pick */
    const lists = pick => new Map([...all].map(([owner, state]) => [owner, pick(state)]))
    return {
      ...local,
      items: interleave(this.order.workspaces, lists(state => state.items), item => item.workspaceId),
      archivedSessionIds: [...lists(state => state.archivedSessionIds).values()].flat(),
      pinnedSessionIds: interleave(this.order.pins, lists(state => state.pinnedSessionIds), id => id),
    }
  }

  /**
   * One workspace of a device, with the title it has in the list.
   * @param {Mirror} mirror
   * @param {any} workspace
   */
  shown(mirror, workspace) {
    const others = [this.local, ...[...this.mirrors()].filter(other => other !== mirror).map(other => other.workspaces)]
    const isTaken = others.some(list => list?.items.some(item => item.title.toLowerCase() === workspace.title.toLowerCase()))
    return isTaken ? { ...workspace, title: withDevice(workspace.title, mirror.device.info.name) } : workspace
  }

  /**
   * What a device may add to the list. It cannot hide or move what is here.
   * @param {Mirror} mirror
   * @returns {Workspaces}
   */
  #theirs({ workspaces: { items, archivedSessionIds, pinnedSessionIds } }) {
    const others = (/** @type {string[]} */ ids) => ids.filter(id => !this.isOurs(id))
    return {
      items: items.filter(item => !this.isOurs(item.workspaceId) && !this.isOurs(item.defaultEnvironmentId))
        .map(item => ({ ...item, sessionIds: others(item.sessionIds) })),
      archivedSessionIds: others(archivedSessionIds),
      pinnedSessionIds: others(pinnedSessionIds),
    }
  }

  /**
   * A window follows the list. Its first frame is the baseline of this Host.
   * @param {Feed} feed
   * @param {Workspaces} local
   */
  join(feed, local) {
    const value = this.merge(local)
    /** @type {Follower} */
    const follower = { feed, local, sent: JSON.stringify(value) }
    this.local = local
    this.#followers.add(follower)
    feed.push({ type: 'baseline', value })
    return {
      /** @param {Workspaces} next - this Host's own, after a change. */
      update: (next) => {
        this.local = follower.local = next
        this.#publishTo(follower)
      },
      leave: () => { this.#followers.delete(follower) },
    }
  }

  get followed() {
    return this.#followers.size > 0
  }

  publish() {
    for (const follower of this.#followers) this.#publishTo(follower)
  }

  /** @param {Follower} follower */
  #publishTo(follower) {
    const value = this.merge(follower.local)
    const text = JSON.stringify(value)
    if (text === follower.sent) return
    follower.sent = text
    follower.feed.push({ type: 'replace', value })
  }

  /**
   * Where everything is after one workspace moved.
   * @param {Workspaces} local
   * @param {string} id
   * @param {string | undefined} before
   */
  moved(local, id, before) {
    return moveBefore(this.merge(local).items.map(item => item.workspaceId), id, before)
  }

  /** @param {string[]} workspaces */
  arrange(workspaces) {
    this.#saveOrder({ workspaces })
    this.publish()
  }

  /**
   * A new pin goes to the top, as in DSH.
   * @param {Workspaces} local
   * @param {string} sessionId
   */
  pin(local, sessionId) {
    const pins = this.merge(local).pinnedSessionIds
    this.#saveOrder({ pins: moveBefore(pins, sessionId, pins.find(id => id !== sessionId)) })
  }

  /** @param {Partial<{ workspaces: string[], pins: string[] }>} change */
  #saveOrder(change) {
    this.order = { ...this.order, ...change }
    this.#store?.save('order', this.order)
  }

  /** End every stream; the windows open new ones. */
  end() {
    for (const { feed } of this.#followers) feed.end()
  }
}

/**
 * @param {string} title
 * @param {string} device
 */
const withDevice = (title, device) => `${title} (${device})`

/**
 * @param {string} title - as a window shows it.
 * @param {string} device
 */
export function withoutDevice(title, device) {
  const end = withDevice('', device)
  return title.length > end.length && title.endsWith(end) ? title.slice(0, -end.length) : title
}

/**
 * The ids of everything a list names.
 * @param {Workspaces} state
 */
export function idsOf({ items, environments = [], archivedSessionIds, pinnedSessionIds }) {
  return [
    ...items.flatMap(item => [item.workspaceId, ...item.sessionIds]), ...environments.map(({ environmentId }) => environmentId),
    ...archivedSessionIds, ...pinnedSessionIds,
  ]
}

/**
 * Every folder that workspaces work in.
 * @param {Workspaces} state
 */
export function foldersOf({ items, environments = [] }) {
  return [...items.map(item => item.path), ...environments.flatMap(({ resources }) => resources.map(resource => resource.path))]
}

/**
 * Apply one change of a workspace stream.
 * @param {Workspaces} state
 * @param {Frame} frame
 * @returns {Workspaces}
 */
export function applied(state, frame) {
  switch (frame.type) {
    case 'baseline':
    case 'replace': return frame.value
    case 'upsert': {
      const id = frame.workspace.workspaceId
      const known = state.items.some(item => item.workspaceId === id)
      return { ...state, items: known
        ? state.items.map(item => item.workspaceId === id ? frame.workspace : item)
        : [...state.items, frame.workspace] }
    }
    case 'remove': return { ...state, items: state.items.filter(item => item.workspaceId !== frame.workspaceId) }
    case 'order': {
      const at = new Map(frame.workspaceIds.map((/** @type {string} */ id, /** @type {number} */ index) => [id, index]))
      const end = frame.workspaceIds.length
      return { ...state, items: [...state.items].sort((a, b) => (at.get(a.workspaceId) ?? end) - (at.get(b.workspaceId) ?? end)) }
    }
    case 'environment':
    case 'environmentRemoved': {
      const { environments, ...rest } = state
      if (environments === undefined) return state
      const { environmentId } = frame.environment ?? frame
      const others = environments.filter(known => known.environmentId !== environmentId)
      return { ...rest, environments: frame.type === 'environment' ? [...others, frame.environment] : others }
    }
    case 'archived': return { ...state, archivedSessionIds: frame.archivedSessionIds }
    case 'pinned': return { ...state, pinnedSessionIds: frame.pinnedSessionIds }
    default: return state
  }
}
