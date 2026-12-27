import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Core } from '../lib/core.js'

const command = fileURLToPath(new URL('./fake-core.js', import.meta.url))
let folder, core, said
const make = (more) => {
  said = []
  core = new Core({ command, folder, log: (text) => { said.push(text) }, ...more })
  core.start()
}
const journal = () => readFileSync(join(folder, 'journal'), 'utf8')

beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'dsh-quota-test-')) })
afterEach(async () => {
  await core.stop()
  rmSync(folder, { recursive: true })
})

test('answers find their request, whatever the order', async () => {
  make()
  const order = []
  const slow = core.request('slow', {}).then((value) => { order.push('slow'); return value })
  const fast = core.request('usage', { range: '7d' }).then((value) => { order.push('usage'); return value })
  assert.deepEqual(await Promise.all([slow, fast]), ['late', { range: '7d', note: 'a\u2028b' }])
  assert.deepEqual(order, ['usage', 'slow'])
  await assert.rejects(core.request('refuse', {}), { code: 'invalid', message: 'no good' })
})

test('the core gets the listed environment and nothing else', async () => {
  process.env.SOME_SECRET = 'hidden'
  process.env.OPENCODEX_HOME = '/somewhere'
  try {
    make()
    await core.request('usage', {})
  } finally {
    delete process.env.SOME_SECRET
    delete process.env.OPENCODEX_HOME
  }
  const env = JSON.parse(journal().split('\n')[0].slice('start '.length))
  assert.equal(env.QUOTA_DATA_DIR, folder)
  const allowed = ['HOME', 'PATH', 'TZ', 'LANG', 'QUOTA_DATA_DIR', '__CF_USER_TEXT_ENCODING']
  assert.deepEqual(Object.keys(env).filter(name => !allowed.includes(name)), [])
})

test('a crash fails what was waiting, and the core comes back', async () => {
  make()
  const waiting = core.request('slow', {})
  const crash = core.request('crash', {})
  await assert.rejects(waiting, error => error.code === 'core_unavailable' && error.sent === undefined)
  await assert.rejects(crash, { code: 'core_unavailable', message: /it broke/ })
  await assert.rejects(core.request('usage', {}), { code: 'core_unavailable', sent: false })
  await sleep(1300)
  assert.equal((await core.request('usage', { range: 'today' })).range, 'today')
  assert.match(said.join(), /it broke\. Next start in 1 s/)
})

test('a program that cannot start is a problem of the core alone', async () => {
  make({ command: '/nowhere/dsh-quota' })
  await assert.rejects(core.request('usage', {}), { code: 'core_unavailable', message: /ENOENT/ })
})

test('cancelled and unanswered requests end, and do not disturb others', async () => {
  make({ answerMs: 400 })
  const controller = new AbortController()
  const cancelled = core.request('slow', {}, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { message: 'The request was cancelled' })
  await assert.rejects(core.request('slow', {}, controller.signal), { message: 'The request was cancelled' })
  await assert.rejects(core.request('silence', {}), { code: 'core_unavailable', message: /in time/ })
  await assert.rejects(core.request('garbage', {}), { code: 'core_unavailable', message: /in time/ })
  assert.equal(await core.request('slow', {}), 'late')
  assert.equal(said.length, 1)
})

test('stop waits for the core to end, and ends one that will not', async () => {
  make()
  await core.request('usage', {})
  await core.stop()
  assert.match(journal(), /end\n$/)
  await assert.rejects(core.request('usage', {}), { code: 'core_unavailable' })
  await sleep(1200)
  assert.equal(journal().match(/^start/gm).length, 1)

  const { LANG } = process.env
  process.env.LANG = 'stubborn'
  make()
  if (LANG === undefined) delete process.env.LANG
  else process.env.LANG = LANG
  await core.request('usage', {})
  const before = Date.now()
  await core.stop()
  assert.ok(Date.now() - before >= 2900)
})
