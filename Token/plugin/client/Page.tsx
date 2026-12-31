/** The Token page: what was left out of tool results, and what Token may do. */
import { useEffect, useId, useRef, useState } from 'react'
import {
  Button, FailureNotice, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, useRetryNotice,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DailyChart } from './Chart.tsx'
import { compact, day, moment, share, total } from './format.ts'
import type { Given } from './index.tsx'
import type { Translate } from './locales.ts'
import { Group, Loading, Row, SwitchRow } from './parts.tsx'
import type { Savings } from './types.ts'

const MINUTE = 60_000
const SWITCHES = ['shortenResults', 'shortAnswers', 'lessCode'] as const

export function Page({ t, useSavings, useSettings, refresh, save }: { t: Translate } & Given) {
  const { value: savings, at, error, loading } = useSavings(snapshot => snapshot)
  const { status, value: settings, writable } = useSettings(snapshot => snapshot)
  useEffect(() => {
    const read = () => { if (document.visibilityState === 'visible') refresh() }
    read()
    const timer = setInterval(read, MINUTE)
    document.addEventListener('visibilitychange', read)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [refresh])
  let problem = error === null ? undefined : t(error.code, { message: error.message ?? '' })
  if (problem !== undefined && savings !== null) problem += ` ${t('old', { time: moment(at) })}`
  // Without DSH's `retryBusy`: it disables the button while the page reads, and the keyboard focus would be gone.
  const { message, retryFailed, onRetry } = useRetryNotice(problem, loading, refresh)
  const heading = useRef<HTMLHeadingElement>(null)
  const told = useRef(message)
  // The button goes away when the page could read again. Then its focus goes to the title, as on DSH's own pages.
  useEffect(() => {
    if (told.current !== undefined && message === undefined && document.activeElement === document.body) heading.current?.focus({ preventScroll: true })
    told.current = message
  }, [message])
  return (
    <section className="token-page" lang="en" aria-label={t('title')}><div className="token-content">
      <header className="token-heading" data-window-drag><h1 ref={heading} tabIndex={-1}>{t('title')}</h1></header>
      {status === 'unavailable' ? <FailureNotice message={t('settingsGone')} /> : (
        <div className="token-panel">
          {savings?.engine === 'failed' && <FailureNotice message={t('engineFailed')} />}
          <Group title={t('heading')}>
            {message !== undefined && (
              <FailureNotice message={message} retryLabel={t('tryAgain')} retryFailed={retryFailed} onRetry={onRetry}>
                {error?.code === 'internal' ? error.message : undefined}
              </FailureNotice>
            )}
            {savings !== null ? <SavingsView t={t} savings={savings} /> : message === undefined && <Loading t={t} />}
          </Group>
          {settings !== undefined && (
            <Group title={t('settings')}>
              <div className="token-card">
                {SWITCHES.map(field => (
                  <SwitchRow key={field} t={t} title={t(field)} hint={t(`${field}Hint`)} checked={settings[field]} disabled={!writable} save={next => save(field, next)} />
                ))}
              </div>
              {!writable && <p className="token-hint">{t('readOnly')}</p>}
              <p className="token-hint">{t('modes')}</p>
            </Group>
          )}
        </div>
      )}
    </div></section>
  )
}

/** What DSH shows of Token on its Plugins page, in the form of DSH's own Bots. */
export function Summary({ t, openPage }: { t: Translate; openPage: () => void }) {
  return (
    <div className="token-summary" lang="en">
      <h4>{t('title')}</h4>
      <div><p>{t('summary')}</p><Button variant="outline" size="sm" onClick={openPage}>{t('openPage')}</Button></div>
    </div>
  )
}

function SavingsView({ t, savings: { since, engine, days, tools } }: { t: Translate; savings: Savings }) {
  if (days.length === 0) return <p className="token-status">{t('nothingCounted')}{engine === 'ready' && ` ${t('whatCounts')}`}</p>
  const all = total(days)
  return (
    <>
      <div className="token-card">
        <Row title={t('left')} hint={t('leftHint')}>
          <span className="token-figure">{all.left > 0 ? t('figure', { tokens: compact(all.left), share: share(all) }) : t('none')}</span>
        </Row>
      </div>
      {days.length < 30 && <p className="token-hint">{t('countedSince', { day: day(since) })}</p>}
      {/* One column alone would say no more than the figure above. */}
      {days.filter(({ left, read }) => left > 0 || read > 0).length > 1 && <DailyChart t={t} days={days} />}
      {tools.length > 0 && <ByTool t={t} tools={tools} />}
    </>
  )
}

function ByTool({ t, tools }: { t: Translate; tools: Savings['tools'] }) {
  const tableId = useId()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="ghost" size="sm" className="token-more" aria-expanded={open} aria-controls={tableId} onClick={() => { setOpen(!open) }}
        icon={open ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}>{t('byTool')}</Button>
      <table className="token-table" id={tableId} hidden={!open} aria-label={t('byTool')}>
        <thead><tr><th scope="col">{t('tool')}</th><th scope="col">{t('left')}</th><th scope="col">{t('read')}</th></tr></thead>
        <tbody>
          {[...tools].sort((a, b) => b.left - a.left).map(tool => (
            <tr key={tool.id}>
              <th scope="row">{t(tool.id)}</th>
              <td>{tool.left > 0 ? `${compact(tool.left)}, ${share(tool)}` : '0'}</td>
              <td>{compact(tool.read)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}
