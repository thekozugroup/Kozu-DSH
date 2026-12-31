import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Core } from '../lib/core.js'
import { at } from './setup.js'

const command = fileURLToPath(new URL('./fake-core.js', import.meta.url))
const language = process.env.LANG
let core, said
const make = (more) => {
  said = []
  core = new Core({ command, places: { SQUEAKY_WORK_DIR: at() }, log: (text) => { said.push(text) }, ...more })
  core.start()
}
const journal = () => readFileSync(at('journal'), 'utf8')

beforeEach(() => { mkdirSync(at(), { recursive: true }) })
afterEach(async () => {
  await core.stop()
  if (language === undefined) delete process.env.LANG
  else process.env.LANG = language
})

test('answers find their request, whatever the order', async () => {
  make()
  assert.equal(core.problem, null)
  const order = []
  const slow = core.request('slow').then((value) => { order.push('slow'); return value })
  const fast = core.request('echo', { path: '/a' }).then((value) => { order.push('fast'); return value })
  assert.deepEqual(await Promise.all([slow, fast]), ['late', { path: '/a', note: 'a\u2028b' }])
  assert.deepEqual(order, ['fast', 'slow'])
  await assert.rejects(core.request('refuse'), { code: 'busy', message: 'Xcode' })
  assert.equal((await core.request('long')).length, 3_000_000)
})

test('the engine gets the listed environment and nothing else', async () => {
  process.env.SOME_API_KEY = 'hidden'
  try {
    make()
    await core.request('echo')
  } finally {
    delete process.env.SOME_API_KEY
  }
  const env = JSON.parse(journal().split('\n')[0].slice('start '.length))
  assert.equal(env.SQUEAKY_WORK_DIR, at())
  assert.equal(env.PATH, process.env.PATH)
  assert.ok(!Object.values(env).includes('hidden'))
})

test('a crash fails what was waiting, and the engine comes back', async () => {
  make()
  const waiting = core.request('slow')
  const crash = core.request('crash')
  await assert.rejects(waiting, { code: 'core_unavailable' })
  await assert.rejects(crash, { code: 'core_unavailable', message: /it broke/ })
  assert.equal(core.problem, 'it broke')
  await assert.rejects(core.request('echo'), { code: 'core_unavailable' })
  await sleep(1300)
  assert.equal((await core.request('echo', { path: '/b' })).path, '/b')
  assert.deepEqual([core.problem, said.length], [null, 1])
})

test('a program that cannot start is a problem of Squeaky alone', async () => {
  make({ command: '/nowhere/dsh-squeaky' })
  await assert.rejects(core.request('echo'), { code: 'core_unavailable', message: /ENOENT/ })
  await core.stop()
  process.env.LANG = 'broken'
  make()
  await assert.rejects(core.request('echo'), { code: 'core_unavailable', message: /no folder/ })
})

test('a line that is no answer disturbs nobody, and is not repeated in the log', async () => {
  make()
  assert.equal(await core.request('garbage'), 'after')
  assert.equal(said.length, 1)
  assert.doesNotMatch(said[0], /not json/)
})

test('a program that lost its permission to run gets it back', async () => {
  const copy = at('dsh-squeaky')
  copyFileSync(command, copy)
  const { chmodSync } = await import('node:fs')
  chmodSync(copy, 0o644)
  make({ command: copy })
  assert.equal((await core.request('echo', { path: '/c' })).path, '/c')
  assert.equal(statSync(copy).mode & 0o111, 0o111)
})

test('the engine ends with DSH, even one that does not want to', async () => {
  make()
  await core.request('echo')
  await core.stop()
  assert.match(journal(), /end\n$/)
  await assert.rejects(core.request('echo'), { code: 'core_unavailable' })
  process.env.LANG = 'stubborn'
  make()
  await core.request('echo')
  const start = Date.now()
  await core.stop()
  assert.ok(Date.now() - start < 4500)
})
