// @ts-check
/** Deletes archived threads for good. DSH can do that, but has no button for it. */
import { messageOf } from './failure.js'

/** Threads that go along with the one they belong to. */
const ATTACHED = new Set(['subagent', 'side'])

/**
 * A thread and all that would go with it, as DSH decides it.
 * @param {string} root
 * @param {Iterable<{ id: string, parent?: string, origin?: string }>} threads
 */
export function family(root, threads) {
  const all = [...threads]
  const members = new Set([root])
  // A thread can come before the one it belongs to.
  for (let count = 0; count !== members.size;) {
    count = members.size
    for (const { id, parent, origin } of all) if (parent !== undefined && members.has(parent) && ATTACHED.has(origin ?? '')) members.add(id)
  }
  return members
}

/** The threads that an automation task sends messages to, also once they are archived. @param {any} ctx @returns {Promise<string[]>} */
export async function scheduled(ctx) {
  const tasks = await ctx.get('schedule')?.catalog() ?? []
  return tasks.flatMap((/** @type {any} */ { status, target }) => status === 'ended' ? [] : target.sessionId ?? [])
}

/**
 * @param {any} ctx - with DSH's `workspaceRegistry`, `sessions` and `agents`.
 * @param {import('./projects.js').Projects} projects
 * @param {string} id
 * @param {Map<string, import('./projects.js').Thread>} threads - all that DSH has.
 * @param {() => Promise<boolean>} isNeeded - whether anything else still needs it. That can change at any moment, so it is asked last.
 * @returns {Promise<'gone' | 'kept' | 'later' | 'unsupported'>} `later`: DSH holds it until it is started again.
 */
export async function deleteThread(ctx, projects, id, threads, isNeeded) {
  const registry = ctx.workspaceRegistry
  // Somebody may have brought it back a moment ago, also in another DSH on this computer.
  if (!registry.archivedSessionIds.includes(id) || !(await projects.archivedOnDisk()).has(id)) return 'kept'
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
  if (activity.length > 0 || await isNeeded()) return 'kept'
  // DSH stops the work of such a thread first, and only then finds that it cannot delete it.
  if ([...family(id, threads.values())].some(member => ctx.sessions.get(member) !== undefined || ctx.agents.get(member) !== undefined)) return 'later'
  if (!registry.archivedSessionIds.includes(id)) return 'kept'
  try {
    // The open pages do not learn of it by themselves, and would show the thread as if it was back.
    for (const gone of await registry.deleteSession(id)) ctx.emit('api-session/removed', gone)
    return 'gone'
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'WorkspaceUnknownSessionError') {
      await registry.unarchiveSession(id).catch(() => {})
      return 'gone'
    }
    if (name === 'SessionAlreadyOwnedError') return 'later'
    if (name === 'WorkspaceSessionDeleteUnsupportedError') return 'unsupported'
    throw new Error(`cannot delete a thread: ${messageOf(error)}`, { cause: error })
  }
}
