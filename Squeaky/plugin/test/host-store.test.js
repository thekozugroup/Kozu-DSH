import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync } from 'node:fs'
import { uptime } from 'node:os'
import { test } from 'node:test'
import { failed, reason, squeakyError } from '../lib/failure.js'
import { at, until, write } from './setup.js'
const { bootedAt, isRecord, list, locked, Stored } = await import('../lib/store.js')

test('a missing or damaged file is read as nothing, and the next change repairs it', async () => {
  const stored = new Stored(at('data', 'a.json'), list)
  assert.deepEqual(await stored.get(), [])
  write(stored.path, '[1, 2')
  assert.deepEqual(await stored.get(), [])
  assert.deepEqual(await stored.change(value => [...value, 3]), [3])
  assert.deepEqual([stored.path, `${stored.path}.damaged`].map(path => readFileSync(path, 'utf8')), ['[3]', '[1, 2'], 'somebody can still want what was in it')
})

test('a file that cannot be read right now is not replaced', async () => {
  const stored = new Stored(at('data', 'a.json'), list)
  mkdirSync(stored.path, { recursive: true })
  assert.deepEqual(await stored.get(), [])
  await assert.rejects(stored.change(value => [...value, 3]), { code: 'EISDIR' })
  assert.ok(statSync(stored.path).isDirectory())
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

test('a lock that nobody holds does not block for good, and one that somebody holds does', async () => {
  const path = at('a.json')
  const LONG_AGO = 60_000
  /** @type {[string, string | number, number, boolean][]} */
  const cases = [
    ['a full disk left it empty', '', Date.now() - LONG_AGO, true],
    ['somebody is making it right now', '', Date.now(), false],
    ['it is from an earlier Squeaky in this process', process.pid, Date.now(), true],
    ['it is of a program that runs', process.ppid, Date.now(), false],
    ['another program has this number since the computer was started again', process.ppid, bootedAt() - LONG_AGO, true],
  ]
  for (const [what, holder, at, free] of cases) {
    write(`${path}.lock`, String(holder))
    utimesSync(`${path}.lock`, at / 1000, at / 1000)
    const attempt = locked(path, async () => 'done', { waitMs: 0 })
    if (free) assert.equal(await attempt, 'done', what)
    else await assert.rejects(attempt, { code: 'FILE_LOCK_TIMEOUT' }, what)
    assert.equal(existsSync(`${path}.lock`), !free, what)
  }
  assert.ok(Math.abs(Date.now() - uptime() * 1000 - bootedAt()) < 1000)
})

test('somebody in this process who holds a lock keeps it', async () => {
  mkdirSync(at(), { recursive: true })
  const path = at('a.json')
  const { promise, resolve } = Promise.withResolvers()
  const first = locked(path, () => promise)
  await until(() => { assert.ok(existsSync(`${path}.lock`)) })
  await assert.rejects(locked(path, async () => 'too early', { waitMs: 0 }), { code: 'FILE_LOCK_TIMEOUT' })
  resolve('done')
  assert.equal(await first, 'done')
  assert.equal(await locked(path, async () => 'now'), 'now')
})

test('a full disk is told as such, and leaves nothing that blocks', async () => {
  const stored = new Stored(at('data', 'a.json'), list)
  await stored.change(() => [1])
  squeakyTest.full = true
  const error = await stored.change(() => [2]).catch(error => error)
  assert.equal(reason(error).code, 'disk_full')
  assert.deepEqual([await stored.get(), existsSync(`${stored.path}.lock`)], [[1], false])
  squeakyTest.full = false
  assert.deepEqual(await stored.change(value => [...value, 2]), [1, 2])
  // The engine and Git say it in words.
  assert.deepEqual(['No space left on device (os error 28)', 'Disc quota exceeded', 'disk full'].map(message => reason(squeakyError('internal', message)).code), ['disk_full', 'disk_full', 'internal'])
})

test('only records are records', () => {
  assert.deepEqual([{}, [], null, 'a', undefined].map(isRecord), [true, false, false, false, false])
})

test('the page gets a code it has words for, and DSH the shape it wants', () => {
  assert.deepEqual(reason(squeakyError('busy', 'Xcode')), { code: 'busy', message: 'Xcode' })
  assert.deepEqual(reason(Object.assign(new Error('no'), { code: 'EACCES' })), { code: 'internal', message: 'no' })
  assert.deepEqual(failed('odd'), { ok: false, error: { code: 'internal', message: 'odd', details: {} } })
})
