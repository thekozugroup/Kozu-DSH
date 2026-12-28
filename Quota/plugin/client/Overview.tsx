/** What is used now, and what was used and spent over a period. */
import { Fragment, useId, type ReactNode } from 'react'
import { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DailyChart, SLOTS } from './Chart.tsx'
import { assignSlots, compact, date, level, limitPercent, moment, money, startsBefore, whole } from './format.ts'
import type { Translate } from './locales.ts'
import { ApiSpend, KeyLimits } from './Apis.tsx'
import { failureText, Group, Loaded, Notice, Row, useSource, WindowRow } from './parts.tsx'
import type { Sources } from './state.ts'
import type { Money, Pool, Range, SourceKind, Usage } from './types.ts'

const RANGES: readonly Range[] = ['today', '7d', '30d']

export function Overview({ t, sources, range, onRange, slots }: {
  t: Translate; sources: Sources; range: Range; onRange: (range: Range) => void; slots: Map<string, number>
}) {
  const id = useId()
  return (
    <>
      <LimitsNow t={t} sources={sources} />
      <Group title={t('usage')} action={
        <SegmentedControl id={id} label={t('range')} value={range} onChange={onRange} options={RANGES.map(value => ({ value, label: t(value) }))} />
      }>
        <div className="kq-panel" id={`${id}-${range}-panel`} role="tabpanel" aria-label={t(range)}>
          <Loaded key={range} t={t} source={sources.usage[range]}>{usage => <UsageView t={t} usage={usage} slots={slots} />}</Loaded>
        </div>
      </Group>
    </>
  )
}

/** The bars of a pool: one for all its accounts, or one for each account while they are not pooled. */
function barsOf({ provider, name, rule, accounts, combined }: Pool) {
  const used = accounts.filter(account => !account.paused)
  return rule !== 'off' || accounts.length < 2 || used.length === 0
    ? [{ id: provider, name, windows: combined }]
    : used.map(account => ({ id: account.id, name: `${name} · ${account.name}`, windows: account.windows }))
}

/** Everything with a limit: the pools, and the APIs with one of Quota's or their provider's. */
function LimitsNow({ t, sources }: { t: Translate; sources: Sources }) {
  const subscriptions = useSource(sources.subscriptions)
  const apis = useSource(sources.apis)
  const pools = subscriptions.value?.pools.filter(pool => pool.accounts.length > 0) ?? []
  const limited = apis.value?.apis.filter(api => api.blocked || limitPercent(api) !== null || api.keyLimits?.length) ?? []
  const old = [subscriptions, apis].find(({ error }) => error !== null)
  const time = old?.at == null ? '' : ` ${t('old', { time: moment(old.at) })}`
  return (
    <>
      {old?.error != null && <Notice alert text={failureText(t, old.error) + time} />}
      {pools.length + limited.length > 0 && (
        <Group title={t('limitsNow')}>
          <div className="kq-card">
            {pools.flatMap(barsOf).map(({ id, name, windows }) => windows.length === 0
              ? <Row key={id} title={name}><span className="kq-value">{t('unknown')}</span></Row>
              : windows.map(window => <WindowRow key={`${id} ${window.id}`} t={t} window={window} owner={name} prefix={name} />))}
            {limited.map(api => (
              <Fragment key={api.id}>
                {(api.blocked || limitPercent(api) !== null) && <ApiSpend t={t} api={api} source={sources.apis} monthStartsAt={apis.value!.monthStartsAt} />}
                <KeyLimits t={t} api={api} />
              </Fragment>
            ))}
          </div>
        </Group>
      )}
    </>
  )
}

function UsageView({ t, usage, slots }: { t: Translate; usage: Usage; slots: Map<string, number> }) {
  const { sources, models, days, billed, planValue, trackingSince } = usage
  const nameOf = new Map(sources.map(source => [source.id, source.name]))
  const since = startsBefore(days, trackingSince) && <p className="kq-hint">{t('countedSince', { time: date(trackingSince) })}</p>
  if (sources.length === 0) return <><p className="kq-empty">{t('noUsage')}</p>{since}</>
  assignSlots(slots, sources, SLOTS)
  return (
    <>
      <div className="kq-block">
        <div className="kq-card">
          <Row title={t('billed')} hint={t('billedHint')}><span className="kq-figure">{money(t, billed)}</span></Row>
          <Row title={t('planValue')} hint={t('planValueHint')}><span className="kq-figure">{money(t, planValue)}</span></Row>
        </div>
        {since}
      </div>
      {days.length > 1 && sources.some(source => source.totalTokens > 0) && (
        <section className="kq-block"><h3>{t('dailyTokens')}</h3><DailyChart t={t} usage={usage} slots={slots} /></section>
      )}
      <Table t={t} title={t('sources')} first={t('source')} rows={sources.map(source => ({
        ...source, key: source.id, note: t(source.kind),
      }))} />
      <Table t={t} title={t('models')} first={t('model')} rows={models.map(model => ({
        ...model, key: `${model.source} ${model.model}`, name: model.model, note: nameOf.get(model.source) ?? model.source,
        kind: sources.find(source => source.id === model.source)?.kind ?? 'other',
      }))} />
    </>
  )
}

interface TableRow { key: string; name: string; note: string; kind: SourceKind; requests: number; totalTokens: number; cost: Money | null }

function Table({ t, title, first, rows }: { t: Translate; title: string; first: string; rows: readonly TableRow[] }): ReactNode {
  const id = useId()
  return rows.length > 0 && (
    <section className="kq-block">
      <h3 id={id}>{title}</h3>
      <table className="kq-table" aria-labelledby={id}>
        <thead><tr><th scope="col">{first}</th><th scope="col">{t('requests')}</th><th scope="col">{t('tokens')}</th><th scope="col">{t('cost')}</th></tr></thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.key}>
              <th scope="row">{row.name}<small>{row.note}</small></th>
              <td>{whole(row.requests)}</td>
              {/* Images and videos come without tokens. */}
              <td>{row.totalTokens === 0 && row.requests > 0 ? t('notCounted') : compact(row.totalTokens)}</td>
              <td>{money(t, row.cost)}{row.kind === 'subscription' && row.cost !== null && <small>{t('atListPrice')}</small>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}
