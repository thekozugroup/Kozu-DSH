import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assignSlots, compact, date, dollars, isHttpUrl, level, limitDollars, limitPercent, moment, money, nextMonth, niceTicks, parseDollars, spread, startsBefore,
} from '../client/format.ts'
import { en } from '../client/locales.ts'
import { createSources, followLogin, refreshShown, Source } from '../client/state.ts'

const t = (key, params = {}) => en[key].replace(/\{(\w+)\}/g, (_, name) => String(params[name]))
const ok = value => ({ ok: true, value })
const refused = (code, message = '') => ({ ok: false, error: { code, message } })

/** A source whose answers arrive when the test says so. */
function manual() {
  const asked = []
  const ask = fresh => new Promise((resolve, reject) => { asked.push({ fresh, resolve, reject }) })
  return { asked, source: new Source(ask) }
}
const settled = () => new Promise(resolve => { setTimeout(resolve) })

test('money is never shown as less than it may be', () => {
  assert.equal(money(t, null), 'Unknown')
  assert.equal(money(t, { usd: 0, partial: true }), 'Unknown')
  assert.equal(money(t, { usd: 0, partial: false }), '$0.00')
  assert.equal(money(t, { usd: 188.4, partial: true }), 'At least $188.40')
  assert.equal(dollars(0.004), '$0.004')
  assert.equal(limitDollars(50), '$50')
  assert.equal(limitDollars(12.5), '$12.50')
})

test('levels agree with the rounded figure beside them', () => {
  assert.deepEqual([0, 79.4, 79.6, 94.4, 94.6, 99.4, 100, 130].map(level), ['ok', 'ok', 'warning', 'warning', 'critical', 'critical', 'full', 'full'])
})

test('a limit has a percentage only when both sides are known', () => {
  assert.equal(limitPercent({ spentThisMonth: null, monthlyLimitUsd: 50 }), null)
  assert.equal(limitPercent({ spentThisMonth: { usd: 5, partial: false }, monthlyLimitUsd: null }), null)
  assert.equal(limitPercent({ spentThisMonth: { usd: 40, partial: true }, monthlyLimitUsd: 50 }), 80)
})

test('typed amounts', () => {
  assert.deepEqual(['50', ' $12.50 ', '0.01', '0', '-5', '5.123', 'abc', ''].map(parseDollars), [50, 12.5, 0.01, null, null, null, null, null])
})

test('only web addresses are opened', () => {
  assert.deepEqual(['https://example.com/v1', 'http://workstation:8080', 'javascript:alert(1)', 'file:///etc/hosts', 'example.com', ''].map(isHttpUrl), [true, true, false, false, false, false])
})

test('dates', () => {
  const now = new Date(2026, 11, 26, 12).getTime()
  const plain = text => text.replace(/\s/g, ' ')
  assert.equal(plain(moment(new Date(2026, 11, 26, 14).getTime(), now)), '2:00 PM')
  assert.equal(plain(moment(new Date(2026, 11, 29, 14).getTime(), now)), 'Tue 2:00 PM')
  assert.equal(moment(new Date(2027, 0, 5, 14).getTime(), now), 'Jan 5')
  assert.equal(date(nextMonth(new Date(2026, 11, 1).getTime())), 'Jan 1')
  assert.equal(startsBefore([{ date: '2026-12-20' }], new Date(2026, 11, 22).getTime()), true)
  assert.equal(startsBefore([{ date: '2026-12-20' }], new Date(2026, 11, 19).getTime()), false)
})

test('chart axis and colours', () => {
  assert.deepEqual(niceTicks(1_274_000), [0, 500_000, 1_000_000, 1_500_000])
  assert.equal(compact(1_500_000), '1.5M')
  assert.equal([...spread(30, 7)].length, 7)
  assert.deepEqual([...spread(1, 7)], [0])
  const slots = assignSlots(new Map(), [{ id: 'a', totalTokens: 9 }, { id: 'media', totalTokens: 0 }, { id: 'b', totalTokens: 5 }], 3)
  // Another range, another order: the colours stay, and a fourth source gets none.
  assignSlots(slots, [{ id: 'b', totalTokens: 9 }, { id: 'c', totalTokens: 8 }, { id: 'a', totalTokens: 2 }, { id: 'd', totalTokens: 1 }], 3)
  assert.deepEqual([...slots], [['a', 0], ['b', 1], ['c', 2]])
})

test('an answer that a later one overtook is dropped', async () => {
  const { source, asked } = manual()
  void source.refresh()
  void source.refresh()
  asked[1].resolve(ok('new'))
  await settled()
  asked[0].resolve(ok('old'))
  await settled()
  assert.equal(source.getSnapshot().value, 'new')
  assert.equal(source.getSnapshot().loading, false)
})

test('a failed refresh keeps the last answer and says what went wrong', async () => {
  const { source, asked } = manual()
  void source.refresh()
  asked[0].resolve(ok('known'))
  await settled()
  const { at } = source.getSnapshot()
  void source.refresh()
  asked[1].reject(new Error('HTTP 502'))
  await settled()
  const { value, at: after, error, loading } = source.getSnapshot()
  assert.deepEqual([value, after, error.code, loading], ['known', at, 'unreachable', false])
})

test('a read that began before a change cannot undo it', async () => {
  const { source, asked } = manual()
  void source.refresh()
  assert.equal(await source.change(async () => ok('changed')), null)
  asked[0].resolve(ok('before'))
  await settled()
  assert.equal(source.getSnapshot().value, 'changed')
})

test('a failed change reports why and reads the truth again', async () => {
  const { source, asked } = manual()
  assert.equal((await source.change(async () => refused('owner_running'))).code, 'owner_running')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].fresh, true)
  asked[0].resolve(ok('truth'))
  await settled()
  assert.equal(source.getSnapshot().value, 'truth')
})

test('two changes at once end with what the host says', async () => {
  const { source, asked } = manual()
  let first
  const slow = source.change(() => new Promise(resolve => { first = resolve }))
  await source.change(async () => ok('second'))
  first(ok('first'))
  await slow
  assert.equal(asked.length, 1)
  asked[0].resolve(ok('both'))
  await settled()
  assert.equal(source.getSnapshot().value, 'both')
})

test('only what is on screen is refreshed', async () => {
  const calls = []
  const sources = createSources(async (method, params) => { calls.push([method, params]); return ok({}) })
  const leave = sources.subscriptions.subscribe(() => {})
  await refreshShown(sources, true)
  leave()
  await refreshShown(sources)
  assert.deepEqual(calls.map(([method]) => method), ['subscriptions'])
  assert.equal(calls[0][1].refresh, true)
})

test('a sign-in is followed to its end', async () => {
  const waiting = { flowId: 'f', url: 'https://example.com', state: 'waiting', message: null }
  const answers = [ok(waiting), ok({ ...waiting, state: 'done' })]
  assert.equal((await followLogin(async () => answers.shift(), waiting, new AbortController().signal, 1)).state, 'done')
  assert.equal(await followLogin(async () => ok(waiting), waiting, AbortSignal.timeout(20), 1), null)
})
