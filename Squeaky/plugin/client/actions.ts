/** What the page starts, and what it says when that is over. It goes on when the page closes. */
import type { Say } from './format.ts'
import { size } from './format.ts'
import { wrong } from './says.ts'
import type { Squeaky } from './state.ts'
import type { Methods, Project, Removed } from './types.ts'

/** Threads that DSH shows may be gone. */
export type Gone = () => void

export async function remove(squeaky: Squeaky, say: Say, projects: readonly Project[]): Promise<void> {
  const answer = await squeaky.act('remove', { items: projects.map(({ id, report }) => ({ id, seen: report?.seen ?? '' })) })
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { done, failed } = answer.value
  const [first] = failed
  if (first !== undefined) return squeaky.tell({ text: say.count('notRemoved', failed.length, { name: first.title, why: wrong(say, first) }), good: false })
  squeaky.tell({
    text: say.count('removed', done.length, { name: projects[0]?.title ?? '' }),
    good: true,
    undo: () => { void restore(squeaky, say, done.map((id, index) => ({ id, title: projects[index]?.title ?? '' }))) },
  })
}

export async function restore(squeaky: Squeaky, say: Say, entries: readonly Pick<Removed, 'id' | 'title'>[]): Promise<void> {
  const answer = await squeaky.act('restore', { ids: entries.map(({ id }) => id) })
  if (!answer.ok) return squeaky.tell({ text: say.count('notRestored', entries.length, { name: entries[0]?.title ?? '', why: wrong(say, answer.error) }), good: false })
  const { failed } = answer.value
  const [first] = failed
  if (first !== undefined) squeaky.tell({ text: say.count('notRestored', failed.length, { name: first.title, why: wrong(say, first) }), good: false })
  else squeaky.tell({ text: say.count('restored', entries.length, { name: entries[0]?.title ?? '' }), good: true })
}

/** Caches, or files that somebody only tried something out with. */
export async function tidy(squeaky: Squeaky, say: Say, { id, title }: Pick<Project, 'id' | 'title'>, method: 'clear' | 'discard', names: string[] = []): Promise<void> {
  const answer = method === 'clear' ? await squeaky.act('clear', { id }) : await squeaky.act('discard', { id, names })
  if (!answer.ok) return squeaky.tell({ text: wrong(say, answer.error), good: false })
  const { bytes, gone, kept } = answer.value
  const [first] = kept
  if (first !== undefined) squeaky.tell({ text: `${first.path}: ${wrong(say, first)}`, good: false })
  else if (gone.length === 0) squeaky.tell({ text: say('cachesNone', { name: title }), good: true })
  else squeaky.tell({ text: method === 'clear' ? say('cachesCleared', { name: title, size: size(bytes) }) : say.count('discarded', gone.length, { name: title }), good: true })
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
  const { bytes } = answer.value
  squeaky.tell({ text: bytes === 0 ? say('cleaned') : say('cleanedBytes', { size: size(bytes) }), good: true })
}
