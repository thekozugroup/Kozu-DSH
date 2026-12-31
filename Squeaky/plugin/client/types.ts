/** What the engine, the Host half and the page say to each other. Times are epoch milliseconds, sizes are bytes. */

/** From the engine: up to `internal`. From the Host half: the rest. */
export type ErrorCode =
  | 'invalid' | 'missing' | 'unreadable' | 'no_git' | 'git' | 'stays' | 'busy' | 'busy_unknown'
  | 'not_backed_up' | 'changed' | 'no_trash' | 'trash_refused' | 'exists' | 'refused' | 'internal'
  | 'core_unavailable' | 'denied' | 'working' | 'scheduled' | 'other_dsh' | 'expired' | 'disk_full'

export interface Failure { code: ErrorCode, message: string }

export type Result<T> = { ok: true, value: T } | { ok: false, error: Failure & { details: object } }

export type State = 'backedUp' | 'notBackedUp' | 'unknown' | 'noGit' | 'empty' | 'missing'

/** Up to `checkouts` something is only on this computer. After that it is not known. */
export type Kind =
  | 'changed' | 'untracked' | 'hidden' | 'stash' | 'commits' | 'unfinished' | 'noCommits' | 'noServer' | 'localServer' | 'inside' | 'loose' | 'checkouts'
  | 'offline' | 'refused' | 'away' | 'closed' | 'unreadable' | 'unanswered' | 'tooLarge' | 'largeFiles' | 'otherHistory' | 'insideUnknown'

export interface Reason {
  kind: Kind
  count: number
  /** Some of them. */
  names: string[]
  detail?: string
}

export type Secret = 'environment' | 'key' | 'signIn' | 'personal' | 'own'

/** A file or folder in a project that Git leaves out. */
export interface Item {
  path: string
  folder: boolean
  bytes: number
  why?: Secret
  /** Git was told to ignore it. */
  ignored: boolean
}

/** Things that are only counted, with some of their names. */
export interface Group { count: number, bytes: number, names: string[] }

/** Where a project is on a server. */
export interface Source {
  host: string
  project: string
  branch: string
  /** For `git clone`, without a password. */
  address: string
}

/** The branch on the server that belongs to the one checked out here. */
export interface There extends Source {
  id: string | null
  match: 'same' | 'ahead' | 'behind' | 'diverged' | 'missing' | 'unknown'
  ahead: number
  behind: number
}

export type Stays = 'home' | 'system' | 'dsh' | 'holdsProject' | 'holdsDisk' | 'part' | 'checkout' | 'notYours' | 'link'

/** What the engine found in a project's folder. */
export interface Report {
  path: string
  state: State
  reasons: Reason[]
  /** The whole project's folder, when this one is a part of it. */
  partOf: string | null
  /** The project's main folder, when this is one more checkout of it. */
  checkoutOf: string | null
  branch: string | null
  commit: { id: string, at: number, subject: string } | null
  push: { id: string, at: number } | null
  server: There | null
  /** The servers that have every commit: each of them, or else all together. */
  hosts: string[]
  private: Item[]
  /** Private names that are in Git all the same. */
  exposed: string[]
  /** Everything else that is only here and that no tool makes again. */
  onlyHere: Item[]
  onlyHereCount: number
  tags: string[]
  /** What programs wrote about their own work, such as logs. */
  traces: Group
  /** Commits that other tools keep under names of their own. */
  snapshots: Group
  /** Files that look like somebody tried something out. */
  scratch: Item[]
  /** The largest folders that the project's tools make again. */
  caches: Item[]
  /** How many there are in all, and how much is in them. */
  cacheCount: number
  cacheBytes: number
  bytes: number
  /** There is more than `bytes`. */
  partial: boolean
  changedAt: number | null
  syncedBy: string | null
  disks: string[]
  stays: Stays | null
  /** Stands for the names of everything that would be gone with the folder. */
  seen: string
  asked: boolean
  askedAt: number | null
  /** `caches` was not measured. */
  quick: boolean
  checkedAt: number
}

/** One folder that DeepSeek Harness has a project for. */
export interface Project {
  id: string
  title: string
  path: string
  /** The projects that use it. There is nearly always one. */
  uses: { id: string, title: string }[]
  /** Its conversations that are in the sidebar. */
  threads: string[]
  /** When somebody last wrote in one of them. */
  usedAt: number
  /** All of its threads are archived, since then. */
  archivedAt: number | null
  report: Report | null
  doing: 'waiting' | 'checking' | 'removing' | 'clearing' | null
  /** A thread is working in it, or was a moment ago. Until it is looked at again, nobody knows whether it is backed up. */
  working: boolean
  /** The disk it is on, when that is not connected. */
  disk: string | null
  /** Why the last thing that was tried did not work. */
  problem: Failure | null
}

/** A project that went to the Trash. */
export interface Removed {
  id: string
  title: string
  path: string
  at: number
  /** What the disk gets back once the Trash is emptied. */
  bytes: number
  server: Source | null
  commit: string | null
  /** `hidden`: nobody knows where in the Trash it is. `gone`: the Trash was emptied. `away`: its disk is not connected. */
  place: 'trash' | 'hidden' | 'gone' | 'away'
  disk: string | null
  /** Somebody wants it back, but has to take it out of the Trash themselves. */
  byHand: boolean
}

export type Often = 'off' | 'daily' | 'weekly' | 'monthly'

export interface Settings {
  scrubMode: boolean
  ownNames: string[]
  scratch: boolean
  scripts: boolean
  cleanup: Often
  /** In days. Nothing: these stay. */
  threadsAfter: number
  projectsAfter: number
  cachesAfter: number
}

/** An archived project that stays until somebody has a look at it. */
export interface Waiting {
  title: string
  path: string
  why: 'notBackedUp' | 'stays' | 'synced' | 'private' | 'offline' | 'unknown' | 'failed'
  /** What copies it to other devices. */
  service?: string
  /** Files that are only on this computer, and how many there are. */
  names?: string[]
  count?: number
  problem?: Failure
}

/** What a cleanup would remove, or did. */
export interface Tidied {
  threads: { title: string, project: string | null }[]
  projects: { title: string, path: string, bytes: number }[]
  caches: { title: string, path: string, bytes: number }[]
  /** Logs and folders for temporary files that nobody uses any more. */
  leftovers: { count: number, bytes: number }
  waiting: Waiting[]
  /** Threads that DeepSeek Harness only lets go of after it was started again. */
  later: number
}

export interface Preview extends Tidied {
  ticket: string
  /** When the next thing is old enough. */
  first: number | null
}

export interface CleanupState {
  running: boolean
  /** Nothing: it does not run by itself. */
  next: number | null
  last: (Tidied & { at: number, bytes: number, failed: (Failure & { title: string })[] }) | null
}

export interface View {
  /** Changes whenever something else in here does. */
  revision: string
  mac: boolean
  home: string
  /** There is a Git that can be used. */
  git: boolean
  /** Why the engine does not run. */
  stopped: string | null
  projects: Project[]
  /** Projects whose folder is on another computer. */
  elsewhere: number
  checking: { done: number, of: number } | null
  temporary: {
    /** What threads keep in their folders for temporary files. Nothing: that is not known yet. */
    held: { threads: number, bytes: number } | null
    /** What went to the Trash lately after threads that were archived. */
    moved: { at: number, names: string[] } | null
  }
  removed: Removed[]
  cleanup: CleanupState
}

/** Several things were tried. */
export interface Outcome {
  done: { id: string, title: string }[]
  failed: (Failure & { id: string, title: string })[]
  /** What went to the Trash, or came back from there. */
  bytes: number
  /** What the disk got back at once. */
  freed: number
  kept: Cleared['kept']
}

/** What the tools of one project can make again. */
export interface CacheSum { id: string, title: string, path: string, bytes: number }

/** Caches or throwaway files that were taken away from a project. */
export interface Cleared {
  bytes: number
  gone: string[]
  kept: (Failure & { path: string })[]
}

/** What the page may ask the Host half for. */
export interface Methods {
  /** `looking`: somebody just came to the window. `open`: the page is open. Only the revision comes back when nothing changed. */
  view: { params: { seen?: string | undefined, looking?: boolean, open?: boolean }, value: View | { revision: string } }
  /** Ask the servers, no matter what is known. Without `ids`: for every project. */
  check: { params: { ids?: string[] }, value: null }
  remove: { params: { items: { id: string, seen: string }[] }, value: Outcome }
  restore: { params: { ids: string[] }, value: Outcome }
  dismiss: { params: { id: string }, value: null }
  clear: { params: { id: string, names?: string[] }, value: Cleared }
  discard: { params: { id: string, names: string[] }, value: Cleared }
  reveal: { params: { id: string }, value: null }
  'reveal.removed': { params: { id: string }, value: null }
  /** Measures them all, the largest first. */
  caches: { params: object, value: CacheSum[] }
  'caches.clear': { params: { ids: string[] }, value: Outcome }
  'temporary.clear': { params: object, value: { count: number, bytes: number } }
  'cleanup.preview': { params: object, value: Preview }
  'cleanup.use': { params: { ticket: string }, value: NonNullable<CleanupState['last']> }
}
