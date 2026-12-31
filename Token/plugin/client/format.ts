/** The figures of the page, and how its numbers and dates are written. */
import type { Tokens } from './types.ts'

export const total = (rows: readonly Tokens[]): Tokens =>
  rows.reduce((sum, { left, read }) => ({ left: sum.left + left, read: sum.read + read }), { left: 0, read: 0 })

/** How much of everything was left out: "30%", rounded down. */
export function share({ left, read }: Tokens): string {
  // Multiplied first, because 29 / 100 * 100 is less than 29.
  const percent = Math.floor(left * 100 / (left + read))
  return percent < 1 ? '<1%' : `${percent}%`
}

/** At most two digits that count: "3M", "6.8M", "130K". */
export const compact = (value: number): string =>
  new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 2 }).format(value)

/** The lines of an axis from 0 to at least `max`: at most five, in round steps that `compact` writes exactly. */
export function ticks(max: number): number[] {
  const power = 10 ** Math.floor(Math.log10(max / 4))
  const step = [1, 2, 2.5, 5, 10].map(round => round * power).find(round => round >= max / 4)!
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => index * step)
}

/** "2:00 PM" today, otherwise "Dec 24, 2:00 PM". */
export function moment(at: number, now = Date.now()): string {
  const today = new Date(at).toDateString() === new Date(now).toDateString()
  return new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit', ...!today && { month: 'short', day: 'numeric' } }).format(at)
}

/** A `YYYY-MM-DD` day as "Dec 26", or as "Sat, Dec 26" with its weekday. */
export const day = (date: string, weekday?: 'short'): string =>
  // Such a date is read as midnight in UTC, so it has to be written in UTC as well.
  new Intl.DateTimeFormat('en', { weekday, month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(date))
