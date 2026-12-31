/** What the page computes, and which answers it believes. Needs neither DSH nor a browser. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compact, day, moment, share, ticks, total } from '../client/format.ts'
import { Source } from '../client/state.ts'

const ok = value => ({ ok: true, value })
const refused = (code, message) => ({ ok: false, error: { code, message } })

/** A source whose answers arrive when the test says so. */
function manual() {
  const asked = []
  return { asked, source: new Source(() => new Promise((resolve, reject) => { asked.push({ resolve, reject }) })) }
}
const settled = () => new Promise(resolve => { setTimeout(resolve) })

test('the total subtracts a day on which more was looked up than left out', () => {
  assert.deepEqual(total([{ left: 500, read: 900 }, { left: -200, read: 300 }]), { left: 300, read: 1200 })
  assert.deepEqual(total([]), { left: 0, read: 0 })
})

test('the share is never shown as more than it was', () => {
  const shares = [[29, 71], [309, 691], [999, 1], [5, 0], [10, 990], [9, 991], [1, 999_999]].map(([left, read]) => share({ left, read }))
  assert.deepEqual(shares, ['29%', '30%', '99%', '100%', '1%', '<1%', '<1%'])
})

test('a figure has at most two digits that count', () => {
  assert.deepEqual([0, 7, 345, 19_165, 130_400, 999_999, 2_958_060, 6_809_599].map(compact), ['0', '7', '350', '19K', '130K', '1M', '3M', '6.8M'])
})

test('the axis reaches every column, in steps that are written exactly', () => {
  assert.deepEqual(ticks(698_350).map(compact), ['0', '200K', '400K', '600K', '800K'])
  assert.deepEqual(ticks(1_274_000).map(compact), ['0', '500K', '1M', '1.5M'])
  assert.deepEqual(ticks(10_000).map(compact), ['0', '2.5K', '5K', '7.5K', '10K'])
  const read = text => Number.parseFloat(text) * ({ K: 1e3, M: 1e6, B: 1e9 }[text.at(-1)] ?? 1)
  for (let max = 4; max < 1e10; max *= 1.07) {
    const lines = ticks(max)
    assert.ok(lines.at(-1) >= max && lines.at(-2) < max && lines.length <= 5, `${max}: ${lines}`)
    assert.deepEqual(lines.map(line => read(compact(line))), lines)
  }
})

test('a time names its day only when that is not today', () => {
  const now = new Date(2026, 11, 26, 16).getTime()
  // Between the time and AM or PM, some versions of Intl write another kind of space.
  const at = (...when) => moment(new Date(2026, ...when).getTime(), now).replace(/\s/g, ' ')
  assert.equal(at(11, 26, 14), '2:00 PM')
  assert.equal(at(11, 24, 14), 'Dec 24, 2:00 PM')
})

test('a day keeps its date in every time zone', () => {
  const zone = process.env.TZ
  try {
    for (process.env.TZ of ['America/Los_Angeles', 'Pacific/Auckland']) {
      assert.deepEqual([day('2026-12-26'), day('2026-12-26', 'short')], ['Dec 26', 'Sat, Dec 26'])
    }
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

test('a failed refresh keeps the last good answer and its time', async () => {
  const { asked, source } = manual()
  source.refresh()
  assert.deepEqual(source.getSnapshot(), { value: null, at: 0, error: null, loading: true })
  asked[0].resolve(ok('first'))
  await settled()
  const { at, ...first } = source.getSnapshot()
  assert.deepEqual(first, { value: 'first', error: null, loading: false })
  assert.ok(Math.abs(Date.now() - at) < 5_000)

  source.refresh()
  asked[1].resolve(refused('internal', 'The counts could not be read.'))
  await settled()
  assert.deepEqual(source.getSnapshot(), { value: 'first', at, error: { code: 'internal', message: 'The counts could not be read.' }, loading: false })

  source.refresh()
  asked[2].resolve(ok('third'))
  await settled()
  assert.deepEqual([source.getSnapshot().value, source.getSnapshot().error], ['third', null])
})

test('a channel that breaks counts as no answer', async () => {
  const { asked, source } = manual()
  source.refresh()
  asked[0].reject(new Error('transport failure'))
  await settled()
  assert.deepEqual(source.getSnapshot().error, { code: 'unreachable' })
})

test('only the answer to the newest request counts', async () => {
  const { asked, source } = manual()
  source.refresh()
  source.refresh()
  asked[0].reject(new Error('the connection broke'))
  await settled()
  assert.deepEqual([source.getSnapshot().error, source.getSnapshot().loading], [null, true])
  asked[1].resolve(ok('newest'))
  await settled()
  source.refresh()
  source.refresh()
  asked[3].resolve(ok('even newer'))
  asked[2].resolve(ok('late'))
  await settled()
  assert.deepEqual([source.getSnapshot().value, source.getSnapshot().loading], ['even newer', false])
})

test('a source tells its listeners, and knows when it has none', async () => {
  const { source } = manual()
  let told = 0
  const stop = source.subscribe(() => { told += 1 })
  assert.equal(source.watched, true)
  source.refresh()
  stop()
  source.refresh()
  assert.deepEqual([told, source.watched], [1, false])
})
