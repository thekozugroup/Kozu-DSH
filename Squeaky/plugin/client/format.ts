/** Sizes, times and lists as the page shows them. */
import type { Counted, Key, Local, Translate } from './locales.ts'

const DAY = 86_400_000

/** Counted by 1000, as Finder does. */
export function size(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let value = Math.max(0, bytes)
  let unit = 0
  // What would round to 1000 belongs to the next unit.
  while (unit < units.length - 1 && value >= 999.5) {
    value /= 1000
    unit++
  }
  const digits = unit < 2 ? 0 : unit === 2 && value >= 100 ? 0 : unit === 2 ? 1 : 2
  const figure = new Intl.NumberFormat('en', { maximumFractionDigits: digits }).format(value)
  return `${figure} ${unit === 0 && figure === '1' ? 'byte' : units[unit]}`
}

export const sum = (items: readonly { bytes: number }[]): number => items.reduce((sum, { bytes }) => sum + bytes, 0)

const clock = (at: number): string => new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(at)

function date(at: number, now: number): string {
  const year = new Date(at).getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' } as const
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', ...year }).format(at)
}

/** How many midnights lie between two moments. */
function daysApart(from: number, to: number): number {
  return Math.round((new Date(to).setHours(0, 0, 0, 0) - new Date(from).setHours(0, 0, 0, 0)) / DAY)
}

/** "just now", "5 minutes ago", "yesterday", "on Nov 3". */
export function ago(at: number, now = Date.now()): string {
  const words = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return words.format(-minutes, 'minute')
  const days = daysApart(at, now)
  if (days < 1 || minutes < 360) return words.format(-Math.floor(minutes / 60), 'hour')
  return days < 30 ? words.format(-days, 'day') : `on ${date(at, now)}`
}

/** "today", "tomorrow", "on Nov 3". */
export function day(at: number, now = Date.now()): string {
  const days = daysApart(now, at)
  return Math.abs(days) <= 1 ? new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(days, 'day') : `on ${date(at, now)}`
}

/** "today at 9:00 AM", "tomorrow at 9:00 AM", "on Nov 3 at 9:00 AM". */
export const moment = (at: number, now = Date.now()): string => `${day(at, now)} at ${clock(at)}`

/** "a", "a and b", "a, b and c". */
export const listed = (parts: readonly string[]): string => new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(parts)

/** One after the other. A single one stays as it is, also without a period. */
export const sentences = (...parts: readonly (string | false | null | undefined)[]): string =>
  parts.filter(part => typeof part === 'string' && part !== '')
    .map((part, index, all) => index < all.length - 1 && !/[.?!…]$/.test(part as string) ? `${part}.` : part).join(' ')

/** With `~` for the home folder. */
export const short = (path: string, home: string): string =>
  path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path

/** The folder that something is in. */
export const parent = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'

/** The last part of a path, also of one that ends in a slash. */
export const last = (path: string): string => path.replace(/\/+$/, '').split('/').at(-1) ?? ''

/** To paste into Terminal. */
export const command = (...parts: readonly string[]): string =>
  parts.map(part => /^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll('\'', '\'\\\'\'')}'`).join(' ')

/** Says things that fit the computer DSH runs on. */
export interface Say {
  (key: Key, params?: Record<string, string | number>): string
  /** Where a Mac needs other words than Linux. */
  here: (start: Local, params?: Record<string, string | number>) => string
  /** For one thing, or for several. */
  count: (start: Counted, count: number, params?: Record<string, string | number>) => string
  /** Some names, and how many more there are. */
  names: (names: readonly string[], total?: number, most?: number) => string
}

export const figure = (count: number): string => new Intl.NumberFormat('en').format(count)

export function sayFor(t: Translate, mac: boolean): Say {
  const kind = mac ? 'mac' : 'pc'
  const place = { here: t(`here.${kind}`), Here: t(`Here.${kind}`), finder: t(`finder.${kind}`) }
  const say = (key: Key, params?: Record<string, string | number>) => t(key, { ...place, ...params })
  return Object.assign(say, {
    here: (start: Local, params?: Record<string, string | number>) => say(`${start}.${kind}`, params),
    count: (start: Counted, count: number, params?: Record<string, string | number>) =>
      say(`${start}.${count === 1 ? 'one' : 'other'}`, { count: figure(count), ...params }),
    names: (names: readonly string[], total = names.length, most = 3) => {
      const shown = names.slice(0, total > most ? most - 1 : most)
      const more = total - shown.length
      return more > 0 && shown.length > 0 ? say('and', { names: shown.join(', '), count: figure(more) }) : shown.join(', ')
    },
  })
}
