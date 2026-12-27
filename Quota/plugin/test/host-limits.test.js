import assert from 'node:assert/strict'
import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Recorder } from '../lib/recorder.js'
import { home, read, sent, start, until, write } from './setup.js'

const providers = () => ({
  paid: { displayName: 'Paid', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: [{ id: 'gpt' }] },
  other: { displayName: 'Other', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: [{ id: 'gpt' }] },
})
const dollar = { model: 'gpt', usage: { inputTokens: 250_000, outputTokens: 0 } } // $4 a million above 1000
const paid = value => value.apis.find(api => api.id === 'paid')

test('a provider is refused once its limit is reached, and only that one', async () => {
  const { value, stream } = start({ providers: providers() })
  assert.equal(paid(await value('api.limit', { id: 'paid', monthlyUsd: 2 })).monthlyLimitUsd, 2)
  // Each check sees the request before it, however fast it follows.
  for (const expected of [1, 1, 0, 0]) assert.equal((await stream('paid', dollar)).sent, expected)
  const { chunks, failure } = await stream('paid', dollar)
  assert.equal(chunks.length, 1)
  assert.deepEqual(failure, { message: 'Paid reached its monthly limit of $2. Raise it in Quota.', code: 'QUOTA_LIMIT_REACHED' })
  assert.equal((await stream('other', dollar)).sent, 1)
  const { blocked, spentThisMonth } = paid(await value('apis'))
  assert.deepEqual([blocked, spentThisMonth.usd], ['limit', 2])

  assert.equal((await value('apis')).apis.find(api => api.id === 'other').blocked, null)

  await value('api.limit', { id: 'paid', monthlyUsd: 5 })
  assert.equal((await stream('paid', dollar)).sent, 1)
  await value('api.limit', { id: 'paid', monthlyUsd: null })
  assert.equal(paid(await value('apis')).monthlyLimitUsd, null)
  assert.equal(read('known-limits.json'), '{}')
})

test('DSH\'s own DeepSeek API has a price, so its limit holds', async () => {
  const { value, stream } = start()
  await value('api.limit', { id: 'deepseek-official', monthlyUsd: 2 })
  for (const expected of [1, 1, 0]) assert.equal((await stream('deepseek-official', { ...dollar, model: 'flash' })).sent, expected)
})

test('limits set, changed or removed by another DSH hold for the next request', async () => {
  const one = start({ providers: providers() })
  const two = start({ providers: providers() })
  await until(() => { assert.equal(sent('spend').length, 2) })
  assert.equal((await one.stream('paid')).sent, 1)
  await two.value('api.limit', { id: 'paid', monthlyUsd: 0 })
  assert.equal((await one.stream('paid')).sent, 0)
  await two.value('api.limit', { id: 'paid', monthlyUsd: 5 })
  assert.equal((await one.stream('paid')).sent, 1)
  await two.value('api.limit', { id: 'paid', monthlyUsd: null })
  const before = sent('spend').length
  assert.equal((await one.stream('paid')).sent, 1)
  assert.equal(sent('spend').length, before, 'nothing to check any more')
})

test('while requests cannot be stored, only providers with a limit wait', async () => {
  const { value, stream } = start({ providers: providers() })
  await value('api.limit', { id: 'paid', monthlyUsd: 5 })
  write('refusing', 'internal')
  await stream('other', dollar)
  await until(() => { assert.equal(sent('record').length, 1) })
  assert.match((await stream('paid', dollar)).failure.message, /cannot check right now.*not counted yet/)
  assert.equal((await stream('other', dollar)).sent, 1)
  assert.deepEqual([paid(await value('apis')).blocked, (await value('apis')).apis.find(api => api.id === 'other').blocked], ['unchecked', null])
  rmSync(join(home, 'refusing'))
  assert.equal((await stream('paid', dollar)).sent, 1)
  assert.equal(paid(await value('apis')).blocked, null)
  assert.deepEqual(JSON.parse(read('state.json')).spent, { 'api:other': 2, 'api:paid': 1 }, 'and none was lost')
})

test('a provider whose spend is known to be too low waits for the user', async () => {
  const { value, stream } = start({ providers: providers() })
  for (const id of ['paid', 'other']) await value('api.limit', { id, monthlyUsd: 5 })
  write('refusing', 'invalid')
  await stream('paid', dollar)
  await until(() => { assert.equal(sent('record').length, 1) })
  rmSync(join(home, 'refusing'))
  assert.match((await stream('paid', dollar)).failure.message, /cannot check right now.*Set its limit again/)
  assert.equal(paid(await value('apis')).blocked, 'unchecked')
  assert.equal((await stream('other', dollar)).sent, 1)
  await value('api.limit', { id: 'paid', monthlyUsd: 5 })
  assert.equal((await stream('paid', dollar)).sent, 1)
})

test('a new month opens a provider again', async () => {
  write('state.json', { limits: { 'api:paid': 1 }, spent: { 'api:paid': 1 } })
  const { stream } = start({ providers: providers() })
  await until(() => { assert.equal(read('known-limits.json'), '{"api:paid":1}') })
  assert.equal((await stream('paid')).sent, 0)
  write('state.json', { limits: { 'api:paid': 1 }, spent: {} })
  assert.equal((await stream('paid')).sent, 1)
})

test('a limit is an amount or nothing', async () => {
  const { refused, value } = start({ providers: providers() })
  await value('api.limit', { id: 'paid', monthlyUsd: 2 })
  for (const monthlyUsd of [NaN, Infinity, -1, '5', undefined, {}]) await refused('invalid', /amount/, 'api.limit', { id: 'paid', monthlyUsd })
  await refused('invalid', /no such API/, 'api.limit', { id: 'nobody', monthlyUsd: 2 })
  assert.equal(sent('limit.set').length, 1)
  assert.equal(paid(await value('api.limit', { id: 'paid', monthlyUsd: 0 })).blocked, 'limit')
})

test('without the core, providers with a limit are refused and the others untouched', async () => {
  write('damaged', '')
  write('known-limits.json', { 'api:paid': 3 })
  const { value, stream, refused } = start({ providers: providers() })
  const { sent: count, failure } = await stream('paid')
  assert.equal(count, 0)
  assert.match(failure.message, /^Paid has a monthly limit that Quota cannot check right now, so this request was not sent\. /)
  assert.equal((await stream('other')).sent, 1)
  await refused('core_unavailable', /settings\.json is damaged/, 'usage', {})
  const { monthlyLimitUsd, blocked, spentThisMonth } = paid(await value('apis'))
  assert.deepEqual([monthlyLimitUsd, blocked, spentThisMonth], [3, 'unchecked', null])
})

test('without the core and the copy, requests pass and the page hears why', async () => {
  for (const copy of [undefined, 'not json']) {
    write('damaged', '')
    if (copy !== undefined) write('known-limits.json', copy)
    const { stream, refused } = start({ providers: providers() })
    assert.equal((await stream('paid')).sent, 1)
    await until(() => refused('core_unavailable', /settings\.json is damaged/, 'apis', {}))
  }
})

test('the copy is private, and written before the core has the limit', async () => {
  const { value, call, stream } = start({ providers: providers() })
  await value('apis')
  assert.equal(statSync(join(home, 'known-limits.json')).mode & 0o777, 0o600)
  const controller = new AbortController()
  controller.abort()
  assert.equal((await call('api.limit', { id: 'paid', monthlyUsd: 0 }, { signal: controller.signal })).ok, false)
  assert.equal(read('known-limits.json'), '{"api:paid":0}')
  assert.equal((await stream('paid')).sent, 1, 'the core decides, and never got it')
})

test('a reader that leaves during the check sends nothing', async () => {
  write('known-limits.json', { 'api:paid': 3 })
  write('state.json', { limits: { 'api:paid': 3 }, spent: {} })
  const { ctx } = start({ providers: providers() })
  let sent = 0
  const iterator = ctx.listeners['llm/stream'].listener({ provider: 'paid', model: 'gpt' }, async function* () { sent++; yield 1 })[Symbol.asyncIterator]()
  await iterator.return()
  assert.equal((await iterator.next()).done, true)
  assert.equal(sent, 0)
})

test('records wait for the core, and none is sent twice', async () => {
  const got = []
  const said = []
  let failure = Object.assign(new Error('away'), { sent: false })
  const core = { request: async (_, { model }) => {
    if (failure?.sent !== false) got.push(model)
    if (failure !== undefined) throw failure
  } }
  const recorder = new Recorder(core, text => said.push(text))
  const record = (model, source = 'a') => { recorder.record({ model, source }) }
  record(1)
  recorder.record(async () => ({ model: 2, source: 'b' }), 'b')
  assert.equal(await recorder.drain(), false)
  assert.deepEqual([got, said], [[], []])

  failure = Object.assign(new Error('disk full'), { code: 'internal' })
  assert.equal(await recorder.drain(), false)
  assert.equal(await recorder.drain(), false)
  assert.deepEqual([got.splice(0), [...recorder.lost]], [[1, 1], []], 'kept, in order')
  assert.equal(said.splice(0).filter(line => line.includes('disk full')).length, 1, 'said once')
  // The pause is not cut short by the next request.
  record(3)
  await new Promise(setImmediate)
  assert.deepEqual(got, [])

  failure = Object.assign(new Error('bad'), { code: 'invalid' })
  assert.equal(await recorder.drain(), true)
  assert.deepEqual([got.splice(0), [...recorder.lost.keys()]], [[1, 2, 3], ['a', 'b']])
  recorder.lost.clear()
  failure = Object.assign(new Error('no answer'), { code: 'core_unavailable' })
  record(4)
  assert.equal(await recorder.drain(), true)
  failure = undefined
  assert.equal(await recorder.drain(), true)
  assert.deepEqual([got, [...recorder.lost.keys()]], [[4], ['a']])
  assert.match(said.join(), /may be missing from the usage: no answer/)

  failure = Object.assign(new Error('away'), { sent: false })
  recorder.lost.clear()
  record(0, 'oldest')
  for (let index = 0; index < 5000; index++) record(index)
  assert.deepEqual([...recorder.lost.keys()], ['oldest'])
  await recorder.stop()
  assert.match(said.join(), /no longer counted/)
  assert.match(said.at(-1), /^5000 requests were not counted/)
})

test('the pause between tries grows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let tries = 0
  const recorder = new Recorder({ request: async () => { tries++; throw Object.assign(new Error('no'), { code: 'internal' }) } }, () => {})
  recorder.record({ source: 'a' })
  const turns = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate) }
  await turns()
  const waited = []
  for (let seconds = 0; seconds < 240; seconds++) {
    const before = tries
    t.mock.timers.tick(1000)
    await turns()
    if (tries > before) waited.push(seconds + 1)
  }
  assert.deepEqual(waited, [2, 6, 14, 30, 62, 122, 182])
})
