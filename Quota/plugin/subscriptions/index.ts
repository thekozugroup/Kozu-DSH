// The subscription engine: Codex and Grok accounts, their quota, and the token for each request.
import type { ChatOptions, Methods, PoolRule, QuotaWindow, SubscriptionAccount, SubscriptionProvider, Subscriptions, UsageRecord } from '../client/types'
import { quotaError } from '../lib/failure.js'
import { Choices, chats } from './choices'
import type { Engine } from './contract'
import { type Account, type Credentials, type Io, realIo, Store } from './io'
import type { Loan } from './loan'
import { asRecord, Logins, recordKey } from './logins'
import { applyModels } from './models/index'
import { Pool } from './pool'
import { identify, NAMES } from './providers'
import { Resets } from './resets'
import { SignIn } from './signin'

interface Context {
  credentials: Credentials
  logger: { warn(text: string): void }
  effect(run: () => () => void, label?: string): unknown
  get(service: 'sessions'): { get(id: string): { header: { origin?: string; parentSession?: string } } | undefined } | undefined
}
interface Options {
  record: (record: UsageRecord) => unknown
  dataDir: string
  /** For tests. */
  io?: Partial<Io>
}
type EngineMethod = 'subscriptions' | `account.${string}` | `pool.${string}` | `chat.${string}` | `login.${string}` | `reset.${string}`
type Actions = { [M in keyof Methods as M extends EngineMethod ? M : never]: (params: Methods[M]['params']) => Promise<Methods[M]['value']> }

export function applySubscriptions(ctx: Context, { record, dataDir, io: replaced }: Options): { engine: Engine; lend(provider: SubscriptionProvider): Promise<Loan | undefined>; call(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> } {
  const io: Io = { ...realIo, ...replaced }
  const { credentials } = ctx
  const store = new Store(dataDir)
  const accounts = () => store.read('accounts')
  const logins = new Logins(io, credentials)
  const resets: Resets = new Resets(io, store, logins, () => pool)
  const choices = new Choices(store)
  const ruleOf = (provider: SubscriptionProvider): PoolRule => store.read('rules').find(entry => entry.provider === provider)?.rule ?? 'soonest'
  const pool = new Pool(io, logins, accounts, ruleOf, choices, chats(ctx), (id, credits, askedAt) => resets.settle(id, credits, askedAt))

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
      return asRecord({ ...tokens, renewedAt: io.now() })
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
    const shown = await Promise.all(all.map(async (account): Promise<SubscriptionAccount> => {
      const { id, provider, name, from, paused, credits = false } = account
      const snapshot = pool.snapshot(id)
      const isOwn = from === null || await logins.own(id) !== null
      const problem = await logins.access(account).then(() => null, error => error?.code ?? 'internal')
      return {
        id, provider, name, paused,
        plan: snapshot?.plan ?? (followed?.id === id ? followed.plan : null),
        login: isOwn ? 'own' : 'followed',
        state: problem === 'needs_login' ? 'needsLogin'
          : problem !== null || (snapshot === undefined && pool.trouble(id) !== undefined) ? 'unavailable'
            : pool.limitedUntil(id) > 0 ? 'limited' : 'ready',
        windows: snapshot?.windows.map(window => ({ id: window.id, label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, stale: pool.isStale(id, window) })) ?? [],
        resets: resets.view(id, problem),
        credits: { on: credits, available: snapshot?.hasCredits ?? null, amount: snapshot?.paid ?? null },
      }
    }))
    return {
      pools: (['codex', 'grok'] as const).map((provider) => {
        const own = shown.filter(account => account.provider === provider)
        return { provider, name: NAMES[provider], rule: ruleOf(provider), accounts: own, combined: combine(own.filter(({ paused, state }) => !paused && state !== 'needsLogin')) }
      }),
      importable: followed === null || all.some(({ id }) => id === followed.id) ? [] : [{ id: followed.id, provider: 'codex', name: followed.name }],
    }
  }

  /** What the model picker offers for a chat. The models tell which of them can be faster. */
  const chatOptions = ({ provider, model, chat }: Methods['chat.options']['params']): ChatOptions => {
    known(provider)
    if (typeof model !== 'string' || typeof chat !== 'string' || chat === '') throw quotaError('invalid', 'model and chat are needed.')
    const faster = fastOf(provider, model)
    const active = accounts().filter(account => account.provider === provider && !account.paused)
    return {
      fast: faster === undefined ? null : { on: choices.of(provider, chat).fast, description: faster.description ?? null },
      account: ruleOf(provider) !== 'off' || active.length < 2 ? null : { id: pool.picked(provider, chat)!.id, choices: active.map(({ id, name }) => ({ id, name })) },
    }
  }

  const actions: Actions = {
    subscriptions: ({ refresh }) => view(refresh === true),
    'account.import': async ({ id }) => {
      const login = logins.followed()
      if (login?.id !== id) throw quotaError('invalid', 'This login is no longer on this Mac.')
      change(id, {}, { id, provider: 'codex', name: login.name, from: 'codex-cli', paused: false })
      return view()
    },
    'account.pause': async ({ id, paused }) => {
      if (typeof paused !== 'boolean') throw quotaError('invalid', 'paused must be true or false.')
      change(find(id).id, { paused })
      return view()
    },
    'account.credits': async ({ id, on }) => {
      if (typeof on !== 'boolean') throw quotaError('invalid', 'on must be true or false.')
      change(find(id).id, { credits: on })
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
    'pool.rule': async ({ provider, rule }) => {
      known(provider)
      if (rule !== 'soonest' && rule !== 'turns' && rule !== 'off') throw quotaError('invalid', 'rule must be soonest, turns or off.')
      store.update('rules', all => [...all.filter(entry => entry.provider !== provider), { provider, rule }])
      pool.changed()
      return view()
    },
    'chat.options': async params => chatOptions(params),
    'chat.fast': async ({ on, ...params }) => {
      if (typeof on !== 'boolean') throw quotaError('invalid', 'on must be true or false.')
      chatOptions(params)
      choices.pick(params.provider, params.chat, { fast: on })
      pool.changed()
      return chatOptions(params)
    },
    'chat.account': async ({ id, ...params }) => {
      if (!chatOptions(params).account?.choices.some(choice => choice.id === id)) throw quotaError('invalid', 'This account cannot be picked.')
      choices.pick(params.provider, params.chat, { account: id })
      pool.changed()
      return chatOptions(params)
    },
    'login.start': async ({ provider }) => {
      known(provider)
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

  /** What another computer of the user needs to go on with a subscription for a while, see loan.ts. */
  const lend = async (provider: SubscriptionProvider): Promise<Loan | undefined> => {
    const lent = await Promise.all(accounts().filter(account => account.provider === provider && !account.paused).map(async (account) => {
      const { id, credits } = account
      // One without a token goes along too: a chat on it has to wait, and not to go on with another account.
      const { access, expires } = await logins.access(account, true).catch(() => ({ access: '', expires: 0 }))
      return { id, credits, access, expires }
    }))
    const ends = lent.map(({ expires }) => expires).filter(Boolean)
    const latest = choices.of(provider)
    const rule = ruleOf(provider)
    return ends.length === 0 ? undefined : {
      // With pooling off every chat stays with its account, so the first token that ends counts.
      until: rule === 'off' ? Math.min(...ends) : Math.max(...ends), provider, accounts: lent, rule,
      choices: store.read('choices').filter(choice => choice.provider === provider
        && (choice.chat === null || choice.account !== latest.account || choice.fast !== latest.fast)),
    }
  }

  ctx.effect(() => () => {
    signIn.close()
    store.close()
  }, 'dsh-quota: subscriptions')

  // The models are a layer above: without them the page still works.
  let fastOf: ReturnType<typeof applyModels> = () => undefined
  try {
    fastOf = applyModels(ctx as never, { engine: pool, record })
  } catch (error) {
    ctx.logger.warn(`Quota's Codex and Grok models are not available: ${error instanceof Error ? error.message : String(error)}`)
  }

  return {
    engine: pool,
    lend,
    async call(method, params, signal) {
      signal?.throwIfAborted()
      if (!Object.hasOwn(actions, method)) throw quotaError('invalid', `There is no method ${method}.`)
      await adopted
      return (actions as Record<string, (params: any) => Promise<unknown>>)[method]!(params ?? {})
    },
  }
}

function known(provider: unknown): asserts provider is SubscriptionProvider {
  if (provider !== 'codex' && provider !== 'grok') throw quotaError('invalid', 'provider must be codex or grok.')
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
