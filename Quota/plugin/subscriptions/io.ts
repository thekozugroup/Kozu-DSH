// What the engine reaches outside itself, so tests can replace it, and its small store in dataDir.
import { execFile } from 'node:child_process'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PoolRule, SubscriptionProvider } from '../client/types'

export interface Io {
  fetch: typeof fetch
  env: Record<string, string | undefined>
  home: string
  now(): number
  /** code: null when the program could not be run or did not end. */
  exec(program: string, args: string[]): Promise<{ code: number | null; stdout: string }>
  /** Where a sign-in may be answered. The providers only accept these. */
  ports: Record<SubscriptionProvider, number[]>
}
export const realIo: Io = {
  ports: { codex: [1455, 1457], grok: [56121] },
  fetch: (...args) => fetch(...args),
  env: process.env,
  home: homedir(),
  now: Date.now,
  // execFile reports some failures by throwing, such as EPERM.
  exec: (program, args) => new Promise<{ code: number | null; stdout: string }>((resolve) => {
    execFile(program, args, { timeout: 5_000, maxBuffer: 16 << 20 }, (error, stdout) => {
      const code = error === null ? 0 : error.code
      resolve({ code: typeof code === 'number' ? code : null, stdout })
    })
  }).catch(() => ({ code: null, stdout: '' })),
}

/** The part of DSH's `ctx.credentials` used here. modifyRecord holds a lock shared by every DSH process. */
export interface Credentials {
  readRecord(key: string): Promise<CredentialRecord | undefined>
  listRecords(): Promise<readonly { key: string }[]>
  modifyRecord(key: string, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined>
  deleteRecord(key: string): Promise<void>
}
export interface CredentialRecord { kind: string; payload?: unknown }

/** One account in Quota. It is an own login while DSH's credential store has a record for it. No secrets here. */
export interface Account {
  id: string
  provider: SubscriptionProvider
  name: string
  /** codex-cli: the Codex app renews this login and Quota only reads it. null: it is Quota's own. */
  from: 'codex-cli' | null
  paused: boolean
  /** Whether it may go on with paid credits once its plan is used up. */
  credits?: boolean
}
/** A reset that was sent. `sent`: outcome unknown. `open`: it was not used after all. */
export interface Attempt { accountId: string; creditId: string; requestId: string; at: number; state: 'sent' | 'used' | 'open' }
/** Without a `chat` it is the latest pick, which new chats start with. An `account` of null: none was picked. */
export interface Choice { provider: SubscriptionProvider; chat: string | null; account: string | null; fast: boolean }
/** `rules` holds the providers that do not have the usual one, `soonest`. */
interface State { accounts: Account[]; attempts: Attempt[]; rules: { provider: SubscriptionProvider; rule: PoolRule }[]; choices: Choice[] }

/** SQLite because several DSH processes share dataDir, and an attempted reset must be on disk before it is sent. */
export class Store {
  private readonly db: DatabaseSync

  constructor(folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    chmodSync(folder, 0o700)
    const file = join(folder, 'subscriptions.db')
    closeSync(openSync(file, 'a', 0o600))
    this.db = new DatabaseSync(file, { timeout: 5_000 })
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA fullfsync = ON; CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
  }

  read<K extends keyof State>(key: K): State[K] {
    const row = this.db.prepare('SELECT value FROM state WHERE key = ?').get(key) as { value: string } | undefined
    return row === undefined ? [] as unknown as State[K] : JSON.parse(row.value)
  }

  update<K extends keyof State>(key: K, change: (current: State[K]) => State[K]): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const next = JSON.stringify(change(this.read(key)))
      this.db.prepare('INSERT INTO state VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, next)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() { this.db.close() }
}
