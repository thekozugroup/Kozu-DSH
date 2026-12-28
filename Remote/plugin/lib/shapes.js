// @ts-check
/**
 * What a device says comes from another computer, which can run any version of
 * DSH, or be in the wrong hands. It is checked before anything is kept or
 * passed on: a value nobody expects could end this whole Host, or the event
 * stream of a window.
 */
import { remoteError } from './failure.js'

/**
 * @typedef {import('./mirror.js').Summary} Summary
 * @typedef {import('./mirror.js').Workspaces} Workspaces
 * @typedef {import('./device.js').CallResult} CallResult
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value @returns {value is string} */
export const isText = value => typeof value === 'string' && value !== ''
const isNumber = (/** @type {unknown} */ value) => typeof value === 'number' && Number.isFinite(value)
/** A place in the log of a session. DSH refuses any other number, and -0. */
const isSeq = (/** @type {unknown} */ value) => Number.isSafeInteger(value) && Number(value) >= 0 && !Object.is(value, -0)
const isFlag = (/** @type {unknown} */ value) => typeof value === 'boolean'
const isTexts = (/** @type {unknown} */ value) => Array.isArray(value) && value.every(isText)
const isOptional = (/** @type {unknown} */ value) => value === undefined || typeof value === 'string'

/** @param {unknown} value - things that each have an id. */
export const isEntries = value => Array.isArray(value) && value.every(entry => isObject(entry) && isText(entry.id))

/**
 * What the sidebar shows of every session. One value of a wrong kind would take
 * the whole sidebar of a window down, and with it the way to remove the device.
 * @type {Map<string, (value: unknown) => boolean>}
 */
const IN_SIDEBAR = new Map([
  ['title', value => value === null || typeof value === 'string'],
  ['subagentCatalog', isEntries],
])
const isValue = (/** @type {string} */ key, /** @type {unknown} */ value) => key !== '__proto__' && (IN_SIDEBAR.get(key)?.(value) ?? true)
/** Values of a session at one moment, where -1 is before everything. */
const isBlock = (/** @type {any} */ block) => isObject(block) && (block.asOfSeq === -1 || isSeq(block.asOfSeq)) && isObject(block.values)
  && Object.entries(block.values).every(([key, value]) => isValue(key, value))

/** @param {any} value @returns {value is Summary} */
export function isSummary(value) {
  return isObject(value) && isText(value.sessionId) && isNumber(value.updatedAt)
    && isFlag(value.running) && isFlag(value.agentAvailable) && isFlag(value.blank)
    && isOptional(value.cwd) && isOptional(value.parentSessionId) && isOptional(value.origin) && isOptional(value.formatStatus)
    && (value.projections === undefined || (isBlock(value.projections) && ['cached', 'sequenced'].includes(value.projections.kind)))
}

/** @param {any} value */
export const isWorkspace = value => isObject(value) && isText(value.workspaceId) && isText(value.defaultEnvironmentId) && isText(value.path)
  && typeof value.title === 'string' && isTexts(value.sessionIds)

/** @param {any} value @returns {value is Workspaces} */
export function isWorkspaces(value) {
  return isObject(value) && isTexts(value.archivedSessionIds) && isTexts(value.pinnedSessionIds)
    && Array.isArray(value.items) && value.items.every(isWorkspace)
}

/** @param {any} frame - of `session/control`. */
export function isControl(frame) {
  if (frame?.type === 'baseline') {
    return isObject(frame.value?.projections) && Object.entries(frame.value.projections).every(([id, block]) => id !== '__proto__' && isBlock(block))
  }
  return frame?.type === 'projection' && isText(frame.sessionId) && isSeq(frame.seq) && Array.isArray(frame.changes)
    && frame.changes.every((/** @type {any} */ change) => isObject(change) && isText(change.key) && isValue(change.key, change.val))
}

/** @param {any} value - what a window needs to know about read marks. */
export function isReadState(value) {
  return isObject(value) && isText(value.sessionId) && isNumber(value.completedTurn) && isNumber(value.readTurn)
    && isFlag(value.failed) && isFlag(value.manualUnread)
}

/**
 * The events of a device that windows here get to hear, and what comes with
 * them. All are about its sessions. Any other concerns its own setup and stays
 * there, `cordis/*` above all: with those, a device could run code in this
 * computer's window.
 * @type {Map<string, (args: any[]) => boolean>}
 */
const EVENTS = new Map([
  ['agent-preset/selected', ([id, preset]) => isText(id) && isText(preset)],
  ['api-session/activity', ([id, at]) => isText(id) && isNumber(at)],
  ['api-session/added', ([summary]) => isSummary(summary)],
  ['api-session/error', ([id, message]) => isText(id) && typeof message === 'string'],
  ['api-session/removed', ([id]) => isText(id)],
  ['api-session/status', ([id, running]) => isText(id) && isFlag(running)],
  ['commands/change', () => true],
  ['goal/activation-changed', ([change]) => isObject(change) && isText(change.sessionId)],
  ['schedule/changed', () => true],
])

/** @param {any} frame - an `emit` of a device. */
export function isSessionEvent(frame) {
  return Array.isArray(frame.args) && EVENTS.get(frame.event)?.(frame.args) === true
}

/** What a session may ask the person. A window looks its handler up by this name alone. */
const ASKED = new Set(['approval/request', 'user-questions/request'])

/**
 * A question of a device, with nothing in it but what a window accepts.
 * @param {any} frame
 * @returns {{ type: 'waterfall', event: string, eventId: string, agentId: string, request: Record<string, unknown> } | undefined}
 */
export function asQuestion({ event, eventId, agentId, request }) {
  if (!ASKED.has(event) || !isText(eventId) || !isText(agentId) || !isObject(request)) return undefined
  if ('agent' in request || 'signal' in request) return undefined
  return { type: 'waterfall', event, eventId, agentId, request }
}

/** @param {any} value - one page of schedules. */
export const isSchedulePage = value => isObject(value) && isNumber(value.total) && isEntries(value.items)

const isSpan = (/** @type {any} */ span) => isObject(span) && isNumber(span.start) && isNumber(span.end)
const isHit = (/** @type {any} */ item) => isObject(item) && isText(item.sessionId) && isOptional(item.title) && isText(item.field)
  && typeof item.snippet === 'string' && Array.isArray(item.highlights) && item.highlights.every(isSpan)

/** @param {any} frame - of `session/searchStream`. */
export function isSearchFrame(frame) {
  if (frame?.type === 'matches') return Array.isArray(frame.items) && frame.items.every(isHit)
  return frame?.type === 'done' && isFlag(frame.hasMore) && isFlag(frame.available) && isFlag(frame.complete)
    && (frame.progress === undefined || (isObject(frame.progress) && isText(frame.progress.state)))
}

/**
 * The result of a DSH call, if it is one.
 * @param {any} result
 * @returns {CallResult}
 */
export function callResult(result) {
  if (isObject(result) && result.ok === true) return /** @type {CallResult} */ (result)
  if (isObject(result) && result.ok === false && isText(result.error?.code) && typeof result.error.message === 'string') {
    return { ok: false, error: { code: result.error.code, message: result.error.message, details: result.error.details ?? {} } }
  }
  throw remoteError('dshRemote/protocol', 'The device gave an answer that this computer does not understand')
}
