// Using a reset. Two steps, both from the owner's page: prepare gives a ticket, use spends that one credit.
// A reset cannot be taken back, so an attempt is on disk before it is sent, and an unclear one is never sent again
// until the provider's own list shows what became of it.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki and opencodex (c) 2026 opencodex contributors, both MIT.
import { randomBytes, randomUUID } from 'node:crypto'
import type { ResetCredit, ResetTicket } from '../client/types'
import { quotaError } from '../lib/failure.js'
import type { Account, Io, Store } from './io'
import type { Logins } from './logins'
import type { Pool } from './pool'
import { type Credit, hash, NAMES, redeem, type Window } from './providers'

const TICKET_LASTS = 60_000
/** A credit still listed this long after an unclear attempt was not used. */
const SETTLED_AFTER = 10 * 60_000
/** Below this a reset would mostly be wasted. */
const WORTH_IT = 80
const ENDS_SOON = 3 * 24 * 60 * 60_000
const UNCLEAR = 'The last reset has no clear result yet. Wait until Quota knows more.'
const OVER = 'This confirmation is no longer valid. Start again.'

const reference = (creditId: string) => hash(creditId).slice(0, 16)

export class Resets {
  private readonly tickets = new Map<string, { accountId: string; creditId: string; madeAt: number; expiresAt: number }>()

  constructor(private readonly io: Io, private readonly store: Store, private readonly logins: Logins, private readonly pool: () => Pool) {}

  /** `problem`: why the account has no working login right now, if so. The page offers every reset that is not blocked. */
  view(id: string, problem: string | null): ResetCredit[] | null {
    const unusable = problem === 'needs_login' ? 'Sign in to this account first.' : problem !== null ? 'This account cannot be used right now.' : null
    return this.pool().snapshot(id)?.credits?.map(credit => ({ id: reference(credit.id), title: credit.title, expiresAt: credit.expiresAt, blocked: unusable ?? this.blocked(id, credit) })) ?? null
  }

  private blocked(id: string, credit: Credit): string | null {
    const now = this.io.now()
    const attempts = this.store.read('attempts').filter(attempt => attempt.accountId === id)
    if (attempts.some(({ state }) => state === 'sent')) return UNCLEAR
    if (attempts.some(({ state, creditId }) => state === 'used' && creditId === credit.id)) return 'This reset has been used.'
    if (credit.expiresAt !== null && credit.expiresAt <= now) return 'This reset has expired.'
    const windows = this.pool().snapshot(id)?.windows ?? []
    if (windows.length === 0 || windows.some(window => this.pool().isStale(id, window))) return 'Current usage is not known. Refresh first.'
    const endsSoon = credit.expiresAt !== null && credit.expiresAt - now < ENDS_SOON
    const worthIt = (endsSoon ? windows : [longest(windows)]).some(window => window.usedPercent >= WORTH_IT)
    return worthIt ? null : `Too early: less than ${WORTH_IT}% of the ${longest(windows).label.toLowerCase()} limit is used.`
  }

  /** What a new list says about earlier attempts. */
  settle(id: string, credits: Credit[] | null, askedAt: number) {
    if (credits === null || !this.store.read('attempts').some(({ accountId }) => accountId === id)) return
    const listed = new Set(credits.map(credit => credit.id))
    this.store.update('attempts', attempts => attempts.flatMap((attempt) => {
      if (attempt.accountId !== id || askedAt <= attempt.at) return [attempt]
      // Remembered for as long as another process can have a ticket from before it.
      if (!listed.has(attempt.creditId)) return askedAt - attempt.at > TICKET_LASTS ? [] : [{ ...attempt, state: 'used' }]
      return [attempt.state === 'sent' && askedAt - attempt.at > SETTLED_AFTER ? { ...attempt, state: 'open' } : attempt]
    }))
  }

  async prepare(account: Account, resetId: string): Promise<ResetTicket> {
    const asked = this.io.now()
    await this.pool().poll(account, true)
    // That may have been a poll already under way, from before the question.
    if ((this.pool().snapshot(account.id)?.at ?? 0) < asked) await this.pool().poll(account, true)
    const snapshot = this.pool().snapshot(account.id)
    if (snapshot === undefined || snapshot.at < asked || snapshot.credits === null) {
      throw this.pool().trouble(account.id) ?? quotaError('upstream_failed', `${NAMES[account.provider]} did not say which resets are left. Try again.`)
    }
    const credit = snapshot.credits.find(({ id }) => reference(id) === resetId)
    if (credit === undefined) throw quotaError('invalid', 'This reset is no longer available.')
    const blocked = this.blocked(account.id, credit)
    if (blocked !== null) throw quotaError(blocked === UNCLEAR ? 'reset_uncertain' : 'invalid', blocked)
    for (const [ticket, { accountId }] of this.tickets) if (accountId === account.id) this.tickets.delete(ticket)
    const ticket = randomBytes(32).toString('base64url')
    const expiresAt = asked + TICKET_LASTS
    this.tickets.set(ticket, { accountId: account.id, creditId: credit.id, madeAt: asked, expiresAt })
    const { label, usedPercent } = longest(snapshot.windows)
    return { ticket, expiresAt, accountName: account.name, windowLabel: label, usedPercent }
  }

  async use(ticket: string): Promise<'reset' | 'nothing_to_reset'> {
    const confirmed = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    const account = this.store.read('accounts').find(({ id }) => id === confirmed?.accountId)
    if (confirmed === undefined || account === undefined || confirmed.expiresAt <= this.io.now()) throw quotaError('invalid', OVER)
    const { creditId, madeAt } = confirmed
    const { id, provider } = account
    const { access, upstream } = await this.logins.access(account)

    let requestId = ''
    this.store.update('attempts', (attempts) => {
      // Another DSH process may have sent one since the ticket was given out.
      if (attempts.some(attempt => attempt.accountId === id && attempt.state === 'sent')) throw quotaError('reset_uncertain', UNCLEAR)
      // What the user confirmed was the quota from before that attempt.
      if (attempts.some(attempt => attempt.accountId === id && attempt.at >= madeAt)) throw quotaError('invalid', OVER)
      const same = attempts.find(attempt => attempt.accountId === id && attempt.creditId === creditId)
      if (same?.state === 'used') throw quotaError('invalid', 'This reset has been used.')
      // Codex takes a request id only once, so the same id again cannot use a second reset.
      requestId = same?.requestId ?? randomUUID()
      return [...attempts.filter(attempt => attempt !== same), { accountId: id, creditId, requestId, at: this.io.now(), state: 'sent' }]
    })
    const result = await redeem(this.io, provider, access, upstream, creditId, requestId)
    this.pool().clearLimits(id)
    if (result === 'uncertain') throw quotaError('reset_uncertain', `${NAMES[provider]} did not confirm the reset. It may have been used. Quota will not send it again by itself.`)
    this.store.update('attempts', attempts => attempts.flatMap(attempt => attempt.requestId !== requestId ? [attempt] : result === 'reset' ? [{ ...attempt, state: 'used' }] : []))
    if (result === 'no_credit') throw quotaError('invalid', 'This reset is no longer available. Nothing was used.')
    return result
  }
}

const longest = (windows: Window[]) => windows.reduce((a, b) => (a.seconds >= b.seconds ? a : b))
