// What is left on each account, and which account gets the next request.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT.
import type { PoolRule, SubscriptionProvider } from '../client/types'
import type { Choices } from './choices'
import { type Engine, type Lease, LeaseError, type Outcome } from './contract'
import type { Account, Io } from './io'
import type { Logins } from './logins'
import { NAMES, type Quota, quota, type Window } from './providers'

const MINUTE = 60_000
/** How long an answer about quota is good enough not to ask again. */
const FRESH = 5 * MINUTE
const STALE = 15 * MINUTE
/** Quota older than this says nothing about now, so it no longer keeps an account out. */
const TOO_OLD = 60 * MINUTE
/**
 * How long one 429 keeps an account out, for that model. Providers have named reset times days away for limits that
 * were over in minutes, so the account is tried again after an hour at the latest; its quota decides from then on.
 */
const COOLDOWN = 5 * MINUTE
const LONGEST_COOLDOWN = 60 * MINUTE

interface Snapshot extends Quota { at: number }

export class Pool implements Engine {
  private readonly snapshots = new Map<string, Snapshot>()
  /** Not before this time, by account: fresh enough, or the provider asked to wait. */
  private readonly nextPoll = new Map<string, number>()
  private readonly polls = new Map<string, Promise<void>>()
  /** Why the last attempt to read an account's quota failed. */
  private readonly troubles = new Map<string, any>()
  private readonly cooldowns = new Map<string, number>() // by "account model"
  private readonly failing = new Map<string, number>()
  /** When each account last got a new conversation, counted from 1. */
  private readonly turns = new Map<string, number>()
  private turn = 0
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly io: Io,
    private readonly logins: Logins,
    private readonly accounts: () => Account[],
    private readonly rule: (provider: SubscriptionProvider) => PoolRule,
    private readonly choices: Choices,
    /** The chat a subagent works for, whose picks it follows. Any other session is its own. */
    private readonly chatOf: (session: string) => string,
    /** Told every list of resets, with the time it was asked for. */
    private readonly credits: (id: string, credits: Quota['credits'], askedAt: number) => void,
  ) {}

  // Quota

  snapshot(id: string) { return this.snapshots.get(id) }
  trouble(id: string) { return this.troubles.get(id) }

  /** Never fails: what went wrong is in trouble(), and the last good answer stays. */
  poll(account: Account, force = false): Promise<void> {
    const { id } = account
    const running = this.polls.get(id)
    if (running !== undefined) return running
    const [now, wait] = [this.io.now(), this.nextPoll.get(id) ?? 0]
    // `force` skips freshness, not a wait the provider asked for.
    if (now < wait && (!force || this.troubles.get(id)?.status !== undefined)) return Promise.resolve()
    const poll = this.ask(account).finally(() => this.polls.delete(id))
    this.polls.set(id, poll)
    return poll
  }

  private async ask(account: Account, again = false): Promise<void> {
    const { id, provider } = account
    const before = this.condition(id)
    const now = this.io.now()
    let access = ''
    try {
      const login = await this.logins.access(account)
      access = login.access
      const answer = await quota(this.io, provider, access, login.upstream)
      this.snapshots.set(id, { ...answer, plan: answer.plan ?? login.plan, at: now })
      this.troubles.delete(id)
      this.nextPoll.set(id, now + FRESH)
      this.credits(id, answer.credits, now)
    } catch (error: any) {
      if (error?.status === 401) {
        this.logins.refuse(access)
        // Once more: an own login is renewed first, a followed one may have been renewed by its owner.
        if (!again) return this.ask(account, true)
      }
      this.troubles.set(id, error)
      // A login problem costs no request, so it is looked at again each time.
      const wait = error?.status === undefined && error?.code !== 'upstream_failed' ? 0 : Math.min(Math.max((error.retryAt ?? 0) - now, MINUTE), LONGEST_COOLDOWN)
      this.nextPoll.set(id, now + wait)
    }
    if (this.condition(id) !== before) this.changed()
  }

  private condition(id: string) {
    return `${this.troubles.get(id)?.code} ${this.limitedUntil(id) > 0}`
  }

  /** Windows that still say something: not reset since, and not from too long ago. */
  private live(id: string, oldest = TOO_OLD): Window[] {
    const snapshot = this.snapshots.get(id)
    const now = this.io.now()
    if (snapshot === undefined || snapshot.at + oldest < now) return []
    return snapshot.windows.filter(({ resetsAt }) => resetsAt === null || resetsAt > now)
  }

  isStale(id: string, { resetsAt }: Window): boolean {
    const now = this.io.now()
    return (this.snapshots.get(id)?.at ?? 0) + STALE < now || (resetsAt !== null && resetsAt <= now)
  }

  /** When a full window or a refusal ends; 0 when the account can be used. Without a model: for any model. */
  limitedUntil(id: string, model?: string): number {
    const now = this.io.now()
    let until = 0
    // An old answer is no reason to try an account, if that could spend credits the user did not allow.
    const windows = this.live(id, this.snapshots.get(id)?.hasCredits === true ? Infinity : TOO_OLD)
    for (const { usedPercent, resetsAt } of windows) if (usedPercent >= 100 && !this.paysOn(id)) until = Math.max(until, resetsAt ?? now + FRESH)
    for (const [key, end] of this.cooldowns) {
      if (end > now && (model === undefined ? key.startsWith(`${id} `) : key === `${id} ${model}`)) until = Math.max(until, end)
    }
    return until
  }

  /** Its plan is used up, but it has paid credits and the user lets Quota use them. */
  private paysOn(id: string): boolean {
    return this.snapshots.get(id)?.hasCredits === true && this.accounts().some(account => account.id === id && account.credits === true)
  }

  forget(id: string) {
    for (const map of [this.snapshots, this.nextPoll, this.troubles, this.failing]) map.delete(id)
    this.clearLimits(id)
  }

  /** After a reset or a sign-in: what was known about the account no longer holds. */
  clearLimits(id: string) {
    for (const key of this.cooldowns.keys()) if (key.startsWith(`${id} `)) this.cooldowns.delete(key)
    this.nextPoll.delete(id)
    this.troubles.delete(id)
  }

  // Engine

  hasAccount(provider: SubscriptionProvider) {
    return this.accounts().some(account => account.provider === provider)
  }

  onChange(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  changed() {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch { /* a listener's trouble is its own */ }
    }
  }

  /** The account a chat uses while pooling is off: the one picked for it, or the first that is signed in. */
  picked(provider: SubscriptionProvider, chat?: string): Account | undefined {
    const active = this.accounts().filter(account => account.provider === provider && !account.paused)
    const { account } = this.choices.of(provider, chat)
    return active.find(({ id }) => id === account) ?? active.find(({ id }) => this.troubles.get(id)?.code !== 'needs_login') ?? active[0]
  }

  async lease(provider: SubscriptionProvider, { model, session, exclude = [], signal }: Parameters<Engine['lease']>[1]): Promise<Lease> {
    const name = NAMES[provider]
    const all = this.accounts().filter(account => account.provider === provider)
    if (all.length === 0) throw new LeaseError('no_account', `No ${name} account is connected in Quota.`)
    const pooled = this.rule(provider) !== 'off'
    const chat = session && this.chatOf(session)
    const active = all.filter(account => !account.paused && (pooled || account.id === this.picked(provider, chat)?.id))
    if (active.length === 0) throw new LeaseError('all_paused', `Every ${name} account is paused in Quota.`)
    const { account: noted, fast } = this.choices.of(provider, chat)
    const own = this.choices.of(provider, session)
    const preferred = own.chat === null ? null : own.account
    const open = active.filter(({ id }) => !exclude.includes(id))
    const polls = open.map(account => this.poll(account))
    // A request waits only for quota that is unknown: the wrong account could be used, or credits the user did not allow.
    await Promise.all(polls.filter((_, index) => this.live(open[index]!.id).length === 0))
    let problem: any
    for (const last of [false, true]) {
      const usable = open.filter(({ id }) => this.limitedUntil(id, model) === 0)
      for (const account of this.order(provider, usable, preferred)) {
        signal?.throwIfAborted()
        try {
          // Not stopped by `signal`: a login being renewed must be saved whatever happens to this request.
          const login = await this.logins.access(account)
          signal?.throwIfAborted()
          // What it goes on with: while pooled the account it is on, else the user's pick, also when that is switched off for now.
          const keeper = pooled ? session : chat
          if (keeper !== undefined) this.choices.keep(provider, keeper, { account: pooled ? account.id : noted ?? account.id, fast })
          if (account.id !== preferred) this.turns.set(account.id, ++this.turn)
          return this.leased(account, login.access, login.upstream, fast)
        } catch (error: any) {
          if (error?.isQuotaError !== true) throw error
          problem = error
        }
      }
      // Only what Quota remembers says there is nothing left. That may be over.
      if (!last) await Promise.all(polls)
    }
    const limits = active.map(({ id }) => this.limitedUntil(id, model)).filter(until => until > 0)
    const which = pooled ? `Every ${name} account that can be used` : `The ${name} account picked for this chat`
    if (limits.length > 0) throw new LeaseError('limited', `${which} has reached its limit.`, Math.min(...limits))
    if (problem !== undefined) throw new LeaseError('needs_login', problem.message)
    throw new LeaseError('limited', `Every ${name} account has been tried.`)
  }

  /**
   * A conversation stays on its account, which keeps the provider's cache of it. Otherwise by the user's rule: the
   * account that waited longest for its turn, or the one that resets first, so that nothing is left on it when it does.
   * Accounts that would cost credits come after those with plan left, and failing ones last.
   */
  private order(provider: SubscriptionProvider, accounts: Account[], preferred: string | null): Account[] {
    const now = this.io.now()
    const turns = this.rule(provider) === 'turns'
    const rank = ({ id }: Account): [number, number] => {
      const windows = this.live(id)
      const last = (this.failing.get(id) ?? 0) > now ? 2 : windows.some(({ usedPercent }) => usedPercent >= 100) ? 1 : 0
      if (id === preferred && last === 0) return [-1, 0]
      if (turns) return [last, this.turns.get(id) ?? 0]
      // The longest window is the scarce one. Shorter ones refill by themselves.
      const longest = windows.reduce<Window | null>((a, b) => (a !== null && a.seconds >= b.seconds ? a : b), null)
      return [last, longest?.resetsAt ?? Number.MAX_SAFE_INTEGER]
    }
    return accounts.map(account => ({ account, rank: rank(account) }))
      .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])
      .map(({ account }) => account)
  }

  private leased({ id }: Account, accessToken: string, upstreamAccountId: string | null, fast: boolean): Lease {
    let over = false
    return {
      accountId: id, accessToken, upstreamAccountId, fast,
      done: (outcome: Outcome) => {
        if (over) return
        over = true
        const now = this.io.now()
        if (outcome.kind === 'ok') {
          this.failing.delete(id)
          this.troubles.delete(id)
        } else if (outcome.kind === 'failed') {
          this.failing.set(id, now + MINUTE)
        } else if (outcome.kind === 'rate_limited') {
          const until = outcome.retryAt !== null && outcome.retryAt > now ? outcome.retryAt : now + COOLDOWN
          this.cooldowns.set(`${id} ${outcome.model}`, Math.min(until, now + LONGEST_COOLDOWN))
          this.nextPoll.delete(id) // its quota is not what Quota thought
          this.changed()
        } else if (outcome.kind === 'unauthorized') {
          this.logins.refuse(accessToken)
          this.nextPoll.delete(id)
          this.changed()
        }
      },
    }
  }
}
