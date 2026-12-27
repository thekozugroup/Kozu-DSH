// One DSH with the host half in it, for each test. Everything it touches is in a temporary folder.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach } from 'node:test'
import { fileURLToPath } from 'node:url'
import { context, Credentials, llm, Settings } from './fakes.js'

export const home = mkdtempSync(join(tmpdir(), 'dsh-quota-test-'))
after(() => { rmSync(home, { recursive: true }) })

const model = (provider, id, baseUrl, more) => ({ provider, id, name: id.toUpperCase(), baseUrl, api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 1000, ...more })
globalThis.quotaTest = {
  catalogue: [
    model('openai', 'gpt', 'https://api.openai.com/v1', {
      cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0, tiers: [{ inputTokensAbove: 1000, input: 4, output: 16, cacheRead: 1, cacheWrite: 0 }] },
      thinkingLevelMap: { off: 'none', minimal: null, xhigh: 'xhigh' },
    }),
    model('anthropic', 'claude', 'https://api.anthropic.com', {
      api: 'anthropic-messages', cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      thinkingLevelMap: { off: null, max: 'max' }, compat: { forceAdaptiveThinking: true, supportsTemperature: false },
    }),
    model('deepseek', 'flash', 'https://api.deepseek.com', { cost: { input: 4, output: 4, cacheRead: 0, cacheWrite: 0 } }),
    model('openai-codex', 'gpt', 'https://chatgpt.com/backend-api', { cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } }),
    model('free', 'free', 'https://free.test/v1', { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    model('plan-a', 'both', 'https://two.test/a', { cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
    model('plan-b', 'both', 'https://two.test/b', { cost: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 } }),
  ],
}
// What DSH and build.mjs supply, and a teammate's tools.
const modules = {
  '@deepseek-ai/dsh-home-paths': `export const dshPath = () => ${JSON.stringify(home)}`,
  '@earendil-works/pi-ai/providers/all': `export const builtinProviders = () => Object.entries(Object.groupBy(quotaTest.catalogue, model => model.provider)).map(([id, models]) => ({ id, getModels: () => models }))
    const deciders = [{ type: 'classifier', id: 'decider', name: 'DECIDER', baseUrl: 'https://api.openai.com/v1/', input: ['text', 'image'], cost: { input: 0.1, output: 0, cacheRead: 0.1, cacheWrite: 0 } }]
    export const builtinModels = () => ({ getModelsOfType: type => type === 'classifier' ? deciders : [], classify: async (...args) => quotaTest.classify(...args) })`,
  './subscriptions.js': 'export const applySubscriptions = (...args) => quotaTest.applySubscriptions(...args)',
  './media.js': 'export const applyMedia = (...args) => quotaTest.applyMedia(...args)',
}
registerHooks({
  resolve: (name, from, next) => Object.hasOwn(modules, name) ? { url: `data:text/javascript,${encodeURIComponent(modules[name])}`, shortCircuit: true } : next(name, from),
})
process.env.QUOTA_CORE_PROGRAM = fileURLToPath(new URL('./fake-core.js', import.meta.url))
const { apply } = await import('../lib/index.js')

let running = []
/** @returns a started DSH and ways to use it. */
export function start({ providers = {}, stored = {}, ...services } = {}) {
  const settings = new Settings(providers)
  const credentials = new Credentials()
  for (const [ref, value] of Object.entries(stored)) credentials.stored.set(ref, value)
  const ctx = context({ settings, credentials, llm: llm(settings), ...services })
  running.push(ctx)
  apply(ctx)
  const call = (method, params = {}, { peer = { principal: { kind: 'owner' } }, signal = new AbortController().signal } = {}) => ctx.channels['/quota'](method, params, signal, peer)
  return {
    settings, credentials, ctx, call,
    value: async (method, params) => {
      const answer = await call(method, params)
      assert.equal(answer.ok, true, JSON.stringify(answer))
      return answer.value
    },
    refused: async (code, pattern, method, params) => {
      const { ok, error } = await call(method, params)
      assert.equal(ok, false)
      assert.equal(error.code, code)
      assert.match(error.message, pattern)
      assert.deepEqual(error.details, {}, 'DSH requires it')
    },
    /** One model request, as the agent loop makes it. */
    stream: async (provider, { model = 'm', usage = { inputTokens: 1, outputTokens: 2 }, signal } = {}) => {
      let sent = 0
      const chunks = []
      const source = async function* () {
        sent++
        if (usage) yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      for await (const chunk of ctx.listeners['llm/stream'].listener({ provider, model, signal }, source)) chunks.push(chunk)
      return { sent, chunks, failure: chunks.at(-1).reason.failure }
    },
  }
}

globalThis.quotaTest.reset = () => {
  Object.assign(globalThis.quotaTest, {
    applySubscriptions: async () => ({ engine: { name: 'engine' }, call: async (method, params) => ({ method, params }) }),
    applyMedia: () => {},
  })
}
globalThis.quotaTest.reset()
afterEach(async () => {
  await Promise.all(running.map(ctx => ctx.dispose()))
  running = []
  globalThis.quotaTest.reset()
  for (const name of ['journal', 'state.json', 'damaged', 'refusing', 'known-limits.json']) rmSync(join(home, name), { force: true })
})

export const write = (name, value) => { writeFileSync(join(home, name), typeof value === 'string' ? value : JSON.stringify(value)) }
export const read = name => readFileSync(join(home, name), { encoding: 'utf8', flag: 'a+' })
/** What the core was sent. */
export const sent = method => read('journal').split('\n').filter(line => line.startsWith(`${method} `)).map(line => JSON.parse(line.slice(method.length + 1)))
/** Waits for something that happens in its own time. */
export async function until(check) {
  for (const end = Date.now() + 5000; ;) {
    try {
      return await check()
    } catch (error) {
      if (Date.now() > end) throw error
      await new Promise((resolve) => { setTimeout(resolve, 20) })
    }
  }
}
