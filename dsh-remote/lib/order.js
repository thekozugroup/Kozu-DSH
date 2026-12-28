// @ts-check
/**
 * One list out of several registries.
 *
 * Every machine keeps its own order of workspaces and pins. What the user sees
 * is one list, so the Parent remembers only how the machines interleave: which
 * owner has each position. Each owner's own entries always follow its registry,
 * so a registry changed elsewhere can never be contradicted here.
 */

/**
 * @template T
 * @param {readonly string[]} saved - ids in the order last shown.
 * @param {ReadonlyMap<string, readonly T[]>} byOwner - each owner's entries, in its own order; owners in default order.
 * @param {(entry: T) => string} idOf
 * @returns {T[]}
 */
export function interleave(saved, byOwner, idOf) {
  /** @type {Map<string, string>} */
  const ownerOf = new Map()
  /** @type {Map<string, T[]>} */
  const queues = new Map()
  for (const [owner, entries] of byOwner) {
    queues.set(owner, [...entries])
    for (const entry of entries) ownerOf.set(idOf(entry), owner)
  }
  const slots = saved.flatMap(id => ownerOf.get(id) ?? [])
  /** @type {T[]} */
  const merged = []
  /** Entries without a saved position stay with the rest of their owner. */
  const last = new Map(slots.map((owner, index) => [owner, index]))
  slots.forEach((owner, index) => {
    const queue = /** @type {T[]} */ (queues.get(owner))
    const next = queue.shift()
    if (next !== undefined) merged.push(next)
    if (last.get(owner) === index) merged.push(...queue.splice(0))
  })
  for (const queue of queues.values()) merged.push(...queue)
  return merged
}

/**
 * Move `id` directly before `before`, or to the end.
 * @param {readonly string[]} ids
 * @param {string} id
 * @param {string | undefined} before
 */
export function moveBefore(ids, id, before) {
  const rest = ids.filter(other => other !== id)
  const at = before === undefined ? -1 : rest.indexOf(before)
  rest.splice(at === -1 ? rest.length : at, 0, id)
  return rest
}
