/** What is known about a project, in words, and what can be done with it. */
import { listed, type Say } from './format.ts'
import type { Counted, Key } from './locales.ts'
import type { Problem } from './state.ts'
import type { Item, Kind, Project, Reason, Report, There } from './types.ts'

export type Group = 'backedUp' | 'notBackedUp' | 'unknown' | 'nothing' | 'waiting'

export function groupOf({ report, problem }: Pick<Project, 'report' | 'problem'>): Group {
  if (report === null) return problem === null ? 'waiting' : 'unknown'
  switch (report.state) {
    case 'backedUp': return 'backedUp'
    case 'empty': return 'nothing'
    case 'unknown': case 'missing': return 'unknown'
    case 'notBackedUp': case 'noGit': return 'notBackedUp'
  }
}

/** Whether it can go to the Trash. */
export const removable = ({ report }: Pick<Project, 'report'>): boolean => report?.state === 'backedUp' && report.stays === null

/** What is gone for good once the Trash is emptied. */
export const loses = (report: Report): Item[] => [...report.private, ...report.onlyHere]
export const losesCount = (report: Report): number => report.private.length + report.onlyHereCount

export const cacheBytes = (report: Report | null): number => report?.caches.reduce((sum, { bytes }) => sum + bytes, 0) ?? 0

/** The last part of a path, with a slash for a folder. */
export const nameOf = ({ path, folder }: Pick<Item, 'path' | 'folder'>): string => folder ? `${path}/` : path

/** These can be counted; the others are whole sentences. */
const THINGS = ['commits', 'changed', 'untracked', 'hidden', 'stash'] as const satisfies readonly (Kind & Counted)[]
const COUNTED = ['inside', 'checkouts'] as const satisfies readonly (Kind & Counted)[]
const isThing = (kind: Kind): kind is typeof THINGS[number] => (THINGS as readonly Kind[]).includes(kind)
const isCounted = (kind: Kind): kind is typeof COUNTED[number] => (COUNTED as readonly Kind[]).includes(kind)

function sentence(say: Say, { kind, count }: Reason, server: There | null): string {
  if (isCounted(kind)) return say.count(kind, count)
  return say(kind as Key, { host: server?.host ?? 'The server' })
}

/** One line that says how a project is. */
export function statement(say: Say, { report }: Pick<Project, 'report'>): string {
  if (report === null) return say('waiting')
  const { state, reasons, server } = report
  if (state === 'noGit') return say('noProject')
  if (state === 'empty' || state === 'missing') return say(state)
  if (state === 'backedUp') return [server === null ? '' : say('on.server', { host: server.host }), onlyHere(say, report)].filter(Boolean).join(' ')
  const things = THINGS.flatMap(kind => reasons.filter(reason => reason.kind === kind))
  const total = things.reduce((sum, { count }) => sum + count, 0)
  return [
    ...reasons.filter(({ kind }) => !isThing(kind)).map(reason => sentence(say, reason, server)),
    ...things.length === 0 ? [] : [say(total === 1 ? 'only.hereOne' : 'only.here', { things: listed(things.map(({ kind, count }) => say.count(kind as typeof THINGS[number], count))) })],
  ].join(' ')
}

/** What would be lost with the folder, although all work is on the server. */
export function onlyHere(say: Say, { private: secrets, onlyHereCount }: Report): string {
  return [
    secrets.length > 0 ? say.count('private', secrets.length) : '',
    onlyHereCount > 0 ? say.count('others', onlyHereCount) : '',
  ].filter(Boolean).join(' ')
}

/** Why a project has to stay, or nothing. */
export function stays(say: Say, { report }: Pick<Project, 'report'>): string | null {
  if (report === null || report.stays === null) return null
  const whole = report.partOf ?? report.checkoutOf
  return say(`stays.${report.stays}`, { name: whole?.split('/').at(-1) ?? '' })
}

/** How the branch on the server compares. */
export function matched(say: Say, { match, ahead, behind }: There): string {
  if (match === 'ahead') return say.count('match.ahead', ahead)
  if (match === 'behind') return say.count('match.behind', behind)
  return say(`match.${match}`)
}

export function wrong(say: Say, { code, message }: Problem): string {
  if (code === 'unreadable') return say.here('unreadable_folder')
  if (code === 'refused') return say.here('refused_trash')
  const key: Key = code === 'missing' ? 'gone' : code === 'stays' ? 'invalid' : code
  return say(key, { message }).trim()
}
