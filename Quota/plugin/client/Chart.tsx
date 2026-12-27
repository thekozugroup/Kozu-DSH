/** Daily tokens as stacked columns. Adapted from UsageCharts.tsx in dsh-plugin-subscriptions (MIT, V1ki). */
import { useState, type KeyboardEvent } from 'react'
import { compact, day, niceTicks, spread } from './format.ts'
import type { Translate } from './locales.ts'
import type { Usage } from './types.ts'

/** As many colours as stay apart for colour-blind readers in both themes. The rest is "Other". */
export const SLOTS = 3
const X_LABELS = 7

export function DailyChart({ t, usage, slots }: { t: Translate; usage: Usage; slots: ReadonlyMap<string, number> }) {
  const [picked, setPicked] = useState<number | null>(null)
  const { days } = usage
  const slotOf = (id: string) => slots.get(id) ?? SLOTS
  const stacks = days.map(({ sources }) => {
    const stack = Array<number>(SLOTS + 1).fill(0)
    for (const { id, totalTokens } of sources) stack[slotOf(id)]! += totalTokens
    return stack
  })
  const sum = (stack: readonly number[]) => stack.reduce((total, tokens) => total + tokens, 0)
  const ticks = niceTicks(Math.max(...stacks.map(sum)))
  const top = ticks.at(-1)!
  const labelled = spread(days.length, X_LABELS)
  const at = picked === null ? null : Math.min(picked, days.length - 1)

  const names = new Map(usage.sources.filter(source => slots.has(source.id)).map(source => [slotOf(source.id), source.name]))
  if (stacks.some(stack => stack[SLOTS]! > 0)) names.set(SLOTS, t('otherSources'))
  const shown = at === null ? null : stacks[at]!
  const rangeTotal = (slot: number) => stacks.reduce((total, stack) => total + stack[slot]!, 0)

  const onKeyDown = (event: KeyboardEvent) => {
    const last = days.length - 1
    const next = { ArrowLeft: Math.max(0, (at ?? days.length) - 1), ArrowRight: Math.min(last, (at ?? -1) + 1), Home: 0, End: last, Escape: null }[event.key]
    if (next === undefined || event.key === 'Escape' && at === null) return
    event.preventDefault()
    setPicked(next)
  }
  return (
    <div className="kq-chart" role="group" tabIndex={0} aria-label={t('dailyHelp')} onKeyDown={onKeyDown}
      onBlur={() => { setPicked(null) }} onPointerLeave={() => { setPicked(null) }}>
      <div className="kq-legend" role="status">
        <span className="kq-legend-day">{at === null ? t(usage.range) : day(days[at]!.date, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
        {[...names].sort(([a], [b]) => a - b).map(([slot, name]) => (
          <span key={slot} className="kq-legend-item">
            <span className="kq-swatch" data-slot={slot} />{name} <b>{compact(shown === null ? rangeTotal(slot) : shown[slot]!)}</b>
          </span>
        ))}
      </div>
      <div className="kq-plot" aria-hidden="true">
        {ticks.map(tick => <div key={tick} className="kq-tick" style={{ bottom: `${tick / top * 100}%` }}><span>{compact(tick)}</span></div>)}
        <div className="kq-columns">
          {stacks.map((stack, index) => (
            <div key={days[index]!.date} className="kq-column" data-picked={index === at || undefined} onPointerEnter={() => { setPicked(index) }}>
              <div className="kq-bar" style={{ height: `${sum(stack) / top * 100}%` }}>
                {stack.map((tokens, slot) => tokens > 0 && <span key={slot} data-slot={slot} style={{ flexGrow: tokens }} />)}
              </div>
              {labelled.has(index) && <span className="kq-day">{day(days[index]!.date)}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
