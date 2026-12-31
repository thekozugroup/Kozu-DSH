/** What is known about a project, in words, and what can be done with it. */
import { command, figure, last, listed, sentences, size, sum, type Say } from './format.ts'
import type { Counted } from './locales.ts'
import type { Problem } from './state.ts'
import type { Item, Kind, Project, Reason, Removed, Report, State, Waiting } from './types.ts'

export type Group = 'backedUp' | 'notBackedUp' | 'unknown' | 'nothing' | 'waiting'

const GROUPS: Record<State, Group> = {
  backedUp: 'backedUp', notBackedUp: 'notBackedUp', noGit: 'notBackedUp', unknown: 'unknown', missing: 'unknown', empty: 'nothing',
}
/** From here on a size is worth telling. */
const WORTH = 1_000_000
/** The engine names this many of something at most, where it does not say how many there are. */
const NAMED = 12
/** Where DSH puts the checkouts of threads. */
const WORKTREES = '.agents/worktrees/'

type Looked = Pick<Project, 'report' | 'problem'>

export const groupOf = ({ report, problem }: Looked): Group =>
  report !== null ? GROUPS[report.state] : problem === null ? 'waiting' : 'unknown'

/** Whether it can go to the Trash. */
export const removable = ({ report, working }: Pick<Project, 'report' | 'working'>): boolean =>
  report?.state === 'backedUp' && report.stays === null && !working

/** How many projects are in each group. */
export function tally(projects: readonly Looked[]): Record<Group, number> {
  const count: Record<Group, number> = { backedUp: 0, notBackedUp: 0, unknown: 0, nothing: 0, waiting: 0 }
  for (const project of projects) count[groupOf(project)]++
  return count
}

/** One line about all projects. It only counts those that could be checked and have something to back up. */
export function summary(say: Say, projects: readonly Looked[]): string {
  const { backedUp: count, notBackedUp, unknown, waiting } = tally(projects)
  const total = count + notBackedUp
  if (total === 0) return say(unknown === 0 ? waiting > 0 ? 'looking' : 'summary.empty' : projects.length === 1 ? 'summary.unknownOnly' : 'summary.unknown')
  if (projects.length === 1) return say(count === 1 ? 'summary.only' : 'summary.onlyNot')
  if (total === 1) return say(count === 1 ? 'summary.single' : 'summary.singleNot')
  const all = unknown + waiting === 0 ? 'summary.all' : 'summary.several'
  return say(count === 0 ? 'summary.none' : count === total ? all : 'summary.some', { count: figure(count), total: figure(total) })
}

/** With a slash for a folder. */
export const nameOf = ({ path, folder }: Pick<Item, 'path' | 'folder'>): string => folder ? `${path}/` : path

/** With its size, where that is worth telling. */
export const itemName = (say: Say, item: Item): string =>
  item.folder && item.bytes > 0 || item.bytes >= WORTH ? say('withSize', { thing: nameOf(item), size: size(item.bytes) }) : nameOf(item)

/** Checkouts that DSH made for threads. */
export const worktrees = (names: readonly string[]): boolean => names.length > 0 && names.every(name => name.startsWith(WORKTREES))

/** Names that the engine may have cut off. */
export const some = (say: Say, names: readonly string[]): string =>
  names.length < NAMED ? say.names(names, names.length, 6) : say('andOthers', { names: names.slice(0, 5).join(', ') })

/** One sentence about all that is only on this computer, or nothing. */
function onlyHere(say: Say, things: readonly (readonly [text: string, count: number])[]): string {
  const some = things.filter(([, count]) => count > 0)
  const total = some.reduce((sum, [, count]) => sum + count, 0)
  return total === 0 ? '' : say(total === 1 ? 'only.hereOne' : 'only.here', { things: listed(some.map(([text]) => text)) })
}

/** "1 private file", "2 ignored folders (55 MB)". `count`: there can be more than are listed. */
function counted(say: Say, kind: 'private' | 'ignored', items: readonly Item[], count = items.length): readonly [string, number] {
  const folders = items.filter(({ folder }) => folder).length
  const thing = folders > 0 && folders < count ? say(`${kind}Both`, { count: figure(count) }) : say.count(`${kind}${folders > 0 ? 'Folders' : 'Files'}`, count)
  return [sum(items) < WORTH ? thing : say('withSize', { thing, size: size(sum(items)) }), count]
}

/** These are told in one sentence, with their numbers. */
const THINGS = ['commits', 'changed', 'untracked', 'hidden', 'stash'] as const satisfies readonly (Kind & Counted)[]

/** The others have a sentence of their own. */
function sentence(say: Say, { kind, count, names }: Reason, { server }: Report): string {
  const [name = ''] = names
  switch (kind) {
    case 'commits': case 'changed': case 'untracked': case 'hidden': case 'stash': return ''
    case 'offline': case 'refused': return say(kind, { host: names.length > 0 ? listed(names) : server?.host ?? say('theServer') })
    case 'closed': return say.here(kind)
    case 'unfinished': case 'otherHistory': return say(kind, { name: listed(names) })
    case 'inside': return worktrees(names) ? say.count('worktrees', count, { name: last(name) }) : say.count(kind, count, { name })
    case 'loose': case 'insideUnknown': return say.count(kind, count, { name })
    case 'checkouts': return say.count(kind, count)
    default: return say(kind)
  }
}

/** One line that says how a project is. */
export function statement(say: Say, report: Report, disk: string | null = null): string {
  const { state, reasons, hosts, private: secrets, onlyHereCount, tags } = report
  switch (state) {
    case 'noGit': return say('noProject')
    case 'empty': return say(state)
    case 'missing': return disk === null ? say(state) : say('notConnected', { disk })
    case 'backedUp': return sentences(
      hosts.length > 0 ? say('on.server', { hosts: listed(hosts) }) : say('on.some'),
      // This would be lost with the folder, although all work is on the server.
      onlyHere(say, [counted(say, 'private', secrets), counted(say, 'ignored', report.onlyHere, onlyHereCount), [say.count('tags', tags.length), tags.length]]))
    default: return sentences(
      ...reasons.map(reason => sentence(say, reason, report)),
      onlyHere(say, THINGS.map((thing) => {
        const count = reasons.find(({ kind }) => kind === thing)?.count ?? 0
        return [say.count(thing, count), count]
      })))
  }
}

/** The same, with what happens to it right now. */
export function said(say: Say, { report, problem, doing, working, disk }: Omit<Project, 'id' | 'title' | 'path' | 'uses' | 'threads' | 'usedAt' | 'archivedAt'>): string {
  if (doing === 'removing' || doing === 'clearing') return say(doing)
  if (report === null) return doing === 'checking' ? say('looking') : problem === null ? say('waiting') : ''
  // Nobody knows whether this is still true.
  if (working && report.state === 'backedUp') return say('atWorkSafe')
  return sentences(statement(say, report, disk), report.state === 'backedUp' && stays(say, report), working && say('atWork'))
}

/** A server that keeps all of them from being checked. One sentence is enough for that. */
export function commonCause(say: Say, projects: readonly Looked[]): string | null {
  const causes = new Set(projects.map(({ report }) => (
    report !== null && report.reasons.length > 0 && report.reasons.every(({ kind }) => kind === 'offline' || kind === 'refused') ? statement(say, report) : null)))
  const [cause = null] = causes
  return projects.length > 1 && causes.size === 1 ? cause : null
}

/** A key that was pushed by mistake. Nothing is lost with the project, but somebody has to know. */
export const exposed = (say: Say, report: Report | null): string | null => {
  const count = report?.exposed.length ?? 0
  return count === 0 ? null : say.count('exposed', count, count < NAMED ? {} : { count: `${NAMED}+` })
}

/** Why a project has to stay, or nothing. */
export function stays(say: Say, { stays, partOf, checkoutOf }: Report): string | null {
  return stays === null ? null : say('staysHere', { why: say(`stays.${stays}`, { name: last(partOf ?? checkoutOf ?? '') }) })
}

/** How the branch on the server compares. */
export function matched(say: Say, { server, state, reasons }: Report): string {
  if (server === null) return ''
  const { match, ahead, behind, host } = server
  if (match === 'ahead') return say.count('match.ahead', ahead)
  if (match === 'behind') return say.count('match.behind', behind)
  if (match === 'missing') return say(state === 'backedUp' ? 'match.missingSafe' : 'match.missing')
  const silent = match === 'unknown' && reasons.some(({ kind, names }) => (kind === 'offline' || kind === 'refused') && (names.length === 0 || names.includes(host)))
  return say(silent ? 'match.silent' : `match.${match}`)
}

/** Everything that is gone once the Trash is emptied. What takes the most space comes first. */
export function loses(say: Say, { private: secrets, onlyHere, onlyHereCount, tags, snapshots }: Report): string[] {
  const named = (item: Item) => itemName(say, item)
  const more = onlyHereCount - onlyHere.length
  return [
    ...onlyHere.map(named), ...more > 0 ? [say('smallerFiles', { count: figure(more) })] : [],
    ...secrets.map(named), ...tags.map(name => say('tag', { name })),
    ...snapshots.count > 0 ? [say.count('snapshotsLost', snapshots.count)] : [],
  ]
}

/** What to tell the agent that somebody wants to back a project up with. They read it before they send it. */
export const backUpPrompt = (say: Say, report: Report): string => say('backUpPrompt', { found: statement(say, report) })

/** Gets a project that is not in the Trash any more. */
export const cloneCommand = ({ address, branch }: NonNullable<Removed['server']>, path: string): string => command('git', 'clone', '--branch', branch, '--', address, path)

/** Why a cleanup leaves an archived project alone. */
export function waitsFor(say: Say, { why, service = '', names = [], count = names.length, problem }: Waiting): string {
  if (why === 'failed') return problem === undefined ? say('why.unknown') : wrong(say, problem)
  if (why === 'private' && count > 0) return say(count === 1 ? 'only.hereOne' : 'only.here', { things: say.names(names, count) })
  return say(`why.${why}`, { service })
}

export function wrong(say: Say, { code, message }: Problem): string {
  switch (code) {
    case 'unreadable': return say.here('closed')
    case 'refused': return say.here('refusedTrash')
    case 'missing': return say('gone')
    case 'stays': return say('invalid', { message })
    case 'busy': return message === 'Squeaky' ? say('busySelf') : say(code, { message })
    default: return say(code, { message }).trim()
  }
}
