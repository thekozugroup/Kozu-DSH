import assert from 'node:assert/strict'
import { test } from 'node:test'
import { read, start, write } from './setup.js'

const KEYS = ['sk-first-0123456789', 'sk-second-0123456789', 'sk-ant-0123456789abc', 'sk-or-0123456789abcd']
const config = () => ({ providers: {
  openai: { adapter: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', authMode: 'forward' },
  xai: { adapter: 'openai-chat', baseUrl: 'https://api.x.ai/v1', authMode: 'oauth', apiKey: 'oauth-0123456789abcdef', models: ['grok'] },
  'openai-key': {
    adapter: 'openai-responses', baseUrl: 'https://api.openai.com/v1', authMode: 'key', apiKey: KEYS[0], models: ['gpt', 'unused'],
    apiKeyPool: [{ id: 'k1', key: KEYS[0], label: 'main' }, { id: 'k2', key: KEYS[1] }, { id: 'k3', key: 'keychain:openai/k3' }, { id: 'k4', key: '$OPENAI' }],
  },
  claude: {
    adapter: 'anthropic', baseUrl: 'https://api.anthropic.com/v1/', authMode: 'key', apiKey: KEYS[2], models: ['claude', 'claude-next'],
    modelContextWindows: { 'claude-next': 200 }, defaultMaxOutputTokens: 64, modelReasoningEfforts: { 'claude-next': ['low', 'max', 'ultra'] },
  },
  openrouter: { adapter: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', authMode: 'key', apiKey: KEYS[3], headers: { 'X-Team': 'hidden-4' }, models: ['a/b'] },
  workstation: {
    adapter: 'openai-chat', baseUrl: 'http://workstation:8080/v1', authMode: 'local', modelReasoningEffortMap: { eyes: { high: 'on', low: '__omit__' } },
  },
  off: { adapter: 'openai-chat', baseUrl: 'http://off:1/v1', authMode: 'local', models: ['x'], disabled: true },
  password: { adapter: 'openai-chat', baseUrl: 'http://me:hidden-5@host:1/v1', authMode: 'local', models: ['x'] },
  strange: { adapter: 'cursor', baseUrl: 'https://cursor.test', authMode: 'key', apiKey: 'sk-0123456789abcdef', models: ['x'] },
} })
const opencodex = () => ({
  displayName: 'OpenCodex', api: 'openai-responses', baseURL: 'http://127.0.0.1:10100/v1', headers: { Authorization: 'Bearer hidden-1' },
  models: [
    { id: 'gpt-native', name: 'GPT' },
    { id: 'openai-key/gpt', name: 'gpt (openai-key)', input: ['text'], contextWindow: 500, maxTokens: 50, reasoningEfforts: { low: 'low', max: 'max' } },
    { id: 'workstation/eyes', name: 'eyes (workstation)', input: ['text', 'image'], contextWindow: 300, reasoningEfforts: { low: 'low', high: 'high', max: 'ultra' } },
  ],
})
const dsh = (more) => {
  write('config.json', config())
  return start({ providers: { opencodex: opencodex(), ...more } })
}

test('what opencodex reaches with a key or without one is offered, masked', async () => {
  const { value } = dsh()
  const { importable } = await value('apis')
  assert.deepEqual(importable, [
    { id: 'openai-key/k1', name: 'OpenAI main', masked: 'sk-f****6789', baseUrl: 'https://api.openai.com/v1', kind: 'openai-responses', from: 'opencodex' },
    { id: 'openai-key/k2', name: 'OpenAI 2', masked: 'sk-s****6789', baseUrl: 'https://api.openai.com/v1', kind: 'openai-responses', from: 'opencodex' },
    { id: 'claude/active', name: 'Claude', masked: 'sk-a****9abc', baseUrl: 'https://api.anthropic.com', kind: 'anthropic-messages', from: 'opencodex' },
    { id: 'openrouter/active', name: 'OpenRouter', masked: 'sk-o****abcd', baseUrl: 'https://openrouter.ai/api/v1', kind: 'openai-completions', from: 'opencodex' },
    { id: 'workstation', name: 'workstation', masked: null, baseUrl: 'http://workstation:8080/v1', kind: 'openai-completions', from: 'opencodex' },
  ].map(({ id, name, masked, baseUrl, kind, from }) => ({ id, name, baseUrl, kind, from, masked })))
})

test('each key becomes a provider of its own, with the models DSH has through opencodex', async () => {
  const { value, settings, credentials } = dsh()
  const before = structuredClone(settings.providers.opencodex)
  await value('api.import', { id: 'openai-key/k1' })
  assert.deepEqual(settings.providers['openai-main'], {
    displayName: 'OpenAI main', apiKeyEnv: 'OPENAI_MAIN_API_KEY', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', compat: { supportsStrictMode: true },
    // Sizes as today; the levels of OpenAI itself, which DSH knows.
    models: [{ name: 'gpt', contextWindow: 500, input: ['text'], id: 'gpt', maxTokens: 50, reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } }],
  })
  const { importable, apis } = await value('api.import', { id: 'openai-key/k2' })
  assert.deepEqual([credentials.stored.get('OPENAI_MAIN_API_KEY'), credentials.stored.get('OPENAI_2_API_KEY')], KEYS.slice(0, 2))
  assert.deepEqual(importable.map(({ id }) => id), ['claude/active', 'openrouter/active', 'workstation'], 'what DSH has is not offered again')
  assert.equal(apis.find(({ id }) => id === 'openai-main').hasKey, true)
  assert.deepEqual(settings.providers.opencodex, before)
})

test('models that are only in opencodex keep what it knows of them', async () => {
  const { value, settings, credentials } = dsh()
  await value('api.import', { id: 'claude/active' })
  const [known, next] = settings.providers.claude.models
  assert.deepEqual(known.compat, { forceAdaptiveThinking: true, supportsTemperature: false })
  assert.deepEqual(known.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', max: 'max' })
  assert.deepEqual(next, {
    id: 'claude-next', contextWindow: 200, maxTokens: 64, reasoningEfforts: { low: 'low', max: 'max' }, compat: { forceAdaptiveThinking: true, supportsTemperature: false },
  })

  const { importable } = await value('api.import', { id: 'workstation' })
  assert.deepEqual(settings.providers.workstation, {
    displayName: 'workstation', apiKeyEnv: 'WORKSTATION_API_KEY', api: 'openai-completions', baseURL: 'http://workstation:8080/v1',
    models: [{ id: 'eyes', name: 'eyes', input: ['text', 'image'], contextWindow: 300, reasoningEfforts: { high: 'on', max: 'max' } }],
  })
  assert.equal(credentials.stored.get('WORKSTATION_API_KEY'), 'unused', 'DSH needs one')
  assert.ok(!importable.some(({ id }) => id === 'workstation'))
})

test('an import never replaces another provider, or its key', async () => {
  const openai = { displayName: 'Mine', api: 'openai-completions', baseURL: 'https://elsewhere.test' }
  const { value, settings, credentials } = dsh({ 'openai-main': openai })
  credentials.stored.set('OPENAI_MAIN_API_API_KEY', 'of something else')
  await value('api.import', { id: 'openai-key/k1' })
  assert.deepEqual(settings.providers['openai-main'], openai)
  assert.equal(credentials.stored.get('OPENAI_MAIN_API_API_KEY'), 'of something else')
  assert.equal(settings.providers['openai-main-api-2'].displayName, 'OpenAI main')
  assert.equal(credentials.stored.get('OPENAI_MAIN_API_2_API_KEY'), KEYS[0])
})

test('custom headers are not dropped in silence', async () => {
  const { refused, settings } = dsh()
  await refused('invalid', /custom headers X-Team, which DeepSeek Harness cannot store safely/, 'api.import', { id: 'openrouter/active' })
  await refused('invalid', /no longer in opencodex/, 'api.import', { id: 'xai/active' })
  assert.deepEqual(settings.writes, [])
})

test('a change made meanwhile wins', async () => {
  const { refused, settings, credentials } = dsh()
  settings.race = () => { settings.providers.claude = { api: 'openai-responses' }; settings.revision++ }
  await refused('dsh_rejected', /Try again/, 'api.import', { id: 'claude/active' })
  assert.deepEqual(settings.providers.claude, { api: 'openai-responses' })
  assert.equal(credentials.stored.size, 0)
})

test('an API whose key cannot be stored is taken back', async () => {
  const { refused, settings, credentials } = dsh()
  const before = structuredClone(settings.providers)
  credentials.broken = true
  await refused('dsh_rejected', /could not store the key: disk full while writing …$/, 'api.import', { id: 'claude/active' })
  assert.deepEqual(settings.providers, before)
})

test('keys are in no answer, log or file of Quota', async () => {
  const { call, ctx, credentials } = dsh()
  const answers = [await call('apis', {})]
  for (const id of ['openai-key/k1', 'claude/active', 'openrouter/active', 'workstation', 'nothing']) answers.push(await call('api.import', { id }))
  credentials.broken = true
  answers.push(await call('api.import', { id: 'openai-key/k2' }))
  // A parser's complaint can quote the file.
  write('config.json', `{"providers": ${KEYS[0]}`)
  answers.push(await call('apis', {}))
  assert.deepEqual(answers.at(-1).value.importable, [])
  const seen = JSON.stringify([answers, ctx.warnings, ctx.failures.map(String), read('journal'), read('known-limits.json')])
  for (const secret of [...KEYS, 'hidden-1', 'hidden-4', 'hidden-5']) assert.ok(!seen.includes(secret), secret)
})
