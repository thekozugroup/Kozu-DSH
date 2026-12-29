import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { isNearby, Models, onThisComputer } from '../lib/models.js'

const KEY = 'secret-key', TOKEN = 'secret-token'
const PI = '@deepseek-ai/dsh-llm-pi-ai'

/** A DSH with a few providers: one behind this computer's own proxy, one on the internet, one signed in, one not set up. */
function dsh() {
  const settings = { 'llm-pi-ai': { providers: {
    proxy: { baseURL: 'http://127.0.0.1:10100/v1', headers: { Authorization: `Bearer ${TOKEN}` }, api: 'openai-responses', models: [{ id: 'm1' }] },
    cloud: { baseURL: 'https://ai.example/v1', apiKeyEnv: 'CLOUD_KEY', api: 'openai-completions', models: [{ id: 'm2' }] },
  } } }
  const entry = (provider, more = {}) => ({ provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], ...more })
  return Object.assign(new EventEmitter(), {
    chosen: { provider: 'proxy', model: 'm1' },
    llm: {
      listProviders: () => ['proxy', 'cloud', 'signed-in', 'empty', 'of a plugin'].map(id => ({ id, name: id })),
      listConfigurableProviders: () => [
        entry('proxy'), entry('cloud'), entry('signed-in', { nativeAuth: { env: [] }, defaultBaseURL: 'https://x.example' }),
        entry('empty', { nativeAuth: { env: ['EMPTY_API_KEY'] }, defaultBaseURL: 'https://y.example' }),
      ],
      listModels: async provider => provider === 'proxy' ? [{ id: 'm1' }] : [],
      providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER'], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }),
    },
    settings: { describe: () => Object.entries(settings).map(([ns, value]) => ({ ns, value })) },
    configEditor: { entries: () => [{ options: { id: 'llm-pi-ai', name: PI } }, { options: { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key' } }] },
    credentials: {
      resolve: async name => name === 'CLOUD_KEY' ? { value: KEY } : undefined,
      readRecord: async name => name === 'llm-pi-ai/signed-in' ? { kind: 'oauth' } : undefined,
    },
    agentDefaultModel: { currentSelection() { return this.owner.chosen } },
    content: settings,
    // Services of other plugins, which may come and go.
    get(name) { return this[name] },
    inject([name], start) { if (this[name] !== undefined) start({ [name]: this[name], effect: (run) => { run() } }) },
  })
}

function sharing(trusted = [], log = assert.fail, services = {}, passes = {}) {
  const ctx = Object.assign(dsh(), services)
  ctx.agentDefaultModel.owner = ctx
  const [told, choices] = [new Map(), new Map()]
  const device = id => ({ id, linked: true, info: { name: id }, ask: async ({ models }) => { told.set(id, models.providers); choices.set(id, models.choices) }, call: async (_endpoint, { args }) => { told.set(id, args.request); return { ok: true } } })
  const devices = [device('studio'), device('mini')]
  const [keys, notices, ends] = [[], [], new Map()]
  const hosted = { upstream: async provider => ({ baseUrl: `http://here/${provider}`, key: 'own', headers: [] }), stop() {} }
  const models = new Models({
    ctx, hosted, devices: () => devices, trusted: id => trusted.includes(id), log, changed: () => {},
    passes: id => passes[id] ?? {}, holding: (id, state, lasting) => { keys.push([id, state]); ends.set(id, lasting) }, notice: (text) => { notices.push(text) },
  })
  const sent = async () => { models.start(); await new Promise(resolve => setTimeout(resolve, 350)) }
  return { ctx, models, told, choices, sent, devices, keys, notices, ends }
}

test('a device learns the providers, and a key only if the user trusts it', async () => {
  const { models, told, sent, keys } = sharing(['mini'])
  await sent()
  const [studio, mini] = [told.get('studio'), told.get('mini')]
  assert.ok(![KEY, TOKEN, 'https:', '/v1', 'CLOUD_KEY'].some(secret => JSON.stringify(studio).includes(secret)), 'nothing private')
  // DSH shapes its requests by the host of a provider, so a device has to know that much.
  assert.deepEqual(studio.map(({ host }) => host), ['127.0.0.1:10100', 'ai.example'])
  assert.deepEqual(studio.map(({ id, route, profile }) => [id, route, profile.models]), [['proxy', 'parent', [{ id: 'm1' }]], ['cloud', 'parent', [{ id: 'm2' }]]])
  // With the key it goes to the internet itself. What runs on this computer it can only reach through here.
  assert.deepEqual(mini.map(({ id, route }) => [id, route]), [['proxy', 'parent'], ['cloud', 'direct']])
  assert.deepEqual(mini[1].upstream, { baseUrl: 'https://ai.example/v1', key: KEY, headers: [] })
  assert.deepEqual(keys, [['mini', 'sent'], ['studio', undefined], ['mini', 'stored']])
  const provider = { shared: true, hosted: false, local: false, lends: false }
  // The models of the last two could not be listed.
  const [cloud, inner] = [provider, { ...provider, shared: false, hosted: true }]
  assert.deepEqual(models.providers, Object.entries({ proxy: { ...provider, local: true }, cloud, 'signed-in': inner, 'of a plugin': inner })
    .map(([id, rest]) => ({ id, name: id, ...rest })), 'a provider the user never set up is not mentioned')
})

test('a device gets the models DeepSeek listed for this computer', async () => {
  const { ctx, models, told, sent } = sharing()
  const entries = ctx.llm.listConfigurableProviders()
  ctx.llm.listConfigurableProviders = () => [...entries, { provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: [] }]
  ctx.llm.listProviders = () => [{ id: 'deepseek-official', name: 'DeepSeek API' }]
  ctx.llm.listModels = async () => [{ id: 'new' }]
  ctx.llm.resolveModelInfo = async (_provider, id) => ({ id, name: 'New', inputModalities: ['text'], context: { contextWindow: 9 }, defaultMaxTokens: 5, toolUpdate: 'in-history' })
  // What DSH does not say about a model is in the settings.
  ctx.content['llm-deepseek'] = { apiKeyEnv: 'CLOUD_KEY', models: [{ id: 'new', name: 'Old name', imageMaxBytes: 7 }, { id: 'old' }] }
  await sent()
  assert.deepEqual(JSON.parse(JSON.stringify(told.get('studio'))), [{ id: 'deepseek-official', adapter: 'deepseek', route: 'parent', host: 'api.deepseek.com', profile: {
    models: [{ id: 'new', name: 'New', imageMaxBytes: 7, inputModalities: ['text'], contextWindow: 9, maxTokens: 5, toolUpdate: 'in-history' }],
  } }])
  // DSH takes an address of DeepSeek with the version and without it.
  for (const rest of ['', '/', '/v1', '/v1/']) {
    ctx.content['llm-deepseek'].baseURL = `https://proxy.example/anthropic${rest}`
    assert.equal((await models.upstream('deepseek-official')).baseUrl, 'https://proxy.example/anthropic', rest)
  }
})

test('credentials are looked up for each request, and only for shared providers', async () => {
  const { ctx, models } = sharing()
  await assert.rejects(models.upstream('empty'), { code: 'dshRemote/provider' })
  assert.deepEqual(await models.upstream('proxy'), { baseUrl: 'http://127.0.0.1:10100/v1', headers: [['Authorization', `Bearer ${TOKEN}`]] })
  ctx.credentials.resolve = async () => ({ value: 'rotated' })
  assert.equal((await models.upstream('cloud')).key, 'rotated')
  // Hugging Face calls its key a token. An AWS profile is no key.
  const native = env => { ctx.llm.listConfigurableProviders = () => [{ provider: 'empty', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'empty'], nativeAuth: { env }, defaultBaseURL: 'https://y.example' }] }
  native(['HF_TOKEN'])
  assert.equal((await models.upstream('empty')).key, 'rotated')
  native(['AWS_PROFILE'])
  await assert.rejects(models.upstream('empty'), { code: 'dshRemote/provider' })
  assert.deepEqual(await models.upstream('signed-in'), { baseUrl: 'http://here/signed-in', key: 'own', headers: [] }, 'this computer makes the call itself')
})

test('a device gets a provider that works only here, without its settings', async () => {
  const { ctx, models, told, sent } = sharing(['mini'])
  ctx.llm.listProviders = () => ['signed-in', 'of a plugin', 'elsewhere'].map(id => ({ id, name: id }))
  const entries = ctx.llm.listConfigurableProviders()
  // DSH knows where it is, and does not tell.
  ctx.llm.listConfigurableProviders = () => [...entries, { provider: 'elsewhere', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'elsewhere'], baseURLEnv: ['PLACE'] }]
  ctx.content['llm-pi-ai'].providers.elsewhere = { apiKeyEnv: 'CLOUD_KEY' }
  ctx.llm.listModels = async provider => [{ provider, id: 'inner' }]
  ctx.llm.resolveModelInfo = async (provider, id) => ({ provider, id, name: 'Inner', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } })
  await sent()
  const retryPolicy = { mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER'], backoff: { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
  const inner = { id: 'inner', name: 'Inner', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
  for (const device of ['studio', 'mini']) {
    assert.deepEqual(told.get(device), ['signed-in', 'of a plugin', 'elsewhere'].map(id => (
      { id, adapter: 'hosted', route: 'parent', profile: { name: id, models: [inner], retryPolicy } })))
  }
  assert.deepEqual(models.providers.map(({ shared, hosted }) => [shared, hosted]), [[true, true], [true, true], [true, true]])
})

test('a device gets what a provider lends if the user agreed to it, and a new loan when there is one', async () => {
  const logs = []
  const lent = []
  let news
  const quotaLoans = {
    providers: ['of a plugin', 'signed-in', 'not here'],
    lend: async (id) => {
      lent.push(id)
      if (id === 'signed-in') throw new Error('no sign-in')
      return id === 'of a plugin' ? { until: lent.length, module: 'code', data: { token: 'lent' } } : undefined
    },
    onChange: (listener) => { news = listener },
  }
  const passes = {}
  const { ctx, models, told, sent, ends } = sharing(['mini', 'studio'], text => logs.push(text), { quotaLoans }, passes)
  Object.assign(ctx.llm, { listModels: async () => [{ id: 'inner' }], resolveModelInfo: async (provider, id) => ({ provider, id }) })
  await sent()
  assert.deepEqual([lent, models.providers.find(({ id }) => id === 'of a plugin').lends], [[], true], 'keys are not passes')
  passes.mini = { 'of a plugin': 0, 'signed-in': 0 }
  await sent()
  const loans = id => told.get(id).filter(provider => provider.loan !== undefined).map(({ id, route, loan }) => [id, route, loan.until])
  assert.deepEqual([loans('mini'), loans('studio')], [[['of a plugin', 'parent', 1]], []])
  assert.deepEqual([ends.get('mini'), lent], [{ 'of a plugin': 1 }, ['of a plugin', 'signed-in']])
  assert.match(logs.join(), /signed-in without this computer: no sign-in/)
  news()
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(loans('mini'), [['of a plugin', 'parent', 3]])
  models.stop()
})

const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)) }

test('a device gets a loan later if there was none at first', async (t) => {
  const quotaLoans = { providers: ['of a plugin'], lend: async () => quotaLoans.loan, loan: undefined, onChange: () => {} }
  const { ctx, told, models, ends } = sharing(['mini'], assert.fail, { quotaLoans }, { mini: { 'of a plugin': 0 } })
  Object.assign(ctx.llm, { listModels: async () => [{ id: 'inner' }], resolveModelInfo: async (provider, id) => ({ provider, id }) })
  const lent = () => told.get('mini').find(({ id }) => id === 'of a plugin').loan
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The first lists of models are news, so this device is told twice.
  const pass = async (ms) => { for (const step of [ms, 300, 300]) { t.mock.timers.tick(step); await settle() } }
  models.start()
  await pass(300)
  assert.equal(lent(), undefined)
  quotaLoans.loan = { until: 1, module: 'code', data: {} }
  await pass(300)
  assert.equal(lent(), undefined, 'nothing asks for it yet')
  await pass(600_000)
  assert.deepEqual(lent(), quotaLoans.loan)
  ends.clear()
  models.refresh()
  await pass(300)
  assert.deepEqual(ends.get('mini'), { 'of a plugin': 1 }, 'what it has is noted again after a switch off and on')
  models.stop()
})

test('a provider that does not list its models does not keep the others from the devices', async (t) => {
  const { ctx, told, models } = sharing()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  /** @type {(models: any[]) => void} */
  let answer = () => {}
  ctx.llm.listModels = provider => provider === 'signed-in' ? new Promise((resolve) => { answer = resolve }) : Promise.resolve([])
  ctx.llm.resolveModelInfo = async (provider, id) => ({ provider, id, name: id })
  models.start()
  t.mock.timers.tick(300)
  await settle()
  assert.equal(told.size, 0)
  t.mock.timers.tick(10_000)
  await settle()
  assert.deepEqual(told.get('studio').map(({ id }) => id), ['proxy', 'cloud'])
  answer([{ id: 'late' }])
  await settle()
  ctx.llm.listModels = async provider => provider === 'signed-in' ? [{ id: 'late' }] : []
  t.mock.timers.tick(300)
  await settle()
  assert.deepEqual(told.get('studio').map(({ id }) => id), ['proxy', 'cloud', 'signed-in'])
})

test('what has no model of its own on a device follows the choice made here', async () => {
  const { ctx, choices, sent } = sharing()
  const [here, there] = [{ provider: 'proxy', model: 'm1' }, { provider: 'of a plugin', model: 'x' }]
  ctx.chosen = { ...here, reasoningEffort: 'high' }
  Object.assign(ctx.content, {
    'agent-team': { defaultEnabled: true, maxTasks: 5 },
    'auxiliary-model': { model: here, reasoningEffort: 'low', candidates: [there] },
    'auxiliary-model-session-title': { model: 'auxiliary' },
    'subagent-model-selection-settings': { enabled: true, allowedModels: [there, here], defaultModel: here },
    secrets: { key: KEY },
  })
  const told = async () => { await sent(); return JSON.parse(JSON.stringify(choices.get('studio'))) }
  assert.deepEqual(await told(), {
    'agent-default-model': { ...here, reasoningEffort: 'high' },
    'agent-team': { defaultEnabled: true },
    'auxiliary-model': { model: here, reasoningEffort: 'low', candidates: [there] },
    'auxiliary-model-session-title': { model: 'auxiliary' },
    'subagent-model-selection-settings': { enabled: true, allowedModels: [here], defaultModel: here },
  })

  // A device cannot use these. DSH would report an error, or ask somebody the user did not choose.
  ctx.chosen = there
  Object.assign(ctx.content, {
    'auxiliary-model': { model: there, reasoningEffort: 'low' },
    'auxiliary-model-session-title': { model: there, reasoningEffort: 'low' },
    'subagent-model-selection-settings': { enabled: true, allowedModels: [there], defaultModel: there },
  })
  assert.deepEqual(await told(), {
    'agent-default-model': here,
    'agent-team': { defaultEnabled: true },
    'auxiliary-model': { model: 'automatic', candidates: [] },
    'auxiliary-model-session-title': { model: 'primary' },
    'subagent-model-selection-settings': { enabled: false, allowedModels: [] },
  })
})

test('a device hears about providers again only when something changed', async () => {
  const { ctx, told, sent, devices } = sharing()
  await sent()
  told.clear()
  await sent()
  assert.equal(told.size, 0)
  ctx.content['llm-pi-ai'].providers.proxy.models.push({ id: 'm3' })
  ctx.emit('settings/document-updated')
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(told.get('studio')[0].profile.models, [{ id: 'm1' }, { id: 'm3' }])
  assert.equal(devices.length, told.size)
})

test('a new session gets the model chosen here, or one its device can use', async () => {
  const { ctx, models, told, devices, notices } = sharing()
  const signal = new AbortController().signal
  await models.choose(devices[0], 's1', signal)
  assert.deepEqual(told.get('studio'), { sessionId: 's1', provider: 'proxy', model: 'm1' })
  assert.deepEqual(notices, [])
  ctx.chosen = { provider: 'signed-in', model: 'x', reasoningEffort: 'high' }
  for (const sessionId of ['s2', 's3']) {
    await models.choose(devices[0], sessionId, signal)
    assert.deepEqual(told.get('studio'), { sessionId, provider: 'proxy', model: 'm1' })
  }
  assert.deepEqual(notices, ['studio cannot use signed-in now. New sessions there start with m1 of proxy.'], 'said once')
})

test('a device that did not take over the providers is told again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flush = () => new Promise(setImmediate)
  const said = []
  const { models, told, devices, keys } = sharing(['studio'], text => said.push(text))
  const { ask } = devices[0]
  devices[0].ask = async () => { throw new Error('gone') }
  models.start()
  t.mock.timers.tick(300)
  await flush()
  assert.deepEqual([[...told.keys()], said], [['mini'], ['studio did not take over the AI providers: gone']])
  assert.deepEqual(keys.at(0), ['studio', 'sent'], 'the keys may have arrived')
  devices[0].ask = ask
  t.mock.timers.tick(10_000)
  t.mock.timers.tick(300)
  await flush()
  assert.deepEqual([...told.keys()], ['mini', 'studio'])
  models.stop()
})

test('nothing is said about providers before this Host has all of them', async () => {
  const { ctx, models, told, devices } = sharing()
  models.update(devices[0])
  ctx.emit('llm/adapters-updated')
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(told.size, 0)
  // A session that waited for this computer asks before its provider is loaded.
  const all = ctx.llm.listProviders
  ctx.llm.listProviders = () => all().filter(({ id }) => id !== 'cloud')
  const asked = models.upstream('cloud')
  setTimeout(() => { ctx.llm.listProviders = all }, 100)
  assert.equal((await asked).key, KEY)
})

test('an address that cannot be asked keeps only its own provider back', async () => {
  const { ctx, told, sent } = sharing()
  for (const address of ['localhost:1234/v1', 'nonsense', 'file:///etc', 7]) {
    ctx.content['llm-pi-ai'].providers.cloud.baseURL = address
    told.clear()
    ctx.content['llm-pi-ai'].providers.proxy.models.push({ id: String(address) })
    await sent()
    assert.deepEqual(told.get('studio').map(({ id }) => id), ['proxy'], String(address))
  }
})

test('models that live at another address than the rest of their provider are found there', async () => {
  const { ctx, told, sent } = sharing(['studio'])
  const providers = ctx.content['llm-pi-ai'].providers
  const entry = (provider, defaultBaseURL) => ({ provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], defaultBaseURL })
  ctx.llm.listProviders = () => ['openrouter', 'opencode'].map(id => ({ id, name: id }))
  ctx.llm.listConfigurableProviders = () => [entry('openrouter', 'https://openrouter.ai/api/v1'), entry('opencode')]
  Object.assign(providers, { openrouter: { apiKeyEnv: 'CLOUD_KEY' }, opencode: { apiKeyEnv: 'CLOUD_KEY' } })
  await sent()
  const [openrouter, opencode] = told.get('studio').map(({ upstream }) => upstream)
  assert.deepEqual(openrouter, { baseUrl: 'https://openrouter.ai/api/v1', others: [['/v1/messages', 'https://openrouter.ai/api']], key: KEY, headers: [] })
  assert.equal(opencode.baseUrl, 'https://opencode.ai/inference/openai/v1')
  // DSH asks an address from the settings for every model.
  providers.openrouter.baseURL = 'https://gateway.example/v1'
  await sent()
  assert.deepEqual(told.get('studio')[0].upstream, { baseUrl: 'https://gateway.example/v1', key: KEY, headers: [] })
})

test('spaces and line breaks around a key do not count, as in DSH', async () => {
  const { ctx, told, sent } = sharing(['studio'])
  ctx.credentials.resolve = async name => name === 'CLOUD_KEY' ? { value: ` ${KEY}\r\n` } : undefined
  ctx.content['llm-pi-ai'].providers.proxy.headers.Authorization = `Bearer ${TOKEN}\n`
  await sent()
  assert.deepEqual(told.get('studio').map(({ upstream }) => upstream.key ?? upstream.headers), [[['Authorization', `Bearer ${TOKEN}`]], KEY])
  ctx.credentials.resolve = async () => ({ value: ' \n' })
  ctx.emit('credentials/reference-updated')
  await sent()
  assert.deepEqual(told.get('studio').map(({ id }) => id), ['proxy'], 'one without a key')
})

test('a provider in the network around this computer is asked through it', async () => {
  const { ctx, told, sent } = sharing(['studio'])
  ctx.content['llm-pi-ai'].providers.cloud.baseURL = 'http://192.168.1.50:8000/v1'
  await sent()
  const cloud = told.get('studio').find(({ id }) => id === 'cloud')
  assert.deepEqual([cloud.route, cloud.upstream.key], ['parent', KEY])

  const near = ['localhost:1', '127.0.0.1', '[::1]:8', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.9.9', '192.168.1.2:80', '169.254.1.1', '100.64.0.1', '100.127.0.1', '[fd00::1]', '[fe80::1]', 'nas', 'nas.local', 'gpu.tail1234.ts.net', 'ai.home.arpa']
  const far = ['ai.example', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.1.1', '127.example.com', '[2606:4700::1]', 'local.example.com', 'ts.net.example']
  for (const host of near) assert.ok(isNearby(`http://${host}/v1`), host)
  for (const host of far) assert.ok(!isNearby(`http://${host}/v1`), host)
})

test('addresses of this computer', () => {
  for (const address of ['http://localhost:1/', 'http://127.0.0.1/v1', 'http://[::1]:8/', 'http://ai.localhost/']) assert.ok(onThisComputer(address), address)
  for (const address of ['https://ai.example/', 'http://192.168.1.2:80/', 'http://127.example.com/']) assert.ok(!onThisComputer(address), address)
})
