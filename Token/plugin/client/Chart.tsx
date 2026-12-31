/** Daily tokens as stacked columns. Adapted from UsageCharts.tsx in dsh-plugin-subscriptions (MIT, V1ki). */
import { useState, type KeyboardEvent } from 'react'
import { compact, day, ticks, total } from './format.ts'
import type { Translate } from './locales.ts'
import type { Day, Tokens } from './types.ts'

/** From the bottom of a column to its top. */
const SERIES = ['left', 'read'] as const

export function DailyChart({ t, days }: { t: Translate; days: readonly Day[] }) {
  /** `spoken` is read out. It keeps the words of the key press, because the page reads its figures again every minute. */
  const [picked, setPicked] = useState<{ index: number; spoken?: string } | null>(null)
  const last = days.length - 1
  const at = picked === null ? null : Math.min(picked.index, last)
  // A column cannot be lower than nothing. The total still counts such a day as it was.
  const tokens = (from: Tokens, series: typeof SERIES[number]) => Math.max(0, from[series])
  const height = (one: Tokens) => tokens(one, 'left') + tokens(one, 'read')
  const lines = ticks(Math.max(...days.map(height)))
  const top = lines.at(-1)!
  const shown = at === null ? total(days) : days[at]!
  const words = (one: Day) => [day(one.date, 'short'), ...SERIES.map(series => `${t(series)} ${compact(tokens(one, series))}`)].join('. ')
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const index = { ArrowLeft: Math.max(0, (at ?? days.length) - 1), ArrowRight: Math.min(last, (at ?? -1) + 1), Home: 0, End: last, Escape: null }[event.key]
    if (index === undefined || index === null && at === null) return
    event.preventDefault()
    setPicked(index === null ? null : { index, spoken: words(days[index]!) })
  }
  return (
    <div className="token-chart" onPointerLeave={() => { setPicked(null) }}>
      <div className="token-legend">
        <span className="token-legend-period">{at === null ? t('period') : day(days[at]!.date, 'short')}</span>
        {SERIES.map(series => (
          <span key={series}><span className="token-swatch" data-series={series} />{t(series)} <b>{compact(tokens(shown, series))}</b></span>
        ))}
        <span className="token-legend-unit">{t('unit')}</span>
      </div>
      {/* The legend cannot do this, because it also follows the pointer and every refresh. */}
      <p className="token-spoken" role="status">{picked?.spoken}</p>
      {/* Outside an application, screen readers on Windows keep the arrow keys for themselves. */}
      <div className="token-plot" role="application" tabIndex={0} aria-label={`${t('daily')}. ${t('dailyHelp')}`} onKeyDown={onKeyDown} onBlur={() => { setPicked(null) }}>
        <div aria-hidden="true">
          {lines.map(line => <div key={line} className="token-line" style={{ bottom: `${line / top * 100}%` }}><span>{compact(line)}</span></div>)}
          <div className="token-columns">
            {days.map((one, index) => {
              const pick = () => { setPicked({ index }) }
              // A finger leaves the column before its tap counts as a click.
              return (
                <div key={one.date} className="token-column" data-picked={index === at || undefined} onPointerEnter={pick} onClick={pick}>
                  <div className="token-bar" style={{ height: `${height(one) / top * 100}%` }}>
                    {SERIES.map(series => tokens(one, series) > 0 && <span key={series} data-series={series} style={{ flexGrow: one[series] }} />)}
                  </div>
                  {/* Counted back from today, so that the labels stay a week apart. */}
                  {(last - index) % 7 === 0 && <span className="token-date">{day(one.date)}</span>}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
