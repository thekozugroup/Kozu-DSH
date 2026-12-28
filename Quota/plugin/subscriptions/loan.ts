// The models of a subscription on another computer of the user, while this one cannot be reached. That computer gets
// access tokens and nothing that could renew them, so a loan ends by itself.
// It has no Quota: build.mjs makes one module of this file, which goes along with every loan.
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { PoolRule, SubscriptionProvider } from '../client/types'
import { chats, Choices } from './choices'
import type { Account, Choice, Credentials, Io, Store } from './io'
import { asRecord, Logins, recordKey } from './logins'
import { SubscriptionAdapter } from './models/adapter'
import { codex, grok } from './models/services'
import { Pool } from './pool'

export interface Loan {
  /** When the last of its tokens ends. */
  until: number
  provider: SubscriptionProvider
  accounts: { id: string; credits?: boolean; access: string; expires: number }[]
  rule: PoolRule
  choices: Choice[]
}

/**
 * The provider as DSH uses it, with the accounts, picks and rules it had when the loan was made.
 * @param ctx - of the DSH there.
 * @param options - for tests.
 */
export function borrow(ctx: any, loan: Loan, { io = { fetch: globalThis.fetch, now: Date.now } as Io, folder = dshPath('data', 'quota') } = {}): SubscriptionAdapter {
  const { provider, rule } = loan
  const accounts: Account[] = loan.accounts.map(({ id, credits }) => ({ id, credits, provider, name: '', from: null, paused: false }))
  // Like the logins of Quota's own accounts that can no longer be renewed.
  const records = new Map(loan.accounts.map(({ id, access, expires }) => [recordKey(id), asRecord({ access, expires, refresh: '', renewedAt: 0 })]))
  let { choices } = loan
  const store = { read: () => choices, update: (_: string, change: (all: Choice[]) => Choice[]) => { choices = change(choices) } } as Pick<Store, 'read' | 'update'>
  // Whether a login has ended, only the computer that lent it can tell. Here a refusal may pass.
  const logins = new Logins(io, { readRecord: async key => records.get(key), modifyRecord: async () => undefined } as Partial<Credentials> as Credentials)
  return new SubscriptionAdapter({
    service: provider === 'codex' ? codex : grok,
    engine: new Pool(io, logins, () => accounts, () => rule, new Choices(store), chats(ctx), () => {}),
    file: join(folder, `models-${provider}.json`),
    fetch: io.fetch,
    idleMs: 300_000,
    attachments: () => ctx.get('attachments'),
    hostPath: path => ctx.get('fs')?.processPathFromHostPath(path),
    modelsChanged: () => {},
    warn: (message) => { ctx.logger.warn(message) },
  })
}
