// The models of the subscriptions, against made-up accounts and services: nothing here reaches the network.
// `npm test` uses stand-ins for DSH's packages. To use those of the installed DSH:
//   ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" test/models.test.js
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const folder = mkdtempSync(join(tmpdir(), 'quota-models-'))
after(() => rmSync(folder, { recursive: true, force: true }))
const DSH = process.versions.electron && `${pathToFileURL(process.resourcesPath ?? join(process.execPath, '../../Resources'))}/app.asar/dsh/node_modules/`
registerHooks({
  resolve: (name, from, next) => !/^@(deepseek-ai|earendil-works)\//.test(name) || (DSH && String(from.parentURL).startsWith(DSH)) ? next(name, from)
    : DSH && !name.endsWith('/dsh-home-paths') ? next(name, { ...from, parentURL: `${DSH}@deepseek-ai/dsh-llm-pi-ai/lib/index.js` })
      : { url: new URL('./models-dsh.js', import.meta.url).href, shortCircuit: true },
})
const bundle = join(folder, 'models.mjs')
execFileSync('bun', ['build', fileURLToPath(new URL('./models-entry.ts', import.meta.url)), '--target=node', '--external=@deepseek-ai/*', '--external=@earendil-works/*', `--outfile=${bundle}`], { stdio: 'pipe' })
const { applyModels, LeaseError, Pool: RealPool } = await import(pathToFileURL(bundle).href)

// The services

const sse = (events, { cut = false, end = true, every = 0, size = Infinity } = {}) => ({ signal }) => {
  const bytes = new TextEncoder().encode(events.map(event => typeof event === 'string' ? event : `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  let at = 0
  return new Response(new ReadableStream({
    start(controller) { signal.addEventListener('abort', () => { try { controller.error(signal.reason) } catch { /* over */ } }) },
    async pull(controller) {
      if (at >= bytes.length) {
        if (cut) controller.error(Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }))
        else if (end) controller.close()
        else await new Promise(() => {})
        return
      }
      if (every > 0) await sleep(every)
      controller.enqueue(bytes.slice(at, at += Math.min(size, bytes.length)))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers })
const broken = (code, more) => () => { throw Object.assign(new TypeError('fetch failed: Bearer token-a'), { cause: Object.assign(new Error(code), { code, ...more }) }) }

const usage = { input_tokens: 1200, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 80, output_tokens_details: { reasoning_tokens: 50 }, total_tokens: 1280 }
const created = { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }
const completed = (more = {}) => ({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage, output: [], ...more } })
const message = (text, id = 'msg_1', output_index = 0) => [
  { type: 'response.output_item.added', output_index, item: { type: 'message', id, status: 'in_progress', role: 'assistant', content: [] } },
  ...text.match(/.{1,4}/gsu).map(delta => ({ type: 'response.output_text.delta', output_index, item_id: id, content_index: 0, delta })),
  { type: 'response.output_text.done', output_index, item_id: id, content_index: 0, text },
  { type: 'response.output_item.done', output_index, item: { type: 'message', id, status: 'completed', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] } },
]
const reasoning = (text, encrypted_content, output_index = 0) => [
  { type: 'response.output_item.added', output_index, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
  ...text ? [{ type: 'response.reasoning_summary_text.delta', output_index, item_id: 'rs_1', summary_index: 0, delta: text }] : [],
  { type: 'response.output_item.done', output_index, item: { type: 'reasoning', id: 'rs_1', status: 'completed', summary: text ? [{ type: 'summary_text', text }] : [], encrypted_content } },
]
const call = (name, args, call_id, output_index) => [
  { type: 'response.output_item.added', output_index, item: { type: 'function_call', id: `fc_${call_id}`, call_id, name, arguments: '', status: 'in_progress' } },
  { type: 'response.function_call_arguments.delta', output_index, item_id: `fc_${call_id}`, delta: args.slice(0, 5) },
  { type: 'response.function_call_arguments.delta', output_index, item_id: `fc_${call_id}`, delta: args.slice(5) },
  { type: 'response.function_call_arguments.done', output_index, item_id: `fc_${call_id}`, arguments: args },
  { type: 'response.output_item.done', output_index, item: { type: 'function_call', id: `fc_${call_id}`, call_id, name, arguments: args, status: 'completed' } },
]
const hello = sse([created, ...message('Hello there'), completed()])
const usageLimit = (resets_in_seconds = 7200) => json({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_in_seconds } }, 429)

const CODEX_MODELS = { models: [
  { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', description: 'Everyday work', context_window: 400000, priority: 2, visibility: 'list', default_reasoning_level: 'medium', input_modalities: ['text', 'image'],
    supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'medium' }, { effort: 'xhigh' }, { effort: 'ultra' }] },
  { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', context_window: 400000, priority: 1, visibility: 'list', supported_reasoning_levels: [] },
  { slug: 'secret', visibility: 'hide', context_window: 1 },
] }
const GROK_MODELS = { data: [
  { id: 'grok-4.7', name: 'Grok 4.7', context_window: 500000, supports_reasoning_effort: true, reasoning_effort: 'high', reasoning_efforts: [{ value: 'high', label: 'High' }, { value: 'low', label: 'Low' }] },
  { id: 'grok-imagine-image', name: 'Imagine' },
] }

// The pool

class Pool {
  listeners = new Set()
  leases = []
  /** @param accounts - for each provider the ids, in the order they are used. */
  constructor(accounts = { codex: ['a', 'b'], grok: ['g'] }) { this.accounts = accounts }
  hasAccount(provider) { return this.accounts[provider]?.length > 0 }
  onChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  set(accounts) {
    this.accounts = accounts
    for (const listener of this.listeners) listener()
  }
  async lease(provider, { model, session, exclude = [], signal }) {
    signal?.throwIfAborted()
    const id = this.accounts[provider].find(account => !exclude.includes(account))
    if (id === undefined) throw new LeaseError('limited', 'Every account has been tried.', this.resetsAt ?? null)
    const lease = { model, session, id, outcomes: [] }
    this.leases.push(lease)
    return { accountId: id, accessToken: `token-${id}`, upstreamAccountId: provider === 'codex' ? `chatgpt-${id}` : null, fast: this.fast === true, done: outcome => { lease.outcomes.push(outcome) } }
  }
  get story() {
    return this.leases.map(({ id, outcomes }) => {
      assert.equal(outcomes.length, 1, `account ${id} must be told exactly once how it went`)
      return `${id} ${outcomes[0].kind}`
    })
  }
}

// DSH

let used = 0
function start({ answers = [], pool = new Pool(), idleMs = 2000, dir = join(folder, String(used++)), attachments } = {}) {
  const sent = []
  const records = []
  const warnings = []
  const updated = []
  const adapters = new Map()
  const disposers = []
  const scope = {
    llm: { registerAdapter: ([id], adapter) => {
      assert.ok(!adapters.has(id))
      adapters.set(id, adapter)
      return () => adapters.delete(id)
    } },
    logger: { warn: text => warnings.push(text) },
    get: name => ({ attachments, fs: { processPathFromHostPath: path => `/work${path}` } })[name],
    emit: (...event) => updated.push(event),
    effect: run => disposers.push(run()),
    inject: (_names, run) => run(scope),
  }
  applyModels(scope, {
    engine: pool,
    record: entry => { records.push(entry) },
    folder: dir,
    idleMs,
    fetch: async (url, init) => {
      init.signal.throwIfAborted()
      const next = answers.shift()
      sent.push({ url, ...init, body: init.body && JSON.parse(init.body) })
      assert.ok(next, `an unexpected request to ${url}`)
      return next(init)
    },
  })
  /** Reads one answer to its end, the way DSH does. */
  const ask = async (options = {}, provider = 'quota-codex') => {
    const chunks = []
    let error
    try {
      const request = { provider, model: provider === 'quota-codex' ? 'gpt-6.2-sol' : 'grok-4.7', messages: [user('Hi')], ...options }
      for await (const chunk of adapters.get(provider).stream(request)) {
        chunks.push(chunk)
        if (chunk.type === 'finish') break
      }
    } catch (caught) {
      error = caught
      for (const text of [error.message, error.stack, JSON.stringify(error)]) assert.doesNotMatch(text, /token-/, 'an error must not hold a token')
    }
    await sleep(5) // usage is counted after the request
    const finish = chunks.at(-1)?.type === 'finish' ? chunks.at(-1) : undefined
    return { chunks, error, finish, blocks: blocksOf(chunks), usage: chunks.find(chunk => chunk.type === 'usage')?.usage }
  }
  return { adapters, answers, ask, dir, dispose: () => disposers.forEach(run => run()), pool, records, sent, updated, warnings }
}

/** The blocks as DSH puts them together, after checking that the stream says the same. */
function blocksOf(chunks) {
  const streamed = []
  const blocks = []
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') {
      assert.equal(chunk.index, streamed.length)
      streamed.push('')
    }
    if (chunk.type.endsWith('-delta')) {
      assert.equal(blocks[chunk.index], undefined, 'nothing may follow the end of a block')
      streamed[chunk.index] += chunk.text ?? chunk.argumentsDelta
    }
    if (chunk.type === 'block-end') blocks[chunk.index] = chunk.block
  }
  return blocks
}
const user = (...content) => ({ role: 'user', content: content.map(part => typeof part === 'string' ? { type: 'text', text: part } : part) })
const result = (toolCallId, ...content) => ({ role: 'tool', toolCallId, content: user(...content).content })
const answered = ({ blocks, finish }, provider = 'quota-codex', model = 'gpt-6.2-sol') => ({ role: 'assistant', content: blocks, source: { kind: 'model', provider, model, replayState: JSON.parse(JSON.stringify(finish.replayState ?? null)) } })
const kinds = input => input.map(item => item.type === 'message' ? item.role : item.type)
const tool = (name, parameters = { type: 'object', properties: {} }) => ({ name, description: `Does ${name}`, parameters })
/** The errors after which DSH sends the request again. */
const retried = (dsh, error, id = 'quota-codex') => dsh.adapters.get(id).providerRetryPolicy(id).retryableCodes.includes(error.code)

describe('providers and models', () => {
  test('a provider is there while the pool has an account for it', () => {
    const pool = new Pool({ codex: ['a'] })
    const dsh = start({ pool })
    assert.deepEqual([...dsh.adapters.keys()], ['quota-codex'])
    pool.set({ codex: ['a'], grok: ['g'] })
    pool.set({ codex: ['a'], grok: ['g'] })
    assert.deepEqual([...dsh.adapters.keys()], ['quota-codex', 'quota-grok'])
    assert.deepEqual(dsh.adapters.get('quota-grok').providerInfo('quota-grok'), { id: 'quota-grok', name: 'Grok' })
    pool.set({ grok: ['g'] })
    assert.deepEqual([...dsh.adapters.keys()], ['quota-grok'])
    dsh.dispose()
    assert.equal(dsh.adapters.size, 0)
    assert.equal(pool.listeners.size, 0)
  })

  test('the models are those the service lists', async () => {
    const dsh = start({ answers: [json(CODEX_MODELS), json(GROK_MODELS)] })
    const codex = dsh.adapters.get('quota-codex')
    assert.deepEqual((await codex.listModels('quota-codex')).map(({ id, name }) => [id, name]), [['gpt-6.2-astra', 'GPT-6.2 Astra'], ['gpt-6.2-sol', 'GPT-6.2 Sol']])
    assert.deepEqual(await codex.resolveModel('quota-codex', 'gpt-6.2-sol'), {
      provider: 'quota-codex', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', description: 'Everyday work', inputModalities: ['text', 'image'],
      context: { contextWindow: 400000 },
      reasoning: { efforts: [{ id: 'low', name: 'Low', description: 'Fast' }, { id: 'medium', name: 'Medium' }, { id: 'xhigh', name: 'Extra high' }], defaultEffort: 'medium' },
    })
    assert.equal((await codex.resolveModel('quota-codex', 'gpt-6.2-astra')).reasoning, undefined)
    const grok = await dsh.adapters.get('quota-grok').resolveModel('quota-grok', 'grok-4.7')
    assert.deepEqual([grok.context, grok.reasoning.efforts.map(({ id }) => id), grok.reasoning.defaultEffort], [{ contextWindow: 500000 }, ['low', 'high'], 'high'])
    assert.equal((await dsh.adapters.get('quota-grok').listModels('quota-grok')).length, 1)
    assert.match(dsh.sent[0].url, /^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=99\.0\.0$/)
    assert.equal(dsh.sent[1].url, 'https://cli-chat-proxy.grok.com/v1/models')
    assert.equal(dsh.sent.length, 2)
    assert.deepEqual(dsh.pool.story, ['a ok', 'g ok'])
    assert.equal(dsh.records.length, 0, 'a list of models is not usage')
  })

  test('the last good list is used while the service cannot be asked, and none is made up', async () => {
    const first = start({ answers: [json(CODEX_MODELS)] })
    await first.adapters.get('quota-codex').listModels('quota-codex')
    for (const name of readdirSync(first.dir)) assert.doesNotMatch(readFileSync(join(first.dir, name), 'utf8'), /token-/)
    const again = start({ dir: first.dir, answers: [broken('ENOTFOUND', { syscall: 'getaddrinfo' })] })
    assert.equal((await again.adapters.get('quota-codex').listModels('quota-codex')).length, 2)
    await sleep(5)
    assert.equal(again.warnings.length, 1)
    assert.doesNotMatch(again.warnings[0], /token-/)
    const newer = start({ dir: first.dir, answers: [json({ models: CODEX_MODELS.models.slice(0, 1) })] })
    await newer.adapters.get('quota-codex').listModels('quota-codex')
    await sleep(5)
    assert.deepEqual(newer.updated, [['llm/models-updated', 'quota-codex']])
    assert.equal((await newer.adapters.get('quota-codex').listModels('quota-codex')).length, 1)
    const none = start({ answers: [json({ models: [] }), json(CODEX_MODELS), json(CODEX_MODELS)] })
    await assert.rejects(none.adapters.get('quota-codex').listModels('quota-codex'), /no list of models/)
    await assert.rejects(none.adapters.get('quota-codex').resolveModel('quota-codex', 'gpt-1'), { code: 'UNKNOWN_MODEL' })
  })
})

describe('requests', () => {
  test('a faster speed and persistent mode are the same model, asked differently', async () => {
    const texts = { persistent_instructions: 'Go on.', persistent_turn_budget: { instructions: 'Use the time.', deadline_template: 'Until {{ deadline }}.', budget_seconds: 86400, refresh_interval_seconds: 43200 } }
    const plain = { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', supported_reasoning_levels: ['low', 'ultra', 'persistent', 'new'].map(effort => ({ effort })) }
    const dsh = start({ answers: [json({ models: [{ ...plain, model_messages: texts, service_tiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }] }, { ...plain, slug: 'gpt-6' }] }), hello, hello, hello] })
    const codex = dsh.adapters.get('quota-codex')
    const models = await Promise.all((await codex.listModels('quota-codex')).map(({ id }) => codex.resolveModel('quota-codex', id)))
    assert.deepEqual(models.map(({ id, name, reasoning }) => [id, name, reasoning.efforts.map(effort => effort.id)]), [
      ['gpt-6.3-astra', 'GPT-6.3 Astra', ['low', 'persistent']],
      ['gpt-6', 'GPT-6.3 Astra', ['low']],
    ])
    dsh.pool.fast = true
    await dsh.ask({ model: 'gpt-6.3-astra', system: 'Be kind.', reasoningEffort: 'persistent' })
    const { body } = dsh.sent[1]
    assert.deepEqual([body.model, body.service_tier, body.reasoning.effort], ['gpt-6.3-astra', 'priority', 'disabled'])
    const told = body.input.filter(({ role }) => role === 'developer').map(({ content }) => content[0].text)
    assert.deepEqual(told.slice(0, 2), ['Be kind.', '<persistent_mode>\nGo on.\n</persistent_mode>'])
    assert.match(told[2], /^Use the time\.\n\nUntil \d{4}-\d\d-\d\dT(00|12):00:00\.000Z\.$/)
    await dsh.ask({ model: 'gpt-6' })
    assert.equal(dsh.sent[2].body.service_tier, undefined, 'this model has one speed')
    dsh.pool.fast = false
    await dsh.ask({ model: 'gpt-6.3-astra' })
    assert.equal(dsh.sent[3].body.service_tier, undefined)
  })

  test('the fast variant of a Grok model is that model at a higher speed', async () => {
    const dsh = start({ pool: new Pool({ grok: ['g'] }), answers: [json({ data: [
      { id: 'grok-4.7', name: 'Grok 4.7' }, { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast', description: '2x the price.' }, { id: 'grok-5-fast', name: 'Grok 5 Fast' },
    ] }), hello, hello] })
    assert.deepEqual((await dsh.adapters.get('quota-grok').listModels('quota-grok')).map(({ id }) => id), ['grok-4.7', 'grok-5-fast'])
    await dsh.ask({ model: 'grok-4.7' }, 'quota-grok')
    dsh.pool.fast = true
    await dsh.ask({ model: 'grok-4.7' }, 'quota-grok')
    assert.deepEqual(dsh.sent.slice(1).map(({ body }) => body.model), ['grok-4.7', 'grok-4.7-build-fast'])
    assert.deepEqual(dsh.records.map(({ model }) => model), ['grok-4.7', 'grok-4.7'])
  })

  test('Codex gets the request it expects', async () => {
    const dsh = start({ answers: [hello] })
    await dsh.ask({ system: 'Be kind.', reasoningEffort: 'low', maxTokens: 100, temperature: 1, sessionId: 'session 1', tools: [tool('look')] })
    const [{ url, method, headers, body, redirect }] = dsh.sent
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses')
    assert.equal(method, 'POST')
    assert.equal(redirect, 'manual')
    assert.match(headers['session-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(headers.authorization, 'Bearer token-a')
    assert.equal(headers['chatgpt-account-id'], 'chatgpt-a')
    assert.equal(headers.originator, 'codex_cli_rs')
    assert.match(headers['user-agent'], /^deepseek-harness\//)
    assert.deepEqual(body, {
      model: 'gpt-6.2-sol',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Be kind.' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
      ],
      tools: [{ type: 'function', name: 'look', description: 'Does look', parameters: { type: 'object', properties: {} }, strict: false }],
      tool_choice: 'auto',
      parallel_tool_calls: true,
      reasoning: { effort: 'low', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: headers['session-id'],
      store: false,
      stream: true,
    })
    assert.equal(dsh.pool.leases[0].session, 'session 1')
    assert.equal(dsh.pool.leases[0].model, 'gpt-6.2-sol')
  })

  test('Grok gets the request it expects', async () => {
    const dsh = start({ answers: [hello, hello] })
    const options = { system: 'Be kind.', reasoningEffort: 'high', maxTokens: 100, sessionId: 'session 1' }
    await dsh.ask(options, 'quota-grok')
    await dsh.ask({ ...options, messages: [user('Hi'), { role: 'system', content: [{ type: 'text', text: 'New rule' }] }] }, 'quota-grok')
    const [{ url, headers, body }, second] = dsh.sent
    assert.equal(url, 'https://cli-chat-proxy.grok.com/v1/responses')
    assert.equal(headers.authorization, 'Bearer token-g')
    assert.equal(headers['x-xai-token-auth'], 'xai-grok-cli')
    assert.match(headers['x-grok-conv-id'], /^[0-9a-f]{32}$/)
    assert.equal(headers['x-grok-conv-id'], second.headers['x-grok-conv-id'])
    assert.notEqual(headers['x-grok-req-id'], second.headers['x-grok-req-id'])
    assert.equal(headers['chatgpt-account-id'], undefined)
    assert.deepEqual([body.instructions, body.reasoning, body.max_output_tokens, body.tools], ['Be kind.', { effort: 'high' }, 100, undefined])
    assert.deepEqual(second.body.input.map(({ role }) => role), ['user', 'system'])
  })

  test('300 tools with every kind of schema go through, and their names come back', async () => {
    const lookaround = { type: 'object', properties: { url: { type: 'string', pattern: '(?:[#/?]|$)' }, not: { type: 'string', pattern: '^(?!x)' } }, required: ['url'] }
    const names = Array.from({ length: 300 }, (_, index) => index % 3 === 0 ? `mcp__server.${index}__${'long_name_'.repeat(8)}` : `mcp__server__tool_${index}`)
    const tools = names.map(name => tool(name, lookaround))
    for (const provider of ['quota-codex', 'quota-grok']) {
      const dsh = start()
      dsh.answers.push(({ body }) => {
        const wire = JSON.parse(body).tools
        return sse([...call(wire[0].name, '{"url":"/"}', 'call_1', 0), ...call(wire[1].name, '{"url":"/"}', 'call_2', 1), completed()])({ signal: new AbortController().signal })
      }, hello)
      const first = await dsh.ask({ tools }, provider)
      const wire = dsh.sent[0].body.tools
      assert.equal(wire.length, 300)
      assert.equal(new Set(wire.map(({ name }) => name)).size, 300)
      for (const { name, strict, parameters } of wire) {
        assert.match(name, /^[a-zA-Z0-9_-]{1,64}$/)
        assert.equal(strict, false)
        assert.deepEqual(parameters, lookaround)
      }
      assert.deepEqual(first.blocks.map(({ name }) => name), names.slice(0, 2))
      await dsh.ask({ tools, messages: [user('Hi'), answered(first, provider), result('call_1', 'ok'), result('call_2', 'ok')] }, provider)
      assert.deepEqual(dsh.sent[1].body.input.filter(({ type }) => type === 'function_call').map(({ name }) => name), [wire[0].name, wire[1].name])
    }
  })

  test('schemas both services refuse are loosened, not dropped', async () => {
    const dsh = start({ answers: [hello] })
    const base = { a: { type: 'string' } }
    await dsh.ask({ tools: [
      tool('unicode', { type: 'object', properties: { pattern: { type: 'string', pattern: '^\\p{L}+$' }, b: { pattern: 'a\\0b' }, c: { pattern: '\\\\p{2}' } }, patternProperties: { '\\p{Lu}': {}, '^x': {} } }),
      tool('either', { oneOf: [{ $ref: '#/$defs/One' }, { type: 'object', properties: { a: { type: 'number' }, constructor: { type: 'string' } }, required: ['a', 'constructor'] }], $defs: { One: { type: 'object', properties: base, required: ['a'] } }, additionalProperties: false }),
      tool('all', { type: ['object', 'null'], allOf: [{ properties: base, required: ['a'] }], properties: { z: { enum: [{ pattern: '\\p{L}' }] } } }),
      tool('nothing', undefined),
      tool('closed', { type: 'object', properties: base, additionalProperties: false }),
    ] })
    const [unicode, either, all, nothing, closed] = dsh.sent[0].body.tools.map(({ parameters }) => parameters)
    assert.deepEqual(unicode, { type: 'object', properties: { pattern: { type: 'string' }, b: { pattern: 'a\\x00b' }, c: { pattern: '\\\\p{2}' } }, patternProperties: { '^x': {} } })
    assert.deepEqual(either, { type: 'object', properties: { a: { anyOf: [{ type: 'string' }, { type: 'number' }] }, constructor: { type: 'string' } }, required: ['a'], $defs: { One: { type: 'object', properties: base, required: ['a'] } } })
    assert.deepEqual(all, { type: 'object', properties: { z: { enum: [{ pattern: '\\p{L}' }] }, ...base }, required: ['a'] })
    assert.deepEqual(nothing, { type: 'object', properties: {} })
    assert.deepEqual(closed, { type: 'object', properties: base, additionalProperties: false })
  })

  test('images go along, those of tool results behind the results', async () => {
    const image = (attachmentId, more) => ({ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 3, width: 4096, height: 2048 }, ...more })
    const targets = []
    const attachments = {
      imageHostPath: ref => `/${ref.attachmentId}`,
      readImageRequest: async (ref, target) => {
        targets.push(target)
        return { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', bytes: 3, attachment: ref, width: target.width, height: target.height }
      },
    }
    const id = letter => `sha256:${letter.repeat(64)}`
    const calls = { role: 'assistant', content: ['one', 'two'].map(name => ({ type: 'tool-call', id: name, name, arguments: '{}' })), source: { kind: 'model', provider: 'x', model: 'y' } }
    const dsh = start({ answers: [hello], attachments })
    const { error } = await dsh.ask({ messages: [user('Look', image(id('a'))), calls, result('one', 'seen', image(id('b'))), result('two', image(id('c'), { offloaded: true }))] })
    assert.equal(error, undefined)
    const { input } = dsh.sent[0].body
    assert.deepEqual(kinds(input), ['user', 'function_call', 'function_call', 'function_call_output', 'function_call_output', 'user'])
    assert.deepEqual(input[0].content.map(({ type }) => type), ['input_text', 'input_text', 'input_image'])
    assert.equal(input[0].content[2].image_url, 'data:image/png;base64,AQID')
    assert.equal(input[3].output, 'seen')
    assert.notEqual(input[4].output, '')
    assert.equal(input[5].content[0].text, 'Images from tool result one:')
    assert.equal(input[5].content.filter(({ type }) => type === 'input_image').length, 1)
    assert.equal(targets.length, 2)
    assert.ok(targets.every(({ width, height }) => width * height <= 2048 * 2048 && width === 2 * height))
  })

  test('without a way to read images nothing is sent', async () => {
    const dsh = start()
    const { error } = await dsh.ask({ messages: [user({ type: 'image', attachment: { attachmentId: 'sha256:x', width: 1, height: 1 } })] })
    assert.equal(error.code, 'UNSUPPORTED_CONTENT')
    assert.equal(dsh.pool.leases.length, 0)
  })
})

describe('answers', () => {
  test('reasoning, text and parallel tool calls', async () => {
    const dsh = start({ answers: [sse([created, ...reasoning('Let me think', 'secret-1'), ...message('I will look', 'msg_1', 1), ...call('look', '{"at":"a"}', 'call_1', 2), ...call('look', '{"at":"b"}', 'call_2', 3), completed()])] })
    const { blocks, finish, usage, chunks } = await dsh.ask({ tools: [tool('look')] })
    assert.deepEqual(blocks, [
      { type: 'reasoning', text: 'Let me think' },
      { type: 'text', text: 'I will look' },
      { type: 'tool-call', id: 'call_1', name: 'look', arguments: '{"at":"a"}' },
      { type: 'tool-call', id: 'call_2', name: 'look', arguments: '{"at":"b"}' },
    ])
    assert.deepEqual(finish.reason, { kind: 'tool-calls' })
    assert.equal(chunks.filter(({ type }) => type === 'text-delta').map(({ text }) => text).join(''), 'I will look')
    assert.deepEqual(chunks.slice(-2).map(({ type }) => type), ['usage', 'finish'])
    assert.deepEqual(usage, { inputTokens: 200, cacheReadTokens: 1000, outputTokens: 80, totalTokens: 1280 })
    assert.deepEqual(dsh.records, [{
      source: 'codex', name: 'Codex', kind: 'subscription', model: 'gpt-6.2-sol', account: 'a',
      tokens: { input: 1200, output: 80, cached: 1000, cacheWrite: 0, total: 1280 },
      price: { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
    }])
  })

  test('encrypted reasoning goes back to the account and model it came from, and to nobody else', async () => {
    const thinking = sse([...reasoning('', 'secret-1'), ...call('look', '{}', 'call_1', 1), ...reasoning('More', 'secret-2', 2), ...message('Done', 'msg_1', 3), completed()])
    const pool = new Pool()
    const dsh = start({ pool, answers: [thinking, hello, hello, hello, hello] })
    const first = await dsh.ask()
    const messages = [user('Hi'), answered(first), result('call_1', 'ok'), user('Go on')]
    await dsh.ask({ messages })
    const { input } = dsh.sent[1].body
    assert.deepEqual(kinds(input), ['user', 'reasoning', 'function_call', 'reasoning', 'assistant', 'function_call_output', 'user'])
    assert.deepEqual(input[1], { type: 'reasoning', summary: [], encrypted_content: 'secret-1' })
    assert.deepEqual(input[3], { type: 'reasoning', summary: [{ type: 'summary_text', text: 'More' }], encrypted_content: 'secret-2' })
    assert.equal(input[4].phase, 'final_answer')
    assert.doesNotMatch(JSON.stringify(input), /rs_1|msg_1|fc_call/, 'ids of the service stay out')

    pool.set({ codex: ['b'] })
    await dsh.ask({ messages })
    assert.deepEqual(kinds(dsh.sent[2].body.input), ['user', 'function_call', 'assistant', 'function_call_output', 'user'])
    pool.set({ codex: ['a'] })
    await dsh.ask({ messages, model: 'gpt-6.2-astra' })
    assert.doesNotMatch(JSON.stringify(dsh.sent[3].body), /secret-|More/)
    await dsh.ask({ messages: [user('Hi'), { ...answered(first), source: { kind: 'model', provider: 'x', model: 'gpt-6.2-sol', replayState: { response: 1, blocks: 'junk' } } }] })
    assert.doesNotMatch(JSON.stringify(dsh.sent[4].body), /secret-|More/)
  })

  test('when the pool changes the account in the middle of a request, the reasoning stays behind', async () => {
    const dsh = start({ answers: [sse([...reasoning('Hm', 'secret-1'), ...message('Yes', 'msg_1', 1), completed()]), usageLimit(), hello] })
    const first = await dsh.ask()
    const { finish } = await dsh.ask({ messages: [user('Hi'), answered(first), user('More')] })
    assert.deepEqual(finish.replayState.response, { account: 'b', model: 'gpt-6.2-sol' })
    assert.match(JSON.stringify(dsh.sent[1].body), /secret-1/)
    assert.doesNotMatch(JSON.stringify(dsh.sent[2].body), /secret-1/)
    assert.equal(dsh.sent[2].headers.authorization, 'Bearer token-b')
  })

  test('reasoning the service can no longer read is left out', async () => {
    const refusal = json({ error: { code: 'invalid_encrypted_content', message: 'The encrypted content could not be verified.' } }, 400)
    const dsh = start({ answers: [sse([...reasoning('Hm', 'secret-1'), ...message('Yes', 'msg_1', 1), completed()]), refusal, hello, refusal, refusal] })
    const messages = [user('Hi'), answered(await dsh.ask()), user('More')]
    assert.equal((await dsh.ask({ messages })).error, undefined)
    assert.doesNotMatch(JSON.stringify(dsh.sent[2].body), /secret-1/)
    assert.equal((await dsh.ask({ messages })).error.code, 'INVALID_REQUEST')
    assert.equal(dsh.sent.length, 5)
  })

  test('the history of other providers fits', async () => {
    const other = (...content) => ({ role: 'assistant', content, source: { kind: 'model', provider: 'anthropic', model: 'claude' } })
    const long = `toolu.${'x'.repeat(80)}`
    const dsh = start({ answers: [hello] })
    await dsh.ask({ messages: [
      user('Hi'),
      other({ type: 'reasoning', text: 'private' }, { type: 'text', text: '' }, { type: 'tool-call', id: long, name: 'read file', arguments: '' }, { type: 'tool-call', id: 'call_0', name: 'b', arguments: '{}' }),
      user('Wait'),
      result(long, 'one'),
      other({ type: 'tool-call', id: 'call_0', name: 'b', arguments: '{}' }),
      result('call_0', 'two'),
      result('nobody', 'lost'),
      user('Go on'),
    ] })
    const { input } = dsh.sent[0].body
    assert.deepEqual(kinds(input), ['user', 'function_call', 'function_call', 'function_call_output', 'function_call_output', 'user', 'function_call', 'function_call_output', 'user'])
    assert.doesNotMatch(JSON.stringify(input), /private|lost/)
    const ids = input.filter(({ type }) => type === 'function_call').map(item => item.call_id)
    assert.equal(new Set(ids).size, 3)
    assert.ok(ids.every(id => /^[\w-]{1,64}$/.test(id)))
    const outputs = input.filter(({ type }) => type === 'function_call_output')
    assert.deepEqual(outputs.map(item => item.call_id), ids)
    assert.deepEqual([outputs[0].output, outputs[2].output], ['one', 'two'])
    assert.match(outputs[1].output, /no recorded result/)
    assert.equal(input[1].arguments, '{}')
  })

  test('Grok can send a text again from its beginning', async () => {
    const said = delta => ({ type: 'response.output_text.delta', output_index: 0, item_id: 'm', content_index: 0, delta })
    const end = text => ({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', content: [{ type: 'output_text', text }] } })
    const dsh = start({ answers: [
      sse([said('Good'), said('Good morning'), said('Good morning'), said('!'), end('Good morning!'), completed()]),
      sse([said('ha'), said('ha'), end('haha'), completed()]),
      sse([said('ha'), said('ha'), end('haha'), completed()]),
    ] })
    const { chunks, blocks } = await dsh.ask({}, 'quota-grok')
    assert.equal(chunks.filter(({ type }) => type === 'text-delta').map(({ text }) => text).join(''), 'Good morning!')
    assert.deepEqual(blocks, [{ type: 'text', text: 'Good morning!' }])
    for (const provider of ['quota-grok', 'quota-codex']) assert.deepEqual((await dsh.ask({}, provider)).blocks, [{ type: 'text', text: 'haha' }])
  })

  test('the ways an answer can end', async () => {
    const item = (name, args) => call(name, args, 'call_1', 1)
    const incomplete = reason => ({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason }, usage } })
    const cases = [
      [[...message('Cut'), incomplete('max_output_tokens')], 'max-tokens'],
      [[...message('Cut'), ...item('look', '{"a":1}').slice(0, 2), incomplete('max_output_tokens')], 'max-tokens'],
      [[...message('Cut'), incomplete('content_filter')], 'CONTENT_REFUSED'],
      [[...message('Cut'), incomplete('something')], 'MALFORMED_RESPONSE'],
      [[created, completed()], 'EMPTY_RESPONSE'],
      [[...reasoning('Hm', 'secret'), completed()], 'EMPTY_RESPONSE'],
      // An answer may be empty on purpose.
      [[message('x')[0], { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: '' }] } }, completed()], 'stop'],
      [[...message('Hi'), { ...completed(), type: 'response.done' }], 'stop'],
      // Items that come only with the end.
      [[completed({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hi' }] }] })], 'stop'],
      [[...item('look', '{}'), completed({ output: [item('look', '{}').at(-1).item, { type: 'function_call', call_id: 'call_2', name: 'look', arguments: '{}' }] })], 'tool-calls'],
      [item('look', '{}').slice(0, 4).concat(completed()), 'tool-calls'],
      [item('look', '{}').slice(0, 2).concat(completed()), 'MALFORMED_RESPONSE'],
      [[...message('Hi'), ...item('look', '{}').slice(1, 2), completed()], 'MALFORMED_RESPONSE'],
      [[completed({ output: [{ type: 'function_call', name: 'look' }] })], 'MALFORMED_RESPONSE'],
      [[...item('look', '{"a":'), completed()], 'INVALID_TOOL_ARGUMENTS'],
      [[{ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Oops' }, usage } }], 'SERVER'],
      [[{ type: 'error', error: { code: 'server_is_overloaded', message: 'Busy', headers: { 'retry-after': '314', 'retry-after-ms': '314000' } } }], 'SERVER'],
      [[{ type: 'error', code: 'server_error', message: 'upstream fell over' }], 'SERVER'],
      [[{ type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'Too long' } } }], 'CONTEXT_WINDOW_EXCEEDED'],
    ]
    for (const [events, expected] of cases) {
      const dsh = start({ answers: [sse(events)] })
      const { finish, error } = await dsh.ask()
      assert.equal(error?.code ?? finish.reason.kind, expected, JSON.stringify(events.at(-1)))
      assert.deepEqual(dsh.pool.story, [error ? 'a failed' : 'a ok'])
      assert.equal(dsh.records.length, 1)
      if (events.at(-1).response?.usage) assert.equal(dsh.records[0].tokens.total, 1280, expected)
    }
  })

  test('DSH waits as long as the service asks', async () => {
    const dsh = start({ answers: [sse([{ type: 'error', error: { code: 'server_is_overloaded', message: 'Busy', headers: { 'retry-after': '1', 'retry-after-ms': '314000' } } }])] })
    const { error } = await dsh.ask()
    assert.ok(Math.abs(error.failure.providerRetryAfterMs - 314_000) < 2000)
  })
})

describe('the stream', () => {
  const text = 'Grüße, 世界 👋 and a long tail'
  test('bytes can be split anywhere, with comments and either line ending', async () => {
    const lines = [created, ...message(text), completed()].map(event => `: ping\r\ndata: ${JSON.stringify(event)}\r\n\r\n`)
    for (const size of [1, 7]) {
      const { blocks, finish } = await start({ answers: [sse([...lines, 'data: [DONE]\n\n'], { size })] }).ask()
      assert.deepEqual([blocks[0].text, finish.reason.kind], [text, 'stop'])
    }
  })
  test('a slow answer is waited for, silence is not', async () => {
    const slow = await start({ idleMs: 60, answers: [sse([...message('Take your time'), completed()], { every: 15, size: 200 })] }).ask()
    assert.equal(slow.finish.reason.kind, 'stop')
    for (const silent of [sse([...message('Hello')], { end: false }), ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))]) {
      const dsh = start({ idleMs: 40, answers: [silent] })
      const { error } = await dsh.ask()
      assert.equal(error.code, 'TIMEOUT')
      assert.ok(!retried(dsh, error))
      assert.deepEqual(dsh.pool.story, ['a failed'])
      assert.equal(dsh.records[0].tokens, null)
    }
  })
  test('an answer that breaks off or makes no sense is an error, and never sent again', async () => {
    for (const [answer, code] of [
      [sse([created, ...message('Hello')]), 'STREAM_CLOSED'],
      [sse([created, ...message('Hello')], { cut: true }), 'STREAM_CLOSED'],
      [sse([created], { cut: true }), 'STREAM_CLOSED'],
      [sse([]), 'STREAM_CLOSED'],
      [sse([created, 'data: {"type":"response.comp']), 'STREAM_CLOSED'],
      [sse([created, 'data: {oops}\n\n']), 'MALFORMED_RESPONSE'],
    ]) {
      const dsh = start({ answers: [answer] })
      const { error } = await dsh.ask()
      assert.equal(error.code, code)
      assert.ok(!retried(dsh, error))
      assert.deepEqual(dsh.pool.story, ['a failed'])
      assert.deepEqual(dsh.records.map(({ tokens }) => tokens), [null])
    }
  })
})

describe('the pool', () => {
  test('a used up account hands over to the next', async () => {
    const dsh = start({ answers: [usageLimit(), hello] })
    const { blocks, error } = await dsh.ask()
    assert.equal(error, undefined)
    assert.equal(blocks[0].text, 'Hello there')
    assert.deepEqual(dsh.pool.story, ['a rate_limited', 'b ok'])
    assert.ok(Math.abs(dsh.pool.leases[0].outcomes[0].retryAt - Date.now() - 7200_000) < 2000)
    assert.equal(dsh.sent[1].headers['chatgpt-account-id'], 'chatgpt-b')
    assert.deepEqual(dsh.records.map(({ account, tokens }) => [account, tokens.total]), [['a', 0], ['b', 1280]])
  })

  test('so it does when the limit is told inside the answer, before anything was shown', async () => {
    const dsh = start({ answers: [sse([created, { type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'Slow down' } } }]), hello] })
    assert.equal((await dsh.ask()).error, undefined)
    assert.deepEqual(dsh.pool.story, ['a rate_limited', 'b ok'])
  })

  test('once something was shown there is no second try', async () => {
    const dsh = start({ answers: [sse([...message('Hello'), { type: 'error', error: { code: 'usage_limit_reached', message: 'Used up' } }])] })
    const { error, blocks } = await dsh.ask()
    assert.equal(blocks[0].text, 'Hello')
    assert.equal(error.code, 'RATE_LIMIT')
    assert.deepEqual(dsh.pool.story, ['a rate_limited'])
    assert.equal(dsh.records[0].tokens, null)
  })

  test('a refused login is tried once more, then the next account', async () => {
    const refusal = json({ detail: 'Your token has expired' }, 401)
    const dsh = start({ answers: [refusal, hello, refusal, refusal, hello] })
    assert.equal((await dsh.ask()).error, undefined)
    assert.deepEqual(dsh.pool.story, ['a unauthorized', 'a ok'])
    assert.equal((await dsh.ask()).error, undefined)
    assert.deepEqual(dsh.pool.story.slice(2), ['a unauthorized', 'a unauthorized', 'b ok'])
  })

  test('an account that may not do this is left out, and the next one is asked', async () => {
    const no = json({ error: 'No access' }, 403)
    const dsh = start({ answers: [no, hello, no, no] })
    assert.equal((await dsh.ask()).error, undefined)
    assert.deepEqual(dsh.pool.story, ['a failed', 'b ok'])
    const { error } = await dsh.ask()
    assert.equal(error.code, 'HTTP_403')
    assert.match(error.message, /No access/)
    assert.equal(retried(dsh, error), false)
    assert.deepEqual(dsh.pool.story.slice(2), ['a failed', 'b failed'])
  })

  test('when everything is used up the error says until when', async () => {
    const dsh = start({ answers: [usageLimit(7200), usageLimit(3600)] })
    const { error } = await dsh.ask()
    assert.equal(error.code, 'RATE_LIMIT')
    const at = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.now() + 3600_000)
    assert.equal(error.message, `Every account has been tried. The next reset is ${at}.`)
    // More than DSH waits for, so it shows the message.
    assert.ok(error.failure.providerRetryAfterMs > 3500_000)
    assert.deepEqual(dsh.pool.story, ['a rate_limited', 'b rate_limited'])
  })

  test('the real pool works with it: next account, same account for a conversation, a renewed login, all used up', async () => {
    const accounts = ['a', 'b'].map(id => ({ id, provider: 'codex', name: id, from: null, paused: false }))
    const version = { a: 0, b: 0 }
    const logins = { access: async ({ id }) => ({ access: `token-${id}${version[id]}`, upstream: `chatgpt-${id}`, plan: null }), refuse: access => { version[access.slice(6, -1)] += 1 } }
    const io = { now: Date.now, fetch: async () => { throw new TypeError('no usage here') } }
    const pool = new RealPool(io, logins, () => accounts, () => 'soonest', { of: () => ({ account: null, fast: false }), keep: () => {} }, () => {})
    const dsh = start({ pool, answers: [usageLimit(), hello, hello, json({}, 401), hello, usageLimit(3600)] })
    const ask = () => dsh.ask({ sessionId: 'one' })
    const sentTo = () => dsh.sent.map(({ headers }) => headers.authorization.slice('Bearer token-'.length))
    assert.equal((await ask()).error, undefined)
    const [[first], [second]] = sentTo()
    assert.notEqual(first, second)
    await ask()
    assert.deepEqual(sentTo().slice(2), [`${second}0`])
    assert.equal((await ask()).error, undefined)
    assert.deepEqual(sentTo().slice(3), [`${second}0`, `${second}1`])
    const { error } = await ask()
    assert.equal(error.code, 'RATE_LIMIT')
    assert.ok(Math.abs(error.failure.providerRetryAfterMs - 3600_000) < 5000)
    assert.equal(dsh.sent.length, 6)
  })

  test('the pool itself can say no', async () => {
    for (const [code, expected] of [['no_account', 'MISSING_CREDENTIAL'], ['all_paused', 'MISSING_CREDENTIAL'], ['needs_login', 'INVALID_CREDENTIAL'], ['limited', 'RATE_LIMIT']]) {
      const dsh = start()
      dsh.pool.lease = async () => { throw new LeaseError(code, 'Said plainly.', code === 'limited' ? Date.now() + 60_000 : null) }
      const { error } = await dsh.ask()
      assert.equal(error.code, expected)
      assert.match(error.message, /^Said plainly\./)
      assert.equal(dsh.records.length, 0)
    }
    const dsh = start()
    dsh.pool.lease = async () => { throw new Error('token-a could not be renewed') }
    assert.equal((await dsh.ask()).error.code, 'TRANSPORT')
    const refused = start({ pool: new Pool({ codex: ['a'] }), answers: [json({}, 401), json({}, 401)] })
    assert.match((await refused.ask()).error.message, /Sign in again/)
  })

  test('what became of a request decides whether it may be sent again', async () => {
    const failed = Object.assign(new Error('x'), { code: 'ECONNREFUSED', syscall: 'connect' })
    for (const [answer, code, again, tokens] of [
      [broken('ENOTFOUND', { syscall: 'getaddrinfo' }), 'TRANSPORT', true],
      [broken('ECONNREFUSED', { errors: [failed, failed] }), 'TRANSPORT', true],
      [broken('UND_ERR_CONNECT_TIMEOUT'), 'TRANSPORT', true],
      [broken('ECONNRESET', { syscall: 'read' }), 'STREAM_CLOSED', false, null],
      [broken('EHOSTUNREACH', { syscall: 'write' }), 'STREAM_CLOSED', false, null],
      [broken('UND_ERR_SOCKET'), 'STREAM_CLOSED', false, null],
      [json({ error: { message: 'Internal' } }, 500), 'SERVER', true, null],
      [json({ error: { message: 'Busy' } }, 503, { 'retry-after': '2' }), 'SERVER', true, null],
      [() => new Response('<html>Bad gateway</html>', { status: 502 }), 'HTTP_502', false, null],
      [json({}, 504), 'HTTP_504', false, null],
      [json({ detail: 'Unsupported parameter: x' }, 400), 'INVALID_REQUEST', false, 0],
      [json({ error: { code: 'context_length_exceeded', message: 'Too long' } }, 400), 'CONTEXT_WINDOW_EXCEEDED', false, 0],
      [() => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }), 'HTTP_302', false, 0],
    ]) {
      const dsh = start({ answers: [answer] })
      const { error } = await dsh.ask()
      assert.equal(error.code, code)
      assert.equal(retried(dsh, error), again, code)
      assert.equal(dsh.sent.length, 1)
      assert.deepEqual(dsh.pool.story, ['a failed'])
      assert.deepEqual(dsh.records.map(record => record.tokens && record.tokens.total), tokens === undefined ? [] : [tokens])
    }
  })

  test('the reset is found wherever the services put it', async () => {
    const soon = Date.now() + 900_000
    for (const [body, headers = {}, status = 429] of [
      [{ detail: { type: 'usage_limit_reached', resets_in_seconds: 900 } }],
      [{ error: { type: 'usage_limit_reached', resets_at: Math.round(soon / 1000) } }],
      [{ error: 'Too many requests', retry_after: '900' }],
      [{ code: 'x', error: 'Too many requests' }, { 'retry-after': '900' }],
      [{ error: { message: 'x', resets_at: 'junk' } }, { 'retry-after-ms': '9e99', 'retry-after': new Date(soon).toUTCString() }],
      [{ error: 'You have run out of credits' }, { 'retry-after': '900' }, 403],
      [{}, { 'retry-after': '900' }, 402],
    ]) {
      const dsh = start({ pool: new Pool({ grok: ['g'] }), answers: [json(body, status, headers)] })
      await dsh.ask({}, 'quota-grok')
      assert.ok(Math.abs(dsh.pool.leases[0].outcomes[0].retryAt - soon) < 3000, JSON.stringify(body))
    }
  })

  test('no answer can make an error repeat the token', async () => {
    const { error } = await start({ answers: [json({ error: { message: 'Bad header Bearer token-a' } }, 400)] }).ask()
    assert.equal(error.message, 'Codex: Bad header Bearer …')
  })
})

describe('stopping', () => {
  const waiting = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const options = signal => ({ provider: 'quota-codex', model: 'gpt-6.2-sol', messages: [user('Hi')], signal })

  test('before, while waiting, and in the middle', async () => {
    const early = start()
    assert.equal((await early.ask({ signal: AbortSignal.abort() })).error.code, 'ABORTED')
    assert.equal(early.sent.length, 0)
    for (const answer of [waiting, sse([created], { end: false }), sse(message('Hello'), { end: false })]) {
      const dsh = start({ answers: [answer] })
      const { error } = await dsh.ask({ signal: AbortSignal.timeout(20) })
      assert.equal(error.code, 'ABORTED')
      assert.deepEqual(dsh.pool.story, ['a aborted'])
      assert.deepEqual(dsh.records.map(({ tokens }) => tokens), [null])
    }
  })

  test('while the pool looks for an account', async () => {
    const dsh = start()
    const stop = new AbortController()
    const { lease } = Pool.prototype
    dsh.pool.lease = async function (...args) {
      const found = await lease.apply(this, args)
      stop.abort('the user stopped it')
      return found
    }
    assert.equal((await dsh.ask({ signal: stop.signal })).error.code, 'ABORTED')
    assert.deepEqual(dsh.pool.story, ['a aborted'])
    assert.equal(dsh.sent.length + dsh.records.length, 0)
  })

  test('a reader that leaves ends the request', async () => {
    for (const taken of [1, 3]) {
      const dsh = start({ answers: [sse(message('Hello there'), { end: false })] })
      let count = 0
      for await (const _ of dsh.adapters.get('quota-codex').stream(options())) if (++count === taken) break
      assert.deepEqual(dsh.pool.story, ['a aborted'])
      assert.ok(dsh.sent[0].signal.aborted)
    }
    const dsh = start({ answers: [waiting] })
    const reader = dsh.adapters.get('quota-codex').stream(options())[Symbol.asyncIterator]()
    const next = reader.next()
    await sleep(5)
    assert.deepEqual(await Promise.all([assert.rejects(next, { code: 'ABORTED' }), reader.return()]), [undefined, { value: undefined, done: true }])
    assert.deepEqual(dsh.pool.story, ['a aborted'])
  })
})
