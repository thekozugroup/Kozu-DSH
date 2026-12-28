// Where access tokens come from: the Codex app's file (followed) or Quota's own login (own).
//
// Refresh tokens work once. If two apps renew the same login, the provider can sign the user out of both. So a
// followed login is only ever read, and its refresh token never leaves the file: `Followed` has no place for it.
// Own logins live in DSH's credential store, whose lock lets one DSH process renew at a time.
// Adapted from the projects named in THIRD_PARTY_NOTICES.md.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ErrorCode } from '../client/types'
import { quotaError } from '../lib/failure.js'
import type { Account, CredentialRecord, Credentials, Io } from './io'
import { expiry, type Grant, identify, type Identity, NAMES, refresh, tokenUrl } from './providers'

export interface Followed extends Identity {
  access: string
  expires: number
}
export interface Own extends Grant {
  renewedAt: number
  /** The last renewal did not work. Kept here so that no process sends the refresh token again before `until`. */
  failed?: { until: number; code: ErrorCode; message: string }
}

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
  /** What the Codex app's file said last. */
  private file: any

  constructor(private readonly io: Io, private readonly credentials: Credentials) {}

  /** The login the Codex app keeps on this Mac, unless the provider has just refused it. */
  followed(): Followed | null {
    try {
      this.file = JSON.parse(readFileSync(join(this.io.env.CODEX_HOME?.trim() || join(this.io.home, '.codex'), 'auth.json'), 'utf8'))
    } catch (error: any) {
      // The app may be writing the file right now: then what it said before still holds.
      if (error?.code === 'ENOENT') this.file = undefined
    }
    const { access_token: access, account_id: account } = this.file?.tokens ?? {}
    if (typeof access !== 'string' || this.isRefused(access)) return null
    const identity = identify('codex', access, { account })
    return identity && { ...identity, access, expires: expiry(access) ?? 0 }
  }

  async own(id: string): Promise<Own | null> {
    return asOwn(await this.credentials.readRecord(recordKey(id)))
  }

  /**
   * A token that should work now. Fails with needs_login, owner_running or upstream_failed.
   * @param lasting - it is for another computer, which cannot renew it: at least half of its life should be left.
   */
  async access(account: Account, lasting = false): Promise<{ access: string; expires: number; upstream: string | null; plan: string | null }> {
    const { id, provider } = account
    const known = ({ access, expires }: Own) => ({ access, expires, upstream: null, plan: null, ...identify(provider, access) })
    const own = await this.own(id)
    if (own === null) {
      if (account.from === null) throw quotaError('needs_login', `Quota no longer has the login of a ${NAMES[account.provider]} account. Sign in again.`)
      const login = this.followed()
      if (login?.id !== id || login.expires - this.io.now() < MARGIN) {
        throw quotaError('needs_login', `The login of a ${NAMES[account.provider]} account no longer works and only the Codex app may renew it. Use it there once, or sign in here.`)
      }
      return login
    }
    const refused = this.isRefused(own.access)
    const left = own.expires - this.io.now()
    // One that was renewed early and in vain still works until its token ends.
    const isFinal = own.refresh === ''
    // Nothing of it is worth anything any more, whatever its date says.
    if (isFinal && refused && own.expires > 0) {
      await this.credentials.modifyRecord(recordKey(id), async current => asOwn(current)?.access === own.access ? asRecord({ ...own, expires: 0 }) : undefined).catch(() => {})
    }
    if ((isFinal && (refused || left <= RENEW_EARLY)) || (refused && this.io.now() - own.renewedAt < REFUSED_FOR)) {
      throw quotaError('needs_login', `The login of a ${NAMES[account.provider]} account has ended. Sign in again.`)
    }
    if (!refused && (isFinal || left > (lasting ? Math.max(RENEW_EARLY, (own.expires - own.renewedAt) / 2) : RENEW_EARLY))) return known(own)
    try {
      return known(await this.renew(account, own))
    } catch (error: any) {
      if (!refused && own.expires - this.io.now() > (error?.code === 'needs_login' ? RENEW_EARLY : MARGIN)) return known(own)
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
    }).catch(() => { throw quotaError('internal', `The renewed login of a ${NAMES[account.provider]} account could not be saved.`) })
    this.unsaved.delete(id)
    const own = asOwn(record)
    if (own === null || own.refresh === '') throw quotaError('needs_login', `The login of a ${NAMES[account.provider]} account has ended. Sign in again.`)
    if (own.access === seen.access && own.failed) throw quotaError(own.failed.code, own.failed.message)
    return own
  }

  /** Never fails: whatever happened has to be written down. */
  private async attempt(account: Account, own: Own, url: string): Promise<Own> {
    const failed = ({ code, message }: { code: ErrorCode; message: string }) => ({ ...own, failed: { until: this.io.now() + RETRY_AFTER, code, message } })
    try {
      const { access, refresh: next, expires } = await refresh(this.io, account.provider, url, own.refresh)
      return { access, refresh: next, expires, renewedAt: this.io.now() }
    } catch (error: any) {
      return error.code === 'needs_login' ? { ...own, refresh: '' } : failed(error)
    }
  }
}
