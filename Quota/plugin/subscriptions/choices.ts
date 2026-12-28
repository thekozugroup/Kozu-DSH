// What a chat goes on with beside its model: Fast, and the account the user picked or, while pooled, the one it is on.
import type { SubscriptionProvider } from '../client/types'
import type { Choice, Store } from './io'

/** shortcut: chats older than the last 1000 go on with the latest pick, raise it if anyone notices. */
const KEPT = 1000

/** The chat a subagent works for, whose picks it follows. Any other session is its own. */
export function chats(ctx: { get(service: 'sessions'): { get(id: string): { header: { origin?: string; parentSession?: string } } | undefined } | undefined }) {
  return function chatOf(session: string): string {
    const { origin, parentSession } = ctx.get('sessions')?.get(session)?.header ?? {}
    return origin === 'subagent' && parentSession !== undefined ? chatOf(parentSession) : session
  }
}

export class Choices {
  constructor(private readonly store: Pick<Store, 'read' | 'update'>) {}

  /** For a chat that has not picked anything: the latest pick of any chat, as DSH does with models. */
  of(provider: SubscriptionProvider, chat?: string): Choice {
    const all = this.store.read('choices')
    const find = (wanted: string | null) => all.find(choice => choice.provider === provider && choice.chat === wanted)
    return (chat === undefined ? undefined : find(chat)) ?? find(null) ?? { provider, chat: null, account: null, fast: false }
  }

  /** Notes what a chat uses, so that a pick in another chat does not change it half way. */
  keep(provider: SubscriptionProvider, chat: string, used: Pick<Choice, 'account' | 'fast'>): void {
    const { chat: found, account, fast } = this.of(provider, chat)
    if (found !== chat || account !== used.account || fast !== used.fast) this.put({ provider, chat, ...used })
  }

  pick(provider: SubscriptionProvider, chat: string, picked: Partial<Pick<Choice, 'account' | 'fast'>>): void {
    this.put({ ...this.of(provider, chat), chat, ...picked })
    this.put({ ...this.of(provider), chat: null, ...picked })
  }

  private put(choice: Choice): void {
    this.store.update('choices', (all) => {
      const others = all.filter(({ provider, chat }) => provider !== choice.provider || chat !== choice.chat)
      return [...others.filter(({ chat }) => chat === null), ...others.filter(({ chat }) => chat !== null).slice(-KEPT), choice]
    })
  }
}
