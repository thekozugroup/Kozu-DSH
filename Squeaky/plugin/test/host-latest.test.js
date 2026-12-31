import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pause, settle } from './setup.js'
const { Latest, within } = await import('../lib/latest.js')

/** Something that is asked, and answers when the test says so. */
function slow(freshMs) {
  const asked = []
  const latest = new Latest(() => { const question = Promise.withResolvers(); asked.push(question); return question.promise }, freshMs)
  return { asked, latest }
}

test('an answer is good for a while, and nobody waits long for the next one', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 })
  const { asked, latest } = slow(1000)
  const first = [latest.get(), latest.get()]
  asked[0].resolve('one')
  assert.deepEqual([await Promise.all(first), latest.last, asked.length], [['one', 'one'], 'one', 1])
  t.mock.timers.tick(1000)
  assert.deepEqual([await latest.get(), asked.length], ['one', 1])
  t.mock.timers.tick(1)
  assert.equal(await latest.get(), 'one', 'it is still on its way')
  asked[1].resolve('two')
  await settle()
  assert.deepEqual([await latest.get(), asked.length], ['two', 2])
})

test('without any answer yet, nobody waits long', async () => {
  const { asked, latest } = slow(1000)
  const start = performance.now()
  assert.equal(await latest.get(), undefined)
  assert.ok(performance.now() - start < 1000)
  asked[0].resolve(false)
  await settle()
  assert.equal(await latest.get(), false)
})

test('a failure is no answer, and it is asked again', async () => {
  const { asked, latest } = slow(1000)
  const get = latest.get()
  asked[0].reject(new Error('no'))
  assert.equal(await get, undefined)
  const again = latest.get()
  asked[1].resolve('yes')
  assert.equal(await again, 'yes')
})

test('once something has changed, an answer that is on its way does not count', async () => {
  const { asked, latest } = slow(1000)
  void latest.get()
  latest.forget()
  const now = latest.get()
  asked[0].resolve('before')
  asked[1].resolve('after')
  assert.equal(await now, 'after')
  await settle()
  assert.equal(latest.last, 'after')
})

test('something that takes longer than somebody waits is left alone', async () => {
  assert.equal(await within(pause(500).then(() => 'late'), 10), undefined)
  assert.equal(await within(Promise.resolve('soon'), 10), 'soon')
  await assert.rejects(within(Promise.reject(new Error('no')), 10), { message: 'no' })
})
