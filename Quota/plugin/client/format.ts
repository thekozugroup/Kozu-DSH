/** Numbers, dates and thresholds as the page shows them. */
import type { Api, Money, UsageSource } from './types.ts'
import type { Translate } from './locales.ts'

export const compact = (value: number): string =>
  new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)

export const whole = (value: number): string => new Intl.NumberFormat('en').format(value)

export function dollars(usd: number, digits: Intl.NumberFormatOptions = {}): string {
  // Less than a cent still costs something, so it must not round to $0.00.
  const tiny = usd > 0 && usd < 0.01
  return new Intl.NumberFormat('en', { style: 'currency', currency: 'USD', ...tiny ? { maximumSignificantDigits: 1 } : digits }).format(usd)
}

/** A limit reads "$50", not "$50.00". */
export const limitDollars = (usd: number): string => dollars(usd, { trailingZeroDisplay: 'stripIfInteger' })

export function money(t: Translate, value: Money | null): string {
  // Nothing but unpriced requests says nothing about the cost.
  if (value === null || value.partial && value.usd === 0) return t('unknown')
  const amount = dollars(value.usd)
  return value.partial ? t('atLeast', { amount }) : amount
}

export type Level = 'ok' | 'warning' | 'critical' | 'full'

/** Judged on the rounded number, so the words agree with the figure beside them. */
export function level(percent: number): Level {
  const shown = Math.round(percent)
  return percent >= 100 ? 'full' : shown >= 95 ? 'critical' : shown >= 80 ? 'warning' : 'ok'
}

const DAY = 86_400_000

/** "2:00 PM" today, "Tue 2:00 PM" within a week, otherwise "Jan 5". */
export function moment(at: number, now = Date.now()): string {
  const time = { hour: 'numeric', minute: '2-digit' } as const
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString()
  const options: Intl.DateTimeFormatOptions = sameDay ? time
    : Math.abs(at - now) < 6 * DAY ? { weekday: 'short', ...time }
      : { month: 'short', day: 'numeric' }
  return new Intl.DateTimeFormat('en', options).format(at)
}

/** "Jan 1". */
export const date = (at: number): string => new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(at)

/** A `YYYY-MM-DD` day, read as a local date. */
export function day(date: string, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }): string {
  return new Intl.DateTimeFormat('en', options).format(localDay(date))
}

function localDay(date: string): Date {
  const [year = 0, month = 1, dayOfMonth = 1] = date.split('-').map(Number)
  return new Date(year, month - 1, dayOfMonth)
}

/** Round axis steps from 0 to at least `max`. From dsh-plugin-subscriptions (MIT, V1ki). */
export function niceTicks(max: number, segments = 4): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0, 1]
  const rough = max / segments
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const residual = rough / magnitude
  const step = magnitude * (residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10)
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => index * step)
}

/** At most `target` evenly spread positions, always with the first and the last. */
export function spread(length: number, target: number): Set<number> {
  const count = Math.min(length, target)
  return new Set(Array.from({ length: count }, (_, index) => count === 1 ? 0 : Math.round(index * (length - 1) / (count - 1))))
}

/**
 * Gives each source or model a colour slot the first time it is seen, biggest first, and
 * never moves it: it keeps its colour when the range changes.
 */
export function assignSlots(slots: Map<string, number>, sources: readonly Pick<UsageSource, 'id' | 'totalTokens'>[], size: number): Map<string, number> {
  for (const source of sources) {
    if (slots.size < size && source.totalTokens > 0 && !slots.has(source.id)) slots.set(source.id, slots.size)
  }
  return slots
}

/** How much of its monthly limit an API has used. Null without a limit or without a known spend. */
export const limitPercent = ({ spentThisMonth, monthlyLimitUsd }: Pick<Api, 'spentThisMonth' | 'monthlyLimitUsd'>): number | null =>
  spentThisMonth === null || monthlyLimitUsd === null ? null
    : monthlyLimitUsd <= 0 ? 100 : spentThisMonth.usd / monthlyLimitUsd * 100

/** The start of the month after the one that began at `monthStartsAt`. */
export function nextMonth(monthStartsAt: number): number {
  const start = new Date(monthStartsAt)
  return new Date(start.getFullYear(), start.getMonth() + 1, 1).getTime()
}

/** Whether the days shown begin before Quota started counting. */
export const startsBefore = (days: readonly { date: string }[], trackingSince: number): boolean => {
  const first = days[0]
  return first !== undefined && localDay(first.date).getTime() < trackingSince
}

/** A dollar amount someone typed: "50", "$50" or "12.50". Null when it is not one, or not above zero. */
export function parseDollars(text: string): number | null {
  const match = /^\$?\s*(\d+(?:\.\d{1,2})?)$/.exec(text.trim())
  const value = Number(match?.[1])
  return value > 0 ? value : null
}

export function isHttpUrl(text: string): boolean {
  const url = URL.parse(text.trim())
  return url !== null && /^https?:$/.test(url.protocol) && url.hostname !== ''
}
