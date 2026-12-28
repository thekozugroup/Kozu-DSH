/** Every other provider in DSH: what it cost this month and its limit. */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconPlusOutlineRegular, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { date, limitDollars, limitPercent, money, nextMonth, parseDollars } from './format.ts'
import type { Translate } from './locales.ts'
import { openForm, watchAddButton } from './ModelsPage.tsx'
import {
  Dialog, ErrorText, failureText, Field, Group, LevelTag, Loaded, Meter, Row, useAction, useActionButton, WindowRow,
} from './parts.tsx'
import type { Call, Failure, Sources } from './state.ts'
import type { Api, Apis as ApisValue } from './types.ts'

type Props = { t: Translate; call: Call; source: Sources['apis'] }

export function Apis(props: Props) {
  const { t, source } = props
  return <Loaded t={t} source={source}>{value => <View {...props} value={value} />}</Loaded>
}

function View({ value, ...props }: Props & { value: ApisValue }) {
  const { t, call, source } = props
  const [limiting, setLimiting] = useState<Api | null>(null)
  // Plans are among the subscriptions. One with a limit from earlier still shows, for the limit to be removed.
  const apis = value.apis.filter(({ plan, monthlyLimitUsd }) => !plan || monthlyLimitUsd !== null)
  return (
    <>
      {apis.length === 0
        ? <Group title={t('apis')}><p className="kq-empty">{t('noApis')}</p></Group>
        : <Group title={t('apis')} note={t('apisNote')}>
            <div className="kq-card">
              {apis.map(api => (
                <Fragment key={api.id}>
                  <ApiSpend t={t} api={api} source={source} monthStartsAt={value.monthStartsAt} about>
                    {counted(api) && <Button variant="outline" size="sm" onClick={() => { setLimiting(api) }}>{t(api.monthlyLimitUsd === null ? 'setLimit' : 'changeLimit')}</Button>}
                  </ApiSpend>
                  <KeyLimits t={t} api={api} />
                </Fragment>
              ))}
            </div>
          </Group>}
      {limiting !== null && (
        <LimitDialog t={t} api={limiting} onClose={() => { setLimiting(null) }}
          onSet={monthlyUsd => source.change(() => call('api.limit', { id: limiting.id, monthlyUsd }))} />
      )}
    </>
  )
}

/** The limits the provider itself sets on the key. */
export const KeyLimits = ({ t, api: { name, keyLimits } }: { t: Translate; api: Api }) =>
  keyLimits?.map(window => <WindowRow key={window.id} t={t} window={window} owner={name} prefix={name} />)

export type RenderFactorySlot = (name: 'settings.section.view', props: { id: string; close: () => void }) => ReactNode

/** A button that opens DSH's own Models page, at the form for a new provider. */
export function AddApi({ t, renderFactorySlot }: { t: Translate; renderFactorySlot: RenderFactorySlot }) {
  const [open, setOpen] = useState(false)
  const close = () => { setOpen(false) }
  return (
    <>
      <Button variant="primary" size="sm" className="kq-head-button" icon={<IconPlusOutlineRegular size={14} />} onClick={() => { setOpen(true) }}>{t('addApi')}</Button>
      {open && <ProviderDialog title={t('addApi')} t={t} renderFactorySlot={renderFactorySlot} onClose={close} />}
    </>
  )
}

/** DSH's own Models page, at the form for a new provider. */
export function ProviderDialog({ title, t, provider, renderFactorySlot, onClose }: {
  title: string; t: Translate; provider?: string; renderFactorySlot: RenderFactorySlot; onClose: () => void
}) {
  return (
    <Modal open onClose={onClose} title={title} closeLabel={t('close')} className="kq-models">
      <NewProvider provider={provider}>{renderFactorySlot('settings.section.view', { id: 'models', close: onClose })}</NewProvider>
    </Modal>
  )
}

function NewProvider({ provider, children }: { provider: string | undefined; children: ReactNode }) {
  const page = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const stop = watchAddButton(page.current!, button => {
      // DSH enables it once it has read its settings.
      if (button.disabled) return
      stop()
      openForm(button, provider)
    })
    return stop
  }, [])
  return <div ref={page} className="kq-models-page">{children}</div>
}

/** Servers and gateways of the user's own have no prices, so no spend and no limit either. One set earlier still shows, to be removed. */
const counted = ({ priced, monthlyLimitUsd }: Api) => priced || monthlyLimitUsd !== null

/** One provider's spend against its limit. `about` adds what kind of API it is. */
export function ApiSpend({ t, api, source, monthStartsAt, about = false, children }: {
  t: Translate; api: Api; source: Sources['apis']; monthStartsAt: number; about?: boolean; children?: ReactNode
}) {
  const { button } = useActionButton(t)
  const percent = limitPercent(api)
  const spent = money(t, api.spentThisMonth)
  const limit = api.monthlyLimitUsd === null ? null : limitDollars(api.monthlyLimitUsd)
  const spend = spent === t('unknown')
    ? limit === null ? t('spendUnknown') : t('spendUnknownLimit', { limit })
    : limit === null ? t('spentNoLimit', { spent }) : t('spentOf', { spent, limit })
  const kind = [api.kind !== null && t(api.kind), api.baseUrl !== null && address(api.baseUrl), !api.hasKey && t('noKey'), api.keyLimits?.length === 0 && t('noKeyLimit')].filter(Boolean).join(' · ')
  return (
    <Row title={api.name} hint={about && kind !== '' ? kind : undefined}
      tags={api.blocked ? <Tag tone="danger">{t('blocked')}</Tag> : percent !== null && <LevelTag t={t} percent={percent} />}
      below={<>
        {percent !== null && <Meter label={t('limitFor', { name: api.name })} percent={percent} text={spend} />}
        {api.blocked === 'limit' && <p className="kq-hint">{t('blockedHint', { time: date(nextMonth(monthStartsAt)) })}</p>}
        {api.blocked === 'unchecked' && <p className="kq-hint">{t('uncheckedHint')}</p>}
        {limit !== null && <Unpriced t={t} api={api} />}
      </>}>
      <span className="kq-tools">
        {counted(api) && <span className="kq-value">{spend}</span>}
        {api.blocked === 'unchecked' && button(t('refresh'), async () => { await source.refresh(true); return null })}
        {children}
      </span>
    </Row>
  )
}

/** Says when a limit cannot be relied on, because the spend it is checked against is not all known. */
function Unpriced({ t, api: { spentThisMonth, blocked } }: { t: Translate; api: Api }) {
  if (blocked === 'unchecked' || spentThisMonth !== null && !spentThisMonth.partial) return null
  return <p className="kq-hint">{t(spentThisMonth === null || spentThisMonth.usd === 0 ? 'limitUnpriced' : 'limitPartlyPriced')}</p>
}

/** The part of an address that tells two APIs apart. */
function address(baseUrl: string): string {
  const url = URL.parse(baseUrl)
  return url === null ? baseUrl : url.host
}

function LimitDialog({ t, api, onSet, onClose }: { t: Translate; api: Api; onSet: (monthlyUsd: number | null) => Promise<Failure | null>; onClose: () => void }) {
  const [text, setText] = useState(api.monthlyLimitUsd === null ? '' : String(api.monthlyLimitUsd))
  const removal = useAction(t)
  const amount = parseDollars(text)
  return (
    <Dialog t={t} title={t('limitFor', { name: api.name })} confirm={t('setLimit')} disabled={amount === null || removal.busy} onClose={onClose}
      work={() => onSet(amount)}
      extra={api.monthlyLimitUsd !== null && (
        <Button variant="ghost" disabled={removal.busy} onClick={() => { void removal.run(() => onSet(null)).then(done => { if (done) onClose() }) }}>
          {t('removeLimit')}
        </Button>
      )}>
      <Field label={t('limit')} hint={t('limitHint')} error={text.trim() !== '' && amount === null ? t('limitInvalid') : null} inputMode="decimal" placeholder="50" first
        value={text} onValue={setText} />
      <Unpriced t={t} api={api} />
      <ErrorText text={removal.failure} />
    </Dialog>
  )
}
