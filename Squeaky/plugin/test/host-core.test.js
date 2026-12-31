import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Core } from '../lib/core.js'
import { at, settle } from './setup.js'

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

test('one that ended without a word is told apart from one that the system ended', async () => {
  make()
  await assert.rejects(core.request('quit'), { code: 'core_unavailable' })
  assert.equal(core.problem, 'it ended with code 4')
  await core.stop()
  make()
  process.kill(await core.request('pid'), 'SIGKILL')
  await assert.rejects(core.request('slow'), { code: 'core_unavailable' })
  assert.equal(core.problem, 'it ended with SIGKILL')
})

test('one that ran for a while starts again soon, and its end is told again', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  make()
  const ends = []
  for (const [ran, wait] of [[0, 1000], [30_000, 2000], [30_001, 1000], [0, 2000]]) {
    t.mock.timers.tick(ran)
    await assert.rejects(core.request('crash'), { code: 'core_unavailable' })
    t.mock.timers.tick(wait - 1)
    const early = core.problem
    t.mock.timers.tick(1)
    ends.push([early, core.problem, said.length])
  }
  assert.deepEqual(ends, [['it broke', null, 1], ['it broke', null, 1], ['it broke', null, 2], ['it broke', null, 2]])
})

test('a program that cannot start is a problem of Squeaky alone', async () => {
  make({ command: '/nowhere/dsh-squeaky' })
  await assert.rejects(core.request('echo'), { code: 'core_unavailable', message: /ENOENT/ })
  await core.stop()
  process.env.LANG = 'broken'
  make()
  await assert.rejects(core.request('echo'), { code: 'core_unavailable', message: /no folder/ })
})

test('one that cannot start is reported once, and somebody who needs it does not wait for the next attempt', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  make({ command: '/nowhere/dsh-squeaky' })
  const failed = async () => { while (core.problem === null) await settle() }
  await failed()
  for (const wait of [1000, 2000, 4000, 8000]) {
    t.mock.timers.tick(wait - 1)
    assert.match(core.problem, /ENOENT/)
    t.mock.timers.tick(1)
    assert.equal(core.problem, null, `it is tried again after ${wait} ms`)
    await failed()
  }
  assert.equal(said.length, 1)

  core.options.command = command
  core.wake()
  assert.match(core.problem, /ENOENT/, 'it was tried a moment ago')
  t.mock.timers.tick(5000)
  core.wake()
  assert.equal(core.problem, null)
  assert.equal((await core.request('echo', { path: '/d' })).path, '/d')
  core.wake()
  assert.equal(journal().match(/start/g).length, 1, 'it runs already')
})

test('a line that is no answer disturbs nobody, and is not repeated in the log', async () => {
  make()
  assert.equal(await core.request('garbage'), 'after')
  assert.equal(said.length, 1)
  assert.doesNotMatch(said[0], /not json/)
  await assert.rejects(core.request('odd'), { code: 'internal' }, 'nobody waits for ever for one that is meant for them')
})

test('nobody waits for ever, except for something that cannot be stopped halfway', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  make()
  const ends = []
  // The stand-in answers neither.
  const wait = method => core.request(method).then(() => {}, ({ code }) => { ends.push([method, code]) })
  void wait('check')
  void wait('remove')
  t.mock.timers.tick(600_000)
  await settle()
  assert.deepEqual(ends, [['check', 'core_unavailable']])
})

test('what ends everything in a terminal leaves the engine to DSH', async () => {
  make()
  const pid = await core.request('pid')
  const group = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })
  assert.equal(Number(group), pid, 'Ctrl-C reaches only the group of DSH')
})

test('a program that lost its permission to run gets it back', async () => {
  const copy = at('dsh-squeaky')
  copyFileSync(command, copy)
  chmodSync(copy, 0o644)
  make({ command: copy })
  assert.equal((await core.request('echo', { path: '/c' })).path, '/c')
  assert.equal(statSync(copy).mode & 0o111, 0o111)
})

test('the engine ends with DSH, even one that does not want to', async () => {
  make()
  await core.request('echo')
  assert.equal(core.stopped, false)
  await core.stop()
  assert.equal(core.stopped, true)
  assert.match(journal(), /end\n$/)
  await assert.rejects(core.request('echo'), { code: 'core_unavailable' })
  process.env.LANG = 'stubborn'
  make()
  await core.request('echo')
  const start = Date.now()
  await core.stop()
  assert.ok(Date.now() - start < 4500)
})
