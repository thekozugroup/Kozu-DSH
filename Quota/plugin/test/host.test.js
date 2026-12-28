import assert from 'node:assert/strict'
import { test } from 'node:test'
import { priceOf } from '../lib/prices.js'
import { read, sent, start, until } from './setup.js'

const SECRETS = ['Bearer hidden-1', 'hidden-2', 'hidden-3', 'EXAMPLE_API_KEY', 'stored']
const providers = () => ({
  gateway: {
    displayName: 'Gateway', api: 'openai-responses', baseURL: 'http://127.0.0.1:10100/v1',
    headers: { Authorization: 'Bearer hidden-1' }, models: [{ id: 'gpt-x', name: 'GPT X', compat: {} }],
  },
  example: { api: 'openai-completions', baseURL: 'https://me:hidden-2@api.example.com/v1?key=hidden-3', apiKeyEnv: 'EXAMPLE_API_KEY', models: [{ id: 'chat' }] },
  openai: { apiKeyEnv: 'OPENAI_API_KEY' },
})
const dsh = more => start({ providers: providers(), stored: { EXAMPLE_API_KEY: 'stored' }, ...more })

test('only the owner is answered', async () => {
  const { call } = dsh()
  for (const peer of [{ principal: { kind: 'guest' } }, {}, undefined]) {
    const { ok, error } = await call('usage', {}, { peer: peer ?? null })
    assert.equal(ok, false)
    assert.equal(typeof error.code, 'string')
  }
  assert.deepEqual(sent('usage'), [])
})

test('the page reaches the listed methods and no other', async () => {
  const { value, refused } = dsh()
  assert.equal((await value('usage', { range: '30d' })).range, '30d')
  for (const method of ['subscriptions', 'account.import', 'account.pause', 'account.credits', 'account.remove', 'pool.rule', 'chat.options', 'chat.fast', 'chat.account', 'login.start', 'login.status', 'login.cancel', 'reset.prepare', 'reset.use']) {
    assert.deepEqual(await value(method, { id: 'a' }), { method, params: { id: 'a' } })
  }
  for (const method of ['record', 'spend', 'limit.set', 'api.add', 'api.models', 'account.update', 'pool.update', 'account.move', 'api.import', 'crash', 'constructor', '__proto__', '']) await refused('invalid', /no method/, method, {})
  assert.deepEqual([...sent('record'), ...sent('limit.set')], [])
})

test('the list of APIs is what DSH has, without its secrets', async () => {
  const { call } = dsh()
  const answer = await call('apis', {})
  for (const secret of SECRETS) assert.ok(!JSON.stringify(answer).includes(secret), secret)
  const rest = { spentThisMonth: { usd: 0, partial: false }, monthlyLimitUsd: null, blocked: null, plan: false, keyLimits: null }
  const byId = (one, other) => one.id.localeCompare(other.id)
  assert.equal(answer.value.monthStartsAt, 5)
  assert.deepEqual(answer.value.apis.sort(byId), [
    { id: 'gateway', name: 'Gateway', kind: 'openai-responses', baseUrl: 'http://127.0.0.1:10100/v1', models: [{ id: 'gpt-x', name: 'GPT X' }], hasKey: true, priced: false, ...rest },
    { id: 'example', name: 'example', kind: 'openai-completions', baseUrl: 'https://api.example.com/v1', models: [{ id: 'chat', name: 'chat' }], hasKey: true, priced: false, ...rest },
    { id: 'openai', name: 'OpenAI', kind: null, baseUrl: 'https://api.openai.com/v1', models: [{ id: 'gpt', name: 'GPT' }], hasKey: false, priced: true, ...rest },
  ].sort(byId), 'and not Quota\'s own, or DeepSeek\'s before anyone uses them')
})

test('a provider added in DSH itself is listed, counted and limited at once', async () => {
  const { settings, value, stream } = dsh()
  await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'later'], value: { displayName: 'Later', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: [{ id: 'gpt' }] } }])
  assert.equal((await value('apis')).apis.find(api => api.id === 'later').name, 'Later')
  assert.equal((await stream('later', { model: 'gpt' })).sent, 1)
  await until(() => { assert.equal(sent('record').length, 1) })
  const [{ source, name, price }] = sent('record')
  assert.deepEqual([source, name, price.input], ['api:later', 'Later', 2])
  await value('api.limit', { id: 'later', monthlyUsd: 0 })
  assert.equal((await stream('later', { model: 'gpt' })).sent, 0)
})

test('only an API whose prices are known can get a limit, and any can lose one', async () => {
  const { value, refused } = dsh({ providers: { ...providers(), free: { baseURL: 'https://free.test/v1' } } })
  for (const id of ['gateway', 'example', 'deepseek-account', 'free']) {
    await refused('invalid', /prices/, 'api.limit', { id, monthlyUsd: 5 })
    await value('api.limit', { id, monthlyUsd: null })
  }
  assert.equal((await value('api.limit', { id: 'openai', monthlyUsd: 5 })).apis.find(api => api.id === 'openai').monthlyLimitUsd, 5)
})

test('other plugins get the decision models of the APIs that have a key, counted and limited like the rest', async () => {
  const { ctx, credentials, value } = dsh()
  const service = ctx.get('quotaDecisions')
  assert.deepEqual(await service.list(), [], 'without a key')
  await credentials.set('OPENAI_API_KEY', 'stored')
  assert.deepEqual(await service.list(), [{ provider: 'openai', providerName: 'OpenAI', model: 'decider', name: 'DECIDER', images: true }])

  const ask = { provider: 'openai', model: 'decider', state: { button: 'Save' }, questions: { done: { type: 'bool', instructions: 'Is it saved?' } } }
  quotaTest.classify = (model, context, options) => ({ stopReason: 'stop', answers: { done: { type: 'bool', probability: 0.9 } }, usage: { input: 90, cacheRead: 10, cacheWrite: 0, output: 0, totalTokens: 100 }, asked: quotaTest.asked = [model.id, context, options.apiKey] })
  assert.deepEqual(await service.decide(ask), { done: { type: 'bool', probability: 0.9 } })
  assert.deepEqual(quotaTest.asked, ['decider', { state: ask.state, images: undefined, questions: ask.questions }, 'stored'])
  await until(() => { assert.equal(sent('record').length, 1) })
  assert.deepEqual(sent('record')[0], {
    source: 'api:openai', name: 'OpenAI', kind: 'api', model: 'decider', account: null,
    tokens: { input: 100, output: 0, cached: 10, cacheWrite: 0, total: 100 }, price: { input: 0.1, output: 0, cachedInput: 0.1, cacheWrite: null },
  })

  quotaTest.classify = () => ({ stopReason: 'error', errorMessage: 'bad key stored' })
  await assert.rejects(service.decide(ask), error => error.code === 'upstream_failed' && !error.message.includes('stored'))
  await assert.rejects(service.decide({ ...ask, model: 'gpt' }), { code: 'invalid' })
  assert.equal(sent('record').length, 1, 'a failed one cost nothing')
  quotaTest.classify = () => ({ stopReason: 'aborted' })
  await assert.rejects(service.decide(ask), { code: 'upstream_failed' })
  await until(() => { assert.equal(sent('record')[1]?.tokens, null, 'what a stopped one cost is unknown') })
  await value('api.limit', { id: 'openai', monthlyUsd: 0 })
  quotaTest.classify = () => assert.fail('nothing may be sent')
  await assert.rejects(service.decide(ask), { code: 'QUOTA_LIMIT_REACHED' })
})

test('a Google key offers the decision models of Google', async (t) => {
  const { ctx } = dsh({ providers: { google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'EXAMPLE_API_KEY' } } })
  const service = ctx.get('quotaDecisions')
  assert.deepEqual((await service.list()).map(({ provider, model, images }) => [provider, model, images]), [['google', 'gemini-decision-2', true], ['google', 'gemini-decision-1', true]])

  let answer
  const fetched = t.mock.method(globalThis, 'fetch', async () => answer)
  const ask = {
    provider: 'google', model: 'gemini-decision-2', state: { button: 'Save' }, images: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
    questions: {
      done: { type: 'bool', instructions: 'Saved?', criteria: { true: 'It is', false: 'It is not' } },
      next: { type: 'choice', instructions: 'Which?', criteria: { save: 'Save', cancel: 'Cancel' } },
      risk: { type: 'score', instructions: 'Risk?', criteria: ['none', 'high'] },
    },
  }
  const answers = {
    done: { type: 'noul', noul: 0.9, confidence: 0.9 },
    next: { type: 'choice', choice: 'save', probabilities: { save: 0.8, cancel: 0.2 }, confidence: 0.8 },
    risk: { type: 'score', score: 0.1, legend: { 0: 'none', 1: 'high' }, probabilities: { 0: 0.9, 1: 0.1 }, confidence: 0.9 },
  }
  const usage = { total_input_tokens: 100, total_output_tokens: 0, total_tokens: 100 }
  answer = Response.json({ answers, usage })
  assert.deepEqual(await service.decide(ask), {
    done: { type: 'bool', probability: 0.9 },
    next: { type: 'choice', choice: 'save', probabilities: { save: 0.8, cancel: 0.2 }, confidence: 0.8 },
    risk: { type: 'score', score: 0.1, confidence: 0.9 },
  })
  const [address, { headers, body, redirect }] = fetched.mock.calls[0].arguments
  assert.deepEqual([address, headers['x-goog-api-key'], redirect], ['https://generativelanguage.googleapis.com/v1beta/decisions', 'stored', 'error'])
  assert.deepEqual(JSON.parse(body), {
    model: 'gemini-decision-2',
    input: [{ type: 'text', text: '{"button":"Save"}' }, { type: 'image', data: 'AAAA', mime_type: 'image/png' }],
    questions: { ...ask.questions, done: { type: 'noul', instructions: 'Saved?', criteria: { true_description: 'It is', false_description: 'It is not' } } },
  })

  answer = Response.json({ answers: { ...answers, done: {} }, usage })
  await assert.rejects(service.decide(ask), { code: 'upstream_failed' })
  await until(() => { assert.equal(sent('record').length, 2, 'one with broken answers was billed too') })
  assert.deepEqual([sent('record')[0].tokens.input, sent('record')[0].price.input], [100, 0.1])

  answer = Response.json({ error: { message: 'API key stored not valid' } }, { status: 400 })
  await assert.rejects(service.decide(ask), error => error.code === 'upstream_failed' && /400/.test(error.message) && !error.message.includes('stored'))
  assert.equal(sent('record').length, 2)
})

test('every request is recorded once, by whoever makes it', async () => {
  // The engine's models record for themselves, through the function they were given.
  let record
  globalThis.quotaTest.applySubscriptions = async (_, given) => { record = given.record; return { engine: {}, call: async () => null } }
  const { stream, ctx } = dsh()
  assert.deepEqual(ctx.listeners['llm/stream'].options, { global: true })
  await ctx.started
  const own = { source: 'codex', name: 'Codex', kind: 'subscription', model: 'm', account: 'a', tokens: null, price: null }
  record(own)
  for (const provider of ['quota-codex', 'quota-grok']) assert.equal((await stream(provider)).sent, 1)
  await stream('openai', { model: 'gpt', usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 20 } })
  await stream('gateway', { model: 'gpt' })
  await stream('deepseek-account', { usage: null })
  await until(() => { assert.equal(sent('record').length, 4) })
  assert.deepEqual(sent('record'), [
    own,
    {
      source: 'api:openai', name: 'OpenAI', kind: 'api', model: 'gpt', account: null, tokens: { input: 200, output: 5, cached: 80, cacheWrite: 20, total: 205 },
      price: { input: 2, output: 8, cachedInput: 0.5, cacheWrite: null },
    },
    { source: 'api:gateway', name: 'Gateway', kind: 'other', model: 'gpt', account: null, tokens: { input: 1, output: 2, cached: 0, cacheWrite: 0, total: 3 }, price: null },
    { source: 'api:deepseek-account', name: 'DeepSeek Account', kind: 'other', model: 'm', account: null, tokens: null, price: null },
  ])
})

test('what a plan covers is never spend, and has its value', async () => {
  const at = baseURL => ({ api: 'openai-responses', baseURL, models: [{ id: 'gpt' }] })
  const { stream } = start({ providers: {
    'openai-codex': at('https://chatgpt.com/backend-api'), 'github-copilot': {}, 'kimi-coding': {}, 'opencode-go': {},
    'mine-a': at('https://api.z.ai/api/coding/paas/v4'), 'mine-b': at('https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'),
    'mine-c': at('https://api.z.ai/api/paas/v4'), 'mine-d': at('https://api.example.com/v1/coding-help'),
  } })
  const kinds = { 'openai-codex': 'subscription', 'github-copilot': 'subscription', 'kimi-coding': 'subscription', 'opencode-go': 'subscription', 'mine-a': 'subscription', 'mine-b': 'subscription', 'mine-c': 'api', 'mine-d': 'api' }
  for (const id of Object.keys(kinds)) await stream(id, { model: 'gpt' })
  await until(() => { assert.equal(sent('record').length, 8) })
  assert.deepEqual(Object.fromEntries(sent('record').map(({ source, kind }) => [source.slice(4), kind])), kinds)
  assert.equal(sent('record')[0].price.output, 8)
})

test('an answer that is cut off is recorded as such', async () => {
  const { ctx } = dsh()
  const answer = async function* () { yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } }; yield { type: 'finish', reason: { kind: 'aborted' } } }
  for await (const _ of ctx.listeners['llm/stream'].listener({ provider: 'openai', model: 'gpt' }, answer));
  await until(() => { assert.equal(sent('record').length, 1) })
  assert.deepEqual([sent('record')[0].tokens.total, sent('record')[0].cutOff], [6, true])
})

test('Claude\'s long cache costs more to write', async () => {
  const claude = { displayName: 'Claude', api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', models: [{ id: 'claude' }] }
  const { stream } = start({ providers: { short: claude, long: { ...claude, cacheRetention: 'long' }, gpt: { api: 'openai-responses', baseURL: 'https://api.openai.com/v1', cacheRetention: 'long' } } })
  await stream('short', { model: 'claude' })
  await stream('long', { model: 'claude' })
  await stream('gpt', { model: 'gpt' })
  await until(() => { assert.equal(sent('record').length, 3) })
  assert.deepEqual(sent('record').map(({ price }) => price.cacheWrite), [3.75, 6, null])
})

test('a price is only what DSH knows', async () => {
  const openai = { baseUrl: 'https://api.openai.com/v1', model: 'gpt' }
  assert.equal((await priceOf({ ...openai, inputTokens: 1000 })).input, 2)
  assert.deepEqual(await priceOf({ ...openai, inputTokens: 1001 }), { input: 4, output: 16, cachedInput: 1, cacheWrite: null })
  assert.equal((await priceOf({ provider: 'openai', baseUrl: null, model: 'gpt' })).input, 2)
  for (const unknown of [
    { ...openai, model: 'gpt-2' }, { ...openai, baseUrl: 'https://proxy.test/v1' }, { provider: 'other', model: 'gpt' },
    { baseUrl: 'https://free.test/v1', model: 'free' }, { baseUrl: 'https://two.test/a', model: 'both' },
  ]) assert.equal(await priceOf(unknown), null, JSON.stringify(unknown))
})

test('the rest works when subscriptions or media cannot start', async () => {
  globalThis.quotaTest.applySubscriptions = async () => { throw new Error('no engine') }
  const broken = dsh()
  await broken.ctx.started
  assert.equal(broken.ctx.failures[0].message, 'no engine')
  await broken.refused('internal', /could not start: no engine/, 'subscriptions', {})
  assert.equal((await broken.value('apis')).apis.length, 3)

  globalThis.quotaTest.reset()
  let given
  globalThis.quotaTest.applyMedia = (_, options) => { given = options; throw new Error('no media') }
  const { ctx, value } = dsh()
  await ctx.started
  await until(() => { assert.equal(ctx.failures[0].message, 'no media') })
  assert.deepEqual([given.engine, typeof given.record, typeof given.dataDir], [{ name: 'engine' }, 'function', 'string'])
  assert.equal((await value('subscriptions')).method, 'subscriptions')
})

test('other plugins can lend a subscription to another computer', async () => {
  const engine = { onChange: listener => { listener() } }
  const lend = async provider => provider === 'codex' ? { until: 5, provider } : undefined
  globalThis.quotaTest.applySubscriptions = () => ({ engine, lend })
  const { ctx } = dsh()
  await ctx.started
  const loans = ctx.get('quotaLoans')
  const { module, ...loan } = await loans.lend('quota-codex')
  assert.deepEqual(loan, { until: 5, data: { until: 5, provider: 'codex' } })
  assert.match(module, /export\s*\{[^}]*\bborrow\b/)
  assert.deepEqual([loans.providers, await loans.lend('quota-grok')], [['quota-codex', 'quota-grok'], undefined])
  let news = 0
  loans.onChange(() => { news++ })
  assert.equal(news, 1)
})

test('without a page or credentials the core and the meter still run', async () => {
  const headless = dsh({ connection: null })
  assert.deepEqual(headless.ctx.channels, {})
  await headless.stream('openai')
  await until(() => { assert.equal(sent('record').length, 1) })

  const bare = start({ providers: providers(), credentials: undefined })
  assert.equal(bare.ctx.plugins.length, 1)
  await bare.stream('openai')
  await until(() => { assert.equal(sent('record').length, 2) })
})

test('disposing writes what is waiting and ends the core', async () => {
  const { stream, ctx, refused } = dsh()
  await stream('openai')
  await ctx.dispose()
  assert.equal(sent('record').length, 1)
  assert.match(read('journal'), /end\n$/)
  await refused('core_unavailable', /./, 'usage', {})
})
