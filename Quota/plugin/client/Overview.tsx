/** What is used now, and what was used and spent over a period. */
import { Fragment, useId, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DailyChart, SLOTS, type Part } from './Chart.tsx'
import { assignSlots, compact, date, level, limitPercent, moment, money, startsBefore, whole } from './format.ts'
import type { Translate } from './locales.ts'
import { ApiSpend, KeyLimits } from './Apis.tsx'
import { failureText, Group, Loaded, Notice, Row, useSource, WindowRow } from './parts.tsx'
import type { Sources } from './state.ts'
import type { Money, Pool, Range, SourceKind, Usage } from './types.ts'

const RANGES: readonly Range[] = ['today', '7d', '30d']

export function Overview({ t, sources, range, onRange, slots }: {
  t: Translate; sources: Sources; range: Range; onRange: (range: Range) => void; slots: Slots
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

/** The colours of the charts, kept while the page is open. */
export interface Slots { sources: Map<string, number>; models: Map<string, number> }

function UsageView({ t, usage, slots }: { t: Translate; usage: Usage; slots: Slots }) {
  const { sources, models, days, billed, planValue, trackingSince } = usage
  const sourceOf = new Map(sources.map(source => [source.id, source]))
  const since = startsBefore(days, trackingSince) && <p className="kq-hint">{t('countedSince', { time: date(trackingSince) })}</p>
  if (sources.length === 0) return <><p className="kq-empty">{t('noUsage')}</p>{since}</>
  const idOf = ({ source, model }: { source: string; model: string }) => `${source} ${model}`
  return (
    <>
      <div className="kq-block">
        <div className="kq-card">
          <Row title={t('billed')} hint={t('billedHint')}><span className="kq-figure">{money(t, billed)}</span></Row>
          <Row title={t('planValue')} hint={t('planValueHint')}><span className="kq-figure">{money(t, planValue)}</span></Row>
        </div>
        {since}
      </div>
      <Breakdown t={t} title={t('sources')} first={t('source')} daily={t('dailySources')} range={usage.range} slots={slots.sources}
        days={days.map(day => ({ date: day.date, parts: day.sources }))}
        parts={sources.map(source => ({ ...source, note: t(source.kind) }))} />
      <Breakdown t={t} title={t('models')} first={t('model')} daily={t('dailyModels')} range={usage.range} slots={slots.models}
        days={days.map(day => ({ date: day.date, parts: day.models.map(model => ({ id: idOf(model), totalTokens: model.totalTokens })) }))}
        parts={models.map(model => ({
          ...model, id: idOf(model), name: model.model, note: t('byProvider', { name: sourceOf.get(model.source)?.name ?? model.source }),
          kind: sourceOf.get(model.source)?.kind ?? 'other',
        }))} />
    </>
  )
}

interface Used { id: string; name: string; note: string; kind: SourceKind; requests: number; totalTokens: number; cost: Money | null }
/** The table has the rest. */
const RANKED = 10

/** Tokens over time, then who used the most. The same in numbers is folded away below. */
function Breakdown({ t, title, first, daily, range, days, parts, slots }: {
  t: Translate; title: string; first: string; daily: string; range: Range
  days: readonly { date: string; parts: readonly Part[] }[]; parts: readonly Used[]; slots: Map<string, number>
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  assignSlots(slots, parts, SLOTS)
  const total = parts.reduce((sum, { totalTokens }) => sum + totalTokens, 0)
  // Images and videos come without tokens.
  const tokens = ({ totalTokens, requests }: Used) => totalTokens === 0 && requests > 0 ? t('notCounted') : compact(totalTokens)
  const listed = ({ kind, cost }: Used) => kind === 'subscription' && cost !== null
  /** Two providers can have the same model. */
  const isShared = ({ id, name }: Used) => parts.some(part => part.id !== id && part.name === name)
  return parts.length > 0 && (
    <section className="kq-block" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {days.length > 1 && total > 0 && <DailyChart t={t} range={range} days={days} parts={parts.map(part => ({ ...part, name: isShared(part) ? `${part.name} ${part.note}` : part.name }))} label={daily} slots={slots} />}
      <ol className="kq-ranks">
        {parts.slice(0, RANKED).map((part, index) => {
          const share = total === 0 ? 0 : part.totalTokens / total * 100
          return (
            <li key={part.id} className="kq-rank">
              <span className="kq-rank-place" aria-hidden="true">{index + 1}</span>
              <span className="kq-rank-name" title={part.name}>{part.name}</span>
              <b>{tokens(part)}</b>
              <small>{part.note}</small>
              <small>{part.totalTokens > 0 && share < 1 ? '<1' : Math.round(share)}%</small>
              <span className="kq-share" aria-hidden="true"><span data-slot={slots.get(part.id) ?? SLOTS} style={{ width: `${share}%` }} /></span>
              <small>{part.requests === 1 ? t('oneRequest') : t('requestCount', { count: whole(part.requests) })}</small>
              <small>{part.cost === null ? t('costUnknown') : money(t, part.cost)}{listed(part) && ` ${t('atListPrice')}`}</small>
            </li>
          )
        })}
      </ol>
      <Button variant="ghost" size="sm" className="kq-more" aria-label={`${t(open ? 'hideTable' : 'showTable')}, ${title}`} aria-expanded={open} aria-controls={`${id}-table`}
        icon={open ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />} onClick={() => { setOpen(!open) }}>{t(open ? 'hideTable' : 'showTable')}</Button>
      <div id={`${id}-table`} hidden={!open}>
        <table className="kq-table" aria-labelledby={id}>
          <thead><tr><th scope="col">{first}</th><th scope="col">{t('requests')}</th><th scope="col">{t('tokens')}</th><th scope="col">{t('cost')}</th></tr></thead>
          <tbody>
            {parts.map(part => (
              <tr key={part.id}>
                <th scope="row">{part.name}<small>{part.note}</small></th>
                <td>{whole(part.requests)}</td>
                <td>{tokens(part)}</td>
                <td>{money(t, part.cost)}{listed(part) && <small>{t('atListPrice')}</small>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
