/** Every other provider in DSH: what it cost this month and its limit. */
import { useState, type ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { date, limitDollars, limitPercent, money, nextMonth, parseDollars } from './format.ts'
import type { Translate } from './locales.ts'
import {
  Dialog, ErrorText, failureText, Field, Group, LevelTag, Loaded, Meter, Row, useAction, useActionButton,
} from './parts.tsx'
import type { Call, Failure, Sources } from './state.ts'
import type { Api, ApiImport, Apis as ApisValue } from './types.ts'

type Props = { t: Translate; call: Call; source: Sources['apis'] }

export function Apis(props: Props) {
  const { t, source } = props
  return <Loaded t={t} source={source}>{value => <View {...props} value={value} />}</Loaded>
}

function View({ value, ...props }: Props & { value: ApisValue }) {
  const { t, call, source } = props
  const [limiting, setLimiting] = useState<Api | null>(null)
  return (
    <>
      {value.importable.length > 0 && <Importable {...props} found={value.importable} />}
      {/* shortcut: words, not a button; DSH lets only its sidebar launcher open Settings. Link it when a page can. */}
      {value.apis.length === 0
        ? <Group title={t('apis')}><p className="kq-empty">{t('noApis')} {t('addApis')}</p></Group>
        : <Group title={t('apis')} note={t('apisNote')}>
            <p className="kq-hint">{t('addApis')}</p>
            <div className="kq-card">
              {value.apis.map(api => (
                <ApiSpend key={api.id} t={t} api={api} source={source} monthStartsAt={value.monthStartsAt} about>
                  <Button variant="outline" size="sm" onClick={() => { setLimiting(api) }}>{t(api.monthlyLimitUsd === null ? 'setLimit' : 'changeLimit')}</Button>
                </ApiSpend>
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
  const kind = [api.kind !== null && t(api.kind), api.baseUrl !== null && address(api.baseUrl), !api.hasKey && t('noKey')].filter(Boolean).join(' · ')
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
        <span className="kq-value">{spend}</span>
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

function Importable({ t, call, source, found }: Props & { found: readonly ApiImport[] }) {
  const [failed, setFailed] = useState<string | null>(null)
  const { busy, run } = useAction(t)
  const add = (id: string) => source.change(() => call('api.import', { id }))
  const all = async () => {
    setFailed(null)
    const problems: { name: string; reason: string }[] = []
    for (const { id, name } of found) {
      const failure = await add(id)
      if (failure !== null) problems.push({ name, reason: failureText(t, failure) })
    }
    if (problems.length > 0) {
      setFailed(t('importFailed', { names: problems.map(({ name }) => name).join(', '), reason: [...new Set(problems.map(({ reason }) => reason))].join(' ') }))
    }
    return null
  }
  return (
    <Group title={t('found')} action={found.length > 1 && (
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { void run(all) }}>{t('importAll')}</Button>
    )}>
      <ErrorText text={failed} />
      <div className="kq-card">
        {found.map(item => <ImportRow key={item.id} t={t} item={item} waiting={busy} onImport={() => add(item.id)} />)}
      </div>
    </Group>
  )
}

function ImportRow({ t, item, waiting, onImport }: { t: Translate; item: ApiImport; waiting: boolean; onImport: () => Promise<Failure | null> }) {
  const { error, button } = useActionButton(t)
  return (
    <Row title={item.name} hint={[address(item.baseUrl), item.masked ?? t('noKeyNeeded'), t('fromOpencodex')].join(' · ')} below={error}>
      {button(t('import'), onImport, waiting)}
    </Row>
  )
}
