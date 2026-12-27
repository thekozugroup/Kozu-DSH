// Where access tokens come from: another app's file (followed) or Quota's own login (own).
//
// Refresh tokens work once. If two apps renew the same login, the provider can sign the user out of both. So a
// followed login is only ever read, and its refresh token never leaves the file: `Followed` has no place for it.
// Own logins live in DSH's credential store, whose lock lets one DSH process renew at a time.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki and opencodex (c) 2026 opencodex contributors, both MIT.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ErrorCode, SubscriptionProvider } from '../client/types'
import { quotaError } from '../lib/failure.js'
import type { Account, CredentialRecord, Credentials, Io } from './io'
import { opencodexRunning } from './opencodex'
import { expiry, type Grant, hash, identify, type Identity, refresh, tokenUrl } from './providers'

export interface Followed extends Identity {
  provider: SubscriptionProvider
  from: 'opencodex' | 'codex-cli'
  access: string
  expires: number
  /** opencodex itself reads this one from another app. */
  borrowed: boolean
  at: { file: string; path: string[] }
}
export interface Own extends Grant {
  renewedAt: number
  /** Hash of the access token opencodex had when this login was moved from it; null when signed in through Quota. */
  moved: string | null
  /** The last renewal did not work. Kept here so that no process sends the refresh token again before `until`. */
  failed?: { until: number; code: ErrorCode; message: string }
}

export const APPS = { opencodex: 'opencodex', 'codex-cli': 'the Codex app' } as const
export const opencodexHome = (io: Io) => io.env.OPENCODEX_HOME?.trim() || join(io.home, '.opencodex')
export const recordKey = (id: string) => `dsh-quota/${id}`
export const asRecord = (own: Own): CredentialRecord => ({ kind: 'grant', payload: own })
export function asOwn(record: CredentialRecord | undefined): Own | null {
  const own = record?.payload as Own | undefined
  return record?.kind === 'grant' && typeof own?.access === 'string' && typeof own.refresh === 'string' && typeof own.expires === 'number' ? own : null
}

/** Codex tokens last long and Grok's do not, but five minutes is enough for both. */
const RENEW_EARLY = 5 * 60_000
/** A token about to end can end while the request is on its way. */
const MARGIN = 30_000
/** Without a clear answer the refresh token may be spent, so it is not sent again at once. */
const RETRY_AFTER = 60_000
/** A refusal can pass, so it does not count for ever. A token renewed since then is not renewed again for it. */
const REFUSED_FOR = 10 * 60_000

export class Logins {
  /** Access tokens the provider has refused, and until when that counts. */
  private readonly refused = new Map<string, number>()
  /** What came of a renewal, until it is written, with the refresh token that was sent. */
  private readonly unsaved = new Map<string, { sent: string; own: Own }>()
  private readonly files = new Map<string, any>()
  /** Of the files `followed` looked at last. */
  private readonly unreadable = new Set<string>()

  constructor(private readonly io: Io, private readonly credentials: Credentials) {}

  /**
   * Logins other apps on this Mac keep, by account id. Of several for one account, the one that lasts longest, and
   * none the provider has just refused. `only` opencodex: all it could renew, refused or not.
   */
  followed(only?: 'opencodex'): Map<string, Followed> {
    this.unreadable.clear()
    const found = new Map<string, Followed>()
    const add = (provider: SubscriptionProvider, from: Followed['from'], at: Followed['at'], login: { access: unknown; expires?: unknown; email?: unknown; account?: unknown; borrowed?: boolean }) => {
      if (typeof login.access !== 'string' || (only === undefined && this.isRefused(login.access))) return
      const identity = identify(provider, login.access, login)
      if (identity === null) return
      const expires = expiry(login.access) ?? (typeof login.expires === 'number' ? login.expires : 0)
      if (expires > (found.get(identity.id)?.expires ?? -1)) {
        found.set(identity.id, { ...identity, provider, from, access: login.access, expires, borrowed: login.borrowed === true, at })
      }
    }
    const codexAccounts = join(opencodexHome(this.io), 'codex-accounts.json')
    for (const [key, entry] of Object.entries<any>(this.json(codexAccounts) ?? {})) {
      const login = entry?.credential
      if (login) add('codex', 'opencodex', { file: codexAccounts, path: [key, 'credential'] }, { access: login.accessToken, expires: login.expiresAt, account: login.chatgptAccountId, borrowed: login.sourceAuthPath !== undefined })
    }
    const auth = join(opencodexHome(this.io), 'auth.json')
    for (const [name, provider] of [['chatgpt', 'codex'], ['xai', 'grok']] as const) {
      const accounts = this.json(auth)?.[name]?.accounts
      for (const [index, entry] of (Array.isArray(accounts) ? accounts : []).entries()) {
        const login = entry?.credential
        if (login) add(provider, 'opencodex', { file: auth, path: [name, 'accounts', String(index), 'credential'] }, { access: login.access, expires: login.expires, email: login.email, account: login.accountId, borrowed: login.source === 'local-cli' })
      }
    }
    if (only === undefined) {
      const file = join(this.io.env.CODEX_HOME?.trim() || join(this.io.home, '.codex'), 'auth.json')
      const login = this.json(file)?.tokens
      if (login) add('codex', 'codex-cli', { file, path: ['tokens'] }, { access: login.access_token, account: login.account_id })
    }
    return found
  }

  /** The owner may be writing the file right now: then what it said before still holds. */
  private json(file: string): any {
    try {
      this.files.set(file, JSON.parse(readFileSync(file, 'utf8')))
    } catch (error: any) {
      if (error?.code === 'ENOENT') this.files.delete(file)
      else this.unreadable.add(file)
    }
    return this.files.get(file)
  }

  async own(id: string): Promise<Own | null> {
    return asOwn(await this.credentials.readRecord(recordKey(id)))
  }

  /** A token that should work now. Fails with needs_login, owner_running or upstream_failed. */
  async access(account: Account): Promise<{ access: string; upstream: string | null; plan: string | null }> {
    const { id, provider } = account
    const known = (access: string) => ({ access, upstream: null, plan: null, ...identify(provider, access) })
    const own = await this.own(id)
    if (own === null) {
      if (account.from === null) throw quotaError('needs_login', `Quota no longer has the login of ${account.name}. Sign in again.`)
      const login = this.followed().get(id)
      if (login === undefined || login.expires - this.io.now() < MARGIN) {
        throw quotaError('needs_login', `The login of ${account.name} no longer works and only ${APPS[account.from]} may renew it. Use it there once, or sign in here.`)
      }
      return { access: login.access, upstream: login.upstream, plan: login.plan }
    }
    const refused = this.isRefused(own.access)
    if (own.refresh === '' || (refused && this.io.now() - own.renewedAt < REFUSED_FOR)) {
      throw quotaError('needs_login', `The login of ${account.name} has ended. Sign in again.`)
    }
    if (!refused && own.expires - this.io.now() > RENEW_EARLY) return known(own.access)
    try {
      return known((await this.renew(account, own)).access)
    } catch (error: any) {
      if (error?.code !== 'needs_login' && !refused && own.expires - this.io.now() > MARGIN) return known(own.access)
      throw error
    }
  }

  /** The provider said no to this token. Nothing happens until the account is used again. */
  refuse(access: string) {
    for (const [token, until] of this.refused) if (until <= this.io.now()) this.refused.delete(token)
    this.refused.set(access, this.io.now() + REFUSED_FOR)
  }
  private isRefused(access: string) { return (this.refused.get(access) ?? 0) > this.io.now() }

  /** `seen` is the login the caller found too old. If the stored one has another token by now, another process renewed it. */
  private async renew(account: Account, seen: Own): Promise<Own> {
    const { id, provider } = account
    const waits = ({ failed }: Own) => failed !== undefined && failed.until > this.io.now()
    if (waits(seen)) throw quotaError(seen.failed!.code, seen.failed!.message)
    // Before the lock, which every credential of DSH waits for.
    const url = await tokenUrl(this.io, provider)
    // The result is on disk before anything uses it, and no other process can renew in between.
    const record = await this.credentials.modifyRecord(recordKey(id), async (current) => {
      const stored = asOwn(current)
      if (stored === null) return undefined
      const unsaved = this.unsaved.get(id)
      const own = unsaved?.sent === stored.refresh ? unsaved.own : stored
      if (own.access !== seen.access || own.refresh === '' || waits(own)) return own === stored ? undefined : asRecord(own)
      const next = await this.attempt(account, own, url)
      this.unsaved.set(id, { sent: own.refresh, own: next })
      return asRecord(next)
    }).catch(() => { throw quotaError('internal', `The renewed login of ${account.name} could not be saved.`) })
    this.unsaved.delete(id)
    const own = asOwn(record)
    if (own === null || own.refresh === '') throw quotaError('needs_login', `The login of ${account.name} has ended. Sign in again.`)
    if (own.access === seen.access && own.failed) throw quotaError(own.failed.code, own.failed.message)
    return own
  }

  /** Never fails: whatever happened has to be written down. */
  private async attempt(account: Account, own: Own, url: string): Promise<Own> {
    const failed = ({ code, message }: { code: ErrorCode; message: string }) => ({ ...own, failed: { until: this.io.now() + RETRY_AFTER, code, message } })
    const blocked = own.moved === null ? null : await this.mayNotRenewMoved(account, own)
    if (blocked !== null) return failed(blocked)
    try {
      const { access, refresh: next, expires } = await refresh(this.io, account.provider, url, own.refresh)
      return { access, refresh: next, expires, renewedAt: this.io.now(), moved: own.moved }
    } catch (error: any) {
      return error.code === 'needs_login' ? { ...own, refresh: '' } : failed(error)
    }
  }

  private async mayNotRenewMoved({ id, name }: Account, own: Own): Promise<{ code: ErrorCode; message: string } | null> {
    const held = this.followed('opencodex').get(id)
    if (held !== undefined && own.renewedAt === 0 && hash(held.access) !== own.moved) {
      return { code: 'needs_login', message: `opencodex renewed ${name} after you moved it to Quota. Sign in again.` }
    }
    const running = held !== undefined || this.unreadable.size > 0 ? await opencodexRunning(this.io) : null
    return running === null ? null : { code: 'owner_running', message: `${running} Until then Quota does not renew ${name}.` }
  }

  /** Accounts moved to Quota that opencodex could still renew with its old copy. */
  async movedButHeld(accounts: Account[]): Promise<Account[]> {
    const held = this.followed('opencodex')
    const unsure = this.unreadable.size > 0
    const moved = await Promise.all(accounts.map(async ({ id }) => (unsure || held.has(id)) && (await this.own(id))?.moved != null))
    return accounts.filter((_, index) => moved[index])
  }
}
