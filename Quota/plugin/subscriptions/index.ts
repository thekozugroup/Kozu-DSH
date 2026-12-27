// The subscription engine: Codex and Grok accounts, their quota, and the token for each request.
import type { Methods, QuotaWindow, SubscriptionAccount, SubscriptionProvider, Subscriptions, UsageRecord } from '../client/types'
import { quotaError } from '../lib/failure.js'
import type { Engine } from './contract'
import { type Account, type Credentials, type Io, realIo, Store } from './io'
import { asRecord, type Followed, Logins, recordKey } from './logins'
import { applyModels } from './models/index'
import { move, opencodexRunning } from './opencodex'
import { Pool } from './pool'
import { identify, NAMES } from './providers'
import { Resets } from './resets'
import { SignIn } from './signin'

interface Context {
  credentials: Credentials
  logger: { warn(text: string): void }
  effect(run: () => () => void, label?: string): unknown
}
interface Options {
  record: (record: UsageRecord) => unknown
  dataDir: string
  /** For tests. */
  io?: Partial<Io>
}
type EngineMethod = 'subscriptions' | `account.${string}` | `login.${string}` | `reset.${string}`
type Actions = { [M in keyof Methods as M extends EngineMethod ? M : never]: (params: Methods[M]['params']) => Promise<Methods[M]['value']> }

export function applySubscriptions(ctx: Context, { record, dataDir, io: replaced }: Options): { engine: Engine; call(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> } {
  const io: Io = { ...realIo, ...replaced }
  const { credentials } = ctx
  const store = new Store(dataDir)
  const accounts = () => store.read('accounts')
  const logins = new Logins(io, credentials)
  const resets: Resets = new Resets(io, store, logins, () => pool)
  const pool = new Pool(io, logins, accounts, (id, credits, askedAt) => resets.settle(id, credits, askedAt))

  /** Changes only what is named: another process may be changing the rest. `added` is for an account that is not there. */
  const change = (id: string, named: Partial<Account>, added?: Account) => {
    store.update('accounts', all => added !== undefined && !all.some(old => old.id === id) ? [...all, added] : all.map(old => old.id === id ? { ...old, ...named } : old))
    pool.changed()
  }
  const find = (id: unknown): Account => {
    const account = accounts().find(account => account.id === id)
    if (account === undefined) throw quotaError('invalid', 'Quota has no such account.')
    return account
  }
  const signIn = new SignIn(io, async (provider, { idToken, ...tokens }, cancelled) => {
    const identity = identify(provider, tokens.access, { idToken })
    if (identity === null) throw quotaError('upstream_failed', `${NAMES[provider]} did not say whose login this is.`)
    const { id, name } = identity
    await credentials.modifyRecord(recordKey(id), async () => {
      cancelled.throwIfAborted() // it may have waited long for its turn
      return asRecord({ ...tokens, renewedAt: io.now(), moved: null })
    })
    pool.clearLimits(id)
    change(id, { name, from: null }, { id, provider, name, from: null, paused: false })
  })

  /** Logins whose account is missing: the plugin was reinstalled without its data, or stopped half way through a sign-in. */
  const adopted = (async () => {
    for (const { key } of await credentials.listRecords()) {
      const [, id, provider] = /^dsh-quota\/((codex|grok)-[0-9a-f]+)$/.exec(key) ?? []
      if (id === undefined || accounts().some(account => account.id === id)) continue
      const own = await logins.own(id)
      if (own !== null) change(id, {}, { id, provider: provider as SubscriptionProvider, name: identify(provider as SubscriptionProvider, own.access)?.name ?? NAMES[provider as SubscriptionProvider], from: null, paused: false })
    }
  })().catch(() => { ctx.logger.warn('Quota could not look for logins it saved earlier.') })

  const view = async (force = false): Promise<Subscriptions> => {
    const all = accounts()
    await Promise.all(all.map(account => pool.poll(account, force)))
    const followed = logins.followed()
    const inOpencodex = logins.followed('opencodex')
    const moved = await logins.movedButHeld(all)
    const running = moved.length > 0 || all.some(({ from }) => from === 'opencodex') ? await opencodexRunning(io) : null
    const shown = await Promise.all(all.map(async (account): Promise<SubscriptionAccount> => {
      const { id, provider, name, from, paused } = account
      const snapshot = pool.snapshot(id)
      const isOwn = from === null || await logins.own(id) !== null
      const problem = await logins.access(account).then(() => null, error => error?.code ?? 'internal')
      return {
        id, provider, name, paused,
        plan: snapshot?.plan ?? followed.get(id)?.plan ?? null,
        login: isOwn ? 'own' : 'followed',
        followedFrom: isOwn ? null : from,
        move: isOwn || from !== 'opencodex' ? null : { blocked: moveBlocked(inOpencodex.get(id)) ?? running },
        state: problem === 'needs_login' ? 'needsLogin'
          : problem !== null || (snapshot === undefined && pool.trouble(id) !== undefined) ? 'unavailable'
            : pool.limitedUntil(id) > 0 ? 'limited' : 'ready',
        windows: snapshot?.windows.map(window => ({ id: window.id, label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, stale: pool.isStale(id, window) })) ?? [],
        resets: resets.view(id, problem),
      }
    }))
    return {
      pools: (['codex', 'grok'] as const).map((provider) => {
        const own = shown.filter(account => account.provider === provider)
        return { provider, name: NAMES[provider], accounts: own, combined: combine(own.filter(({ paused, state }) => !paused && state !== 'needsLogin')) }
      }),
      importable: [...followed.values()].filter(({ id }) => !all.some(account => account.id === id))
        .map(({ id, provider, name }) => ({ id, provider, name, from: inOpencodex.has(id) ? 'opencodex' : 'codex-cli' })),
      warning: moved.length === 0 || running === null ? null
        : `${running} It still has ${moved.map(({ name }) => name).join(' and ')}, which you moved to Quota. If both use the same login, you may be signed out everywhere. You can also remove the account in opencodex.`,
    }
  }

  const actions: Actions = {
    subscriptions: ({ refresh }) => view(refresh === true),
    'account.import': async ({ id }) => {
      const login = logins.followed().get(id)
      if (login === undefined) throw quotaError('invalid', 'This login is no longer on this Mac.')
      change(id, {}, { id, provider: login.provider, name: login.name, from: logins.followed('opencodex').has(id) ? 'opencodex' : 'codex-cli', paused: false })
      return view()
    },
    'account.pause': async ({ id, paused }) => {
      if (typeof paused !== 'boolean') throw quotaError('invalid', 'paused must be true or false.')
      change(find(id).id, { paused })
      return view()
    },
    'account.move': async ({ id }) => {
      const account = find(id)
      if (await logins.own(id) === null) {
        if (account.from !== 'opencodex') throw quotaError('invalid', `${account.name} is not followed from opencodex. Sign in here instead.`)
        await move(io, credentials, logins, account, () => accounts().some(account => account.id === id))
        pool.clearLimits(id)
      }
      change(id, { from: null })
      return view()
    },
    'account.remove': async ({ id }) => {
      const account = find(id)
      await credentials.deleteRecord(recordKey(account.id))
      store.update('accounts', all => all.filter(old => old.id !== account.id))
      pool.forget(account.id)
      pool.changed()
      return view()
    },
    'login.start': async ({ provider }) => {
      if (provider !== 'codex' && provider !== 'grok') throw quotaError('invalid', 'provider must be codex or grok.')
      return signIn.start(provider)
    },
    'login.status': async ({ flowId }) => signIn.status(flowId),
    'login.cancel': async ({ flowId }) => {
      signIn.cancel(flowId)
      return null
    },
    'reset.prepare': async ({ accountId, resetId }) => resets.prepare(find(accountId), resetId),
    'reset.use': async ({ ticket }) => {
      const result = await resets.use(ticket)
      return { result, subscriptions: await view() }
    },
  }

  ctx.effect(() => () => {
    signIn.close()
    store.close()
  }, 'dsh-quota: subscriptions')

  // The models are a layer above: without them the page still works.
  void (async () => applyModels(ctx as never, { engine: pool, record }))().catch((error: unknown) => {
    ctx.logger.warn(`Quota's Codex and Grok models are not available: ${error instanceof Error ? error.message : String(error)}`)
  })

  return {
    engine: pool,
    async call(method, params, signal) {
      signal?.throwIfAborted()
      if (!Object.hasOwn(actions, method)) throw quotaError('invalid', `There is no method ${method}.`)
      await adopted
      return (actions as Record<string, (params: any) => Promise<unknown>>)[method]!(params ?? {})
    },
  }
}

function moveBlocked(held: Followed | undefined): string | null {
  if (held === undefined) return 'opencodex no longer has this login. Sign in here instead.'
  return held.borrowed ? 'opencodex borrows this login from another app. Sign in here instead.' : null
}

/** Every account counts the same: the providers do not say how large each plan is. */
function combine(accounts: SubscriptionAccount[]): QuotaWindow[] {
  const [first, ...others] = accounts
  return (first?.windows ?? []).flatMap((window) => {
    const same = [window, ...others.flatMap(({ windows }) => windows.filter(({ id }) => id === window.id))]
    if (same.length !== accounts.length) return []
    const resets = same.flatMap(({ resetsAt }) => resetsAt ?? [])
    return [{
      ...window,
      usedPercent: same.reduce((sum, { usedPercent }) => sum + usedPercent, 0) / same.length,
      resetsAt: resets.length > 0 ? Math.min(...resets) : null,
      stale: same.some(({ stale }) => stale),
    }]
  })
}
