/** What the page lists, line by line: all about one project, and what a cleanup removes. */
import { ago, last, size, sum, type Say } from './format.ts'
import type { Key } from './locales.ts'
import { itemName, matched, some, worktrees } from './says.ts'
import type { Item, Kind, Report, Tidied } from './types.ts'

export interface Fact {
  key: Key
  /** Of a commit. */
  id?: string | null
  what: string
  note?: string
  /** What the button beside it does. */
  action?: 'clear' | 'discard' | 'countPrivate'
}

/** What has names that are worth a look. The other reasons say all in their sentence. */
const LABELS = {
  changed: 'fact.changed', untracked: 'fact.untracked', hidden: 'fact.hidden', commits: 'fact.commits', inside: 'fact.inside',
  loose: 'fact.loose', checkouts: 'fact.checkouts', insideUnknown: 'fact.insideUnknown',
} as const satisfies Partial<Record<Kind, Key>>
const isLabelled = (kind: Kind): kind is keyof typeof LABELS => Object.hasOwn(LABELS, kind)

export function factsOf(say: Say, report: Report, now: number): Fact[] {
  const { commit, push, server, reasons, private: secrets, exposed, onlyHere, onlyHereCount, tags, snapshots, traces, scratch, caches, cacheCount, cacheBytes } = report
  const files = (items: readonly Item[], total = items.length) => say.names(items.map(item => itemName(say, item)), total, 6)
  const facts: (Fact | false)[] = [
    commit !== null
      ? { key: 'fact.commit', id: commit.id, what: say('commitLine', { subject: commit.subject, time: ago(commit.at, now) }) }
      : reasons.some(({ kind }) => kind === 'noCommits') && { key: 'fact.commit', what: say('none') },
    commit !== null && { key: 'fact.push', id: push?.id ?? null, what: push === null ? say('never') : ago(push.at, now) },
    server !== null && { key: 'fact.server', id: server.id, what: matched(say, report), note: say('serverLine', { project: `${server.host}/${server.project}`, branch: server.branch }) },
    ...reasons.map(({ kind, names, count }): Fact | false => {
      if (!isLabelled(kind) || names.length === 0) return false
      if (kind === 'commits') return { key: LABELS[kind], what: say('commitsOn', { commits: say.count('commits', count), branches: some(say, names) }) }
      if (kind === 'inside' && worktrees(names)) return { key: 'fact.worktrees', what: say.names(names.map(last), count, 6) }
      return { key: LABELS[kind], what: say.names(names, count, 6), ...kind === 'untracked' && { action: 'countPrivate' } }
    }),
    ...[...new Set(reasons.flatMap(({ detail }) => detail ?? []))].map((what): Fact => ({ key: 'fact.said', what })),
    exposed.length > 0 && { key: 'fact.exposed', what: some(say, exposed), note: say('exposedNote') },
    secrets.length > 0 && { key: 'fact.private', what: files(secrets), note: say('privateNote') },
    onlyHereCount > 0 && { key: 'fact.ignored', what: files(onlyHere, onlyHereCount), note: say('ignoredNote') },
    tags.length > 0 && { key: 'fact.tags', what: say.names(tags, tags.length, 6), note: say('tagsNote') },
    snapshots.count > 0 && { key: 'fact.snapshots', what: say('commitsUnder', { commits: say.count('commits', snapshots.count), names: some(say, snapshots.names) }), note: say('snapshotsNote') },
    traces.count > 0 && { key: 'fact.traces', what: say.names(traces.names, traces.count, 6), note: size(traces.bytes) },
    scratch.length > 0 && { key: 'fact.scratch', what: files(scratch), note: say('scratchNote'), action: 'discard' },
    cacheBytes > 0 && { key: 'fact.caches', what: files(caches, cacheCount), ...cacheCount > 1 && { note: say('inAll', { size: size(cacheBytes) }) }, action: 'clear' },
  ]
  return facts.filter(fact => fact !== false)
}

/** One kind of what goes or went. */
export interface Part { text: string, bytes: number, items: { title: string, beside: string }[] }

export function partsOf(say: Say, start: 'goes' | 'did', { threads, projects, caches, leftovers }: Pick<Tidied, 'threads' | 'projects' | 'caches' | 'leftovers'>): Part[] {
  const sized = (items: Tidied['projects']) => ({ bytes: sum(items), items: items.map(({ title, bytes }) => ({ title, beside: bytes > 0 ? size(bytes) : '' })) })
  return [
    ...threads.length > 0 ? [{ text: say.count(`${start}.threads`, threads.length), bytes: 0, items: threads.map(({ title, project }) => ({ title, beside: project ?? '' })) }] : [],
    ...projects.length > 0 ? [{ text: say.count(`${start}.projects`, projects.length), ...sized(projects) }] : [],
    ...caches.length > 0 ? [{ text: say.count(`${start}.caches`, caches.length), ...sized(caches) }] : [],
    ...leftovers.count > 0 ? [{ text: say(`${start}.leftovers`), bytes: leftovers.bytes, items: [] }] : [],
  ]
}
