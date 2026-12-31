import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { test } from 'node:test'
import { failed, reason, squeakyError } from '../lib/failure.js'
import { at, write } from './setup.js'
const { isRecord, list, Stored } = await import('../lib/store.js')

test('a missing or damaged file is read as nothing, and the next change repairs it', async () => {
  const stored = new Stored(at('data', 'a.json'), list)
  assert.deepEqual(await stored.get(), [])
  write(stored.path, '[1, 2')
  assert.deepEqual(await stored.get(), [])
  assert.deepEqual(await stored.change(value => [...value, 3]), [3])
  assert.equal(readFileSync(stored.path, 'utf8'), '[3]')
})

test('changes at the same time all count', async () => {
  const stored = new Stored(at('data', 'a.json'), list)
  await Promise.all([1, 2, 3, 4, 5].map(number => stored.change(value => [...value, number])))
  assert.deepEqual((await stored.get()).sort(), [1, 2, 3, 4, 5])
})

test('a change to nothing leaves the file alone', async () => {
  const stored = new Stored(at('data', 'a.json'), list)
  assert.deepEqual(await stored.change(() => undefined), [])
  assert.throws(() => statSync(stored.path), { code: 'ENOENT' })
})

test('only records are records', () => {
  assert.deepEqual([{}, [], null, 'a', undefined].map(isRecord), [true, false, false, false, false])
})

test('the page gets a code it has words for, and DSH the shape it wants', () => {
  assert.deepEqual(reason(squeakyError('busy', 'Xcode')), { code: 'busy', message: 'Xcode' })
  assert.deepEqual(reason(Object.assign(new Error('no'), { code: 'EACCES' })), { code: 'internal', message: 'no' })
  assert.deepEqual(failed('odd'), { ok: false, error: { code: 'internal', message: 'odd', details: {} } })
})
