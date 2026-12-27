/** Fast mode and the account of a chat, as entries of DSH's own model menu. */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './locales.ts'
import { failureText } from './parts.tsx'
import { type Call, settle } from './state.ts'
import type { ChatModel, ChatOptions, Result, SubscriptionProvider } from './types.ts'

const PANE = 'quota-account'

interface Props {
  sessionId: string
  t: Translate
  call: Call
  /** The model this chat is set to. */
  directory: { subscribe: (listener: () => void) => () => void; getSnapshot: () => { current: { provider: string; model: string } | null } }
  locked: boolean
  reportFailure: (message: string) => void
}

function useChatOptions({ sessionId, t, call, directory, reportFailure }: Props) {
  const { current } = useSyncExternalStore(listener => directory.subscribe(listener), () => directory.getSnapshot())
  const provider = /^quota-(codex|grok)$/.exec(current?.provider ?? '')?.[1] as SubscriptionProvider | undefined
  const model = current?.model
  const [options, setOptions] = useState<ChatOptions | null>(null)
  // Nothing is disabled meanwhile: DSH closes its menu when the focus is lost.
  const busy = useRef(false)
  useEffect(() => {
    setOptions(null)
    if (provider === undefined || model === undefined) return
    let gone = false
    void settle(() => call('chat.options', { provider, model, chat: sessionId })).then((answer) => {
      if (gone) return
      if (answer.ok) setOptions(answer.value)
      else reportFailure(failureText(t, answer.error))
    })
    return () => { gone = true }
  }, [provider, model, sessionId])

  /** @returns whether it was saved. */
  const change = async (ask: (chat: ChatModel) => Promise<Result<ChatOptions>>): Promise<boolean> => {
    if (busy.current || provider === undefined || model === undefined) return false
    busy.current = true
    const answer = await settle(() => ask({ provider, model, chat: sessionId }))
    busy.current = false
    if (answer.ok) setOptions(answer.value)
    else reportFailure(failureText(t, answer.error))
    return answer.ok
  }
  return { options, change }
}

export function ChatEntries(props: Props & { openPane: (pane: { key: string; title: string }) => void }) {
  const { t, call, locked, openPane } = props
  const { options, change } = useChatOptions(props)
  const hint = useId()
  if (options === null) return null
  const { fast, account } = options
  return (
    <>
      {account !== null && (
        <button type="button" role="menuitem" className="kq-entry" data-model-menu-pane={PANE} disabled={locked}
          onClick={() => { openPane({ key: PANE, title: t('account') }) }}>
          <span>{t('account')}</span>
          <span className="kq-entry-value">{account.choices.find(({ id }) => id === account.id)?.name}</span>
          <IconChevronRightOutlineRegular className="kq-entry-chevron" />
        </button>
      )}
      {fast !== null && (
        <div className="kq-entry kq-entry-switch">
          <span>
            {t('fast')}
            {fast.description !== null && <small id={hint}>{fast.description}</small>}
          </span>
          <Switch checked={fast.on} label={t('fast')} describedBy={fast.description === null ? undefined : hint} disabled={locked}
            onChange={(on) => { void change(chat => call('chat.fast', { ...chat, on })) }} />
        </div>
      )}
    </>
  )
}

export function AccountPane(props: Props & { dismiss: () => void }) {
  const { call, locked, dismiss } = props
  const { options, change } = useChatOptions(props)
  return options?.account?.choices.map(({ id, name }) => {
    const chosen = id === options.account?.id
    return (
      <button key={id} type="button" role="menuitemradio" aria-checked={chosen} className="kq-entry" autoFocus={chosen} disabled={locked}
        onClick={() => { void change(chat => call('chat.account', { ...chat, id })).then((saved) => { if (saved) dismiss() }) }}>
        <span className="kq-entry-name">{name}</span>
        {chosen && <IconCheckOutlineRegular size={14} />}
      </button>
    )
  })
}

/** The parts of DSH's client context used here. */
interface Context {
  slots: {
    inject: (slot: string, register: () => () => void) => () => void
    register: (entry: object, component: unknown) => () => void
  }
  modelDirectories: { directoryFor: (sessionId: string) => { store: Props['directory'] } }
  effect: (run: () => () => void, label: string) => void
}

export function applyChat(ctx: Context, call: Call, locale: string): void {
  const inject = (sessionId: string) => ({ call, directory: ctx.modelDirectories.directoryFor(sessionId).store })
  ctx.effect(() => ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
    name: 'conversation.input.model.options', id: 'quota', locale, inject,
  }, ChatEntries)), 'dsh-quota: model menu')
  ctx.effect(() => ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
    name: 'conversation.input.model.pane', key: PANE, locale, inject,
  }, AccountPane)), 'dsh-quota: accounts in the model menu')
}
