/** What the page starts, and what it says when that is over. It goes on when the page closes. */
import { sentences, size, type Say } from './format.ts'
import { wrong } from './says.ts'
import type { Squeaky } from './state.ts'
import type { Methods, Project, Removed } from './types.ts'

/** Threads that DSH shows may be gone. */
export type Gone = () => void

export async function remove(squeaky: Squeaky, say: Say, projects: readonly Pick<Project, 'id' | 'title' | 'report'>[]): Promise<void> {
  const answer = await squeaky.act('remove', { items: projects.map(({ id, report }) => ({ id, seen: report?.seen ?? '' })) })
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { done, failed, kept } = answer.value
  const [first] = failed
  const nameOf = (id: string) => projects.find(project => project.id === id)?.title ?? ''
  squeaky.tell({
    text: sentences(
      done.length > 0 && say.count('removed', done.length, { name: done[0]?.title ?? '' }),
      first !== undefined && say.count('notRemoved', failed.length, { name: first.title || nameOf(first.id), why: wrong(say, first) }),
      kept.some(({ code }) => code === 'busy') && say('xcodeStays')),
    good: failed.length === 0,
    ...done.length > 0 && { undo: () => { void restore(squeaky, say, done) } },
  })
}

export async function restore(squeaky: Squeaky, say: Say, entries: readonly Pick<Removed, 'id' | 'title'>[]): Promise<void> {
  const answer = await squeaky.act('restore', { ids: entries.map(({ id }) => id) })
  if (!answer.ok) return squeaky.tell({ text: say.count('notRestored', entries.length, { name: entries[0]?.title ?? '', why: wrong(say, answer.error) }), good: false })
  const { done, failed } = answer.value
  const [first] = failed
  squeaky.tell({
    text: sentences(
      done.length > 0 && say.count('restored', done.length, { name: done[0]?.title ?? '' }),
      first !== undefined && say.count('notRestored', failed.length, { name: first.title, why: wrong(say, first) })),
    good: failed.length === 0,
  })
}

/** Throwaway files of one project go to the Trash. */
export async function discard(squeaky: Squeaky, say: Say, { id, title }: Pick<Project, 'id' | 'title'>, names: string[]): Promise<void> {
  const answer = await squeaky.act('discard', { id, names })
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { gone, kept: [first] } = answer.value
  squeaky.tell({
    text: sentences(gone.length > 0 && say.count('discarded', gone.length, { name: title }), first !== undefined && `${first.path}: ${wrong(say, first)}`),
    good: first === undefined,
  })
}

export async function clearCaches(squeaky: Squeaky, say: Say, ids: string[]): Promise<void> {
  const answer = await squeaky.act('caches.clear', { ids })
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { done, failed, freed, kept: [stuck] } = answer.value
  const [first] = failed
  squeaky.tell({
    text: sentences(
      freed > 0 ? say.count('cachesCleared', done.length, { name: done[0]?.title ?? '', size: size(freed) }) : first === undefined && stuck === undefined && say('cachesNone'),
      first !== undefined && say.count('cachesKept', failed.length, { name: first.title, why: wrong(say, first) }),
      stuck !== undefined && `${stuck.path}: ${wrong(say, stuck)}`),
    good: first === undefined && stuck === undefined,
  })
}

/** Something whose success can be seen elsewhere. */
export async function quietly<M extends 'reveal' | 'reveal.removed' | 'dismiss' | 'check'>(squeaky: Squeaky, say: Say, method: M, params: Methods[M]['params']): Promise<void> {
  const answer = await squeaky.act(method, params)
  if (!answer.ok) squeaky.tell({ text: wrong(say, answer.error), good: false })
}

export async function clearTemporary(squeaky: Squeaky, say: Say): Promise<void> {
  const answer = await squeaky.act('temporary.clear', {})
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { count, bytes } = answer.value
  squeaky.tell(count === 0 ? { text: say('temporaryKept'), good: false } : { text: say.count('temporaryCleared', count, { size: size(bytes) }), good: true })
}

export async function cleanUp(squeaky: Squeaky, say: Say, ticket: string, gone: Gone): Promise<void> {
  const answer = await squeaky.act('cleanup.use', { ticket })
  gone()
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { bytes, failed } = answer.value
  squeaky.tell({
    text: sentences(bytes === 0 ? say('cleaned') : say('cleanedBytes', { size: size(bytes) }), failed.length > 0 && `${say.count('did.failed', failed.length)}.`),
    good: failed.length === 0,
  })
}
