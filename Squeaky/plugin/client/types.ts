/** What the engine, the Host half and the page say to each other. Times are epoch milliseconds, sizes are bytes. */

/** From the engine: up to `internal`. From the Host half: the rest. */
export type ErrorCode =
  | 'invalid' | 'missing' | 'unreadable' | 'no_git' | 'git' | 'stays' | 'busy' | 'busy_unknown'
  | 'not_backed_up' | 'changed' | 'no_trash' | 'exists' | 'refused' | 'internal'
  | 'core_unavailable' | 'denied' | 'working' | 'scheduled' | 'other_dsh' | 'expired'

export interface Failure { code: ErrorCode, message: string }

export type Result<T> = { ok: true, value: T } | { ok: false, error: Failure & { details: object } }

export type State = 'backedUp' | 'notBackedUp' | 'unknown' | 'noGit' | 'empty' | 'missing'

/** Up to `checkouts` something is only on this computer. After that it is not known. */
export type Kind =
  | 'changed' | 'untracked' | 'hidden' | 'stash' | 'commits' | 'unfinished' | 'noCommits' | 'noServer' | 'localServer' | 'inside' | 'checkouts'
  | 'offline' | 'refused' | 'away' | 'unreadable' | 'unanswered' | 'tooLarge' | 'largeFiles' | 'otherHistory' | 'insideUnknown'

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

/** The branch on the server that belongs to the one checked out here. */
export interface There {
  host: string
  project: string
  branch: string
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
  private: Item[]
  /** Private names that are in Git all the same. */
  exposed: string[]
  /** Everything else that is only here and that no tool makes again. */
  onlyHere: Item[]
  onlyHereCount: number
  tags: string[]
  /** Files that look like somebody tried something out. */
  scratch: Item[]
  caches: Item[]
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
  server: { host: string, project: string, branch: string } | null
  commit: string | null
  /** `hidden`: nobody knows where in the Trash it is. `gone`: the Trash was emptied. */
  place: 'trash' | 'hidden' | 'gone'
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

/** What a cleanup would remove, or did. */
export interface Tidied {
  threads: number
  projects: { title: string, path: string, bytes: number }[]
  caches: { title: string, path: string, bytes: number }[]
  /** Logs and folders for temporary files that nobody uses any more. */
  leftovers: { count: number, bytes: number }
  /** Archived projects that stay until somebody has a look at them. */
  waiting: { title: string, path: string, why: 'notBackedUp' | 'private' | 'stays' | 'unknown' }[]
  /** Threads that DeepSeek Harness only lets go of after it was started again. */
  later: number
}

export interface Preview extends Tidied { ticket: string }

export interface CleanupState {
  running: boolean
  /** Nothing: it does not run by itself. */
  next: number | null
  last: (Tidied & { at: number, bytes: number, failed: number }) | null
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
  /** What threads keep in their folders for temporary files. */
  temporary: { threads: number, bytes: number }
  removed: Removed[]
  cleanup: CleanupState
}

/** Several things were tried. */
export interface Outcome {
  done: string[]
  failed: (Failure & { id: string, title: string })[]
  bytes: number
}

/** Caches or throwaway files that were taken away from a project. */
export interface Cleared {
  bytes: number
  gone: string[]
  kept: (Failure & { path: string })[]
}

/** What the page may ask the Host half for. */
export interface Methods {
  /** `looking`: somebody just came to the page. Only the revision comes back when nothing changed. */
  view: { params: { seen?: string | undefined, looking?: boolean }, value: View | { revision: string } }
  /** Ask the servers, no matter what is known. Without `ids`: for every project. */
  check: { params: { ids?: string[] }, value: null }
  remove: { params: { items: { id: string, seen: string }[] }, value: Outcome }
  restore: { params: { ids: string[] }, value: Outcome }
  dismiss: { params: { id: string }, value: null }
  clear: { params: { id: string, names?: string[] }, value: Cleared }
  discard: { params: { id: string, names: string[] }, value: Cleared }
  reveal: { params: { id: string }, value: null }
  'reveal.removed': { params: { id: string }, value: null }
  'temporary.clear': { params: object, value: { count: number, bytes: number } }
  'cleanup.preview': { params: object, value: Preview }
  'cleanup.use': { params: { ticket: string }, value: NonNullable<CleanupState['last']> }
}
