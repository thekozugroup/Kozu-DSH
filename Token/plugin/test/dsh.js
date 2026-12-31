// A real DeepSeek Harness in this process, with a model that follows a script: no server, no window and no network.
//
// It needs DSH's packages. The app keeps them in an archive that only its own Node can read:
//   ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --test test/host*.test.js
// Elsewhere, DSH_PACKAGES names the folder node_modules/@deepseek-ai of an installed DSH.
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { pathToFileURL } from 'node:url'

const packages = process.env.DSH_PACKAGES
  ?? (process.versions.electron && join(process.resourcesPath ?? join(process.execPath, '../../Resources'), 'app.asar/dsh/node_modules/@deepseek-ai'))
export const missing = packages ? false : 'the packages of DeepSeek Harness (see test/dsh.js)'

export const folder = mkdtempSync(join(tmpdir(), 'dsh-token-test-'))
after(() => { rmSync(folder, { recursive: true, force: true }) })
process.env.DSH_HOME = join(folder, 'home')

if (packages) {
  const inside = pathToFileURL(join(packages, 'dsh-tools/lib/index.js')).href
  registerHooks({
    // What the plugin and the tests import from DSH comes from there, as it does in the app.
    resolve: (name, from, next) => next(name, name.startsWith('@deepseek-ai/') && !String(from.parentURL).includes('/node_modules/') ? { ...from, parentURL: inside } : from),
  })
}

/** A plugin of DSH. */
export const load = async name => { const module = await import(`@deepseek-ai/dsh-${name}`); return module.default ?? module }

/** What a model answers: calls of tools as `[id, name, arguments]`, or a text. */
export const calls = (...list) => [
  ...list.flatMap(([id, name, args = {}], index) => [
    { type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } },
  ]),
  { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }, { type: 'finish', reason: { kind: 'tool-calls' } },
]
export const says = text => [
  { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }, { type: 'finish', reason: { kind: 'stop' } },
]
export const text = value => [{ type: 'text', text: value }]
export const plain = blocks => blocks.map(block => block.text ?? `<${block.type}>`).join('')

/** A setting as DSH hands it to a plugin. */
export const setting = value => ({ value, get() { return this.value } })

/** The tools at the start of a request. Others that joined later are announced within the conversation. */
export const front = request => request.tools.filter(({ deferLoading }) => !deferLoading).map(({ name }) => name)

const running = []
after(async () => { for (const ctx of running) await ctx.fiber.dispose() })

/**
 * One DSH with one session.
 * @param script - the answers of the model, in order.
 * @param options.tools - name -> what the tool returns: a text, or a function of its arguments that returns a text, blocks, or `{ value, text }`.
 * @param options.before, options.later - more plugins, which load before and after this one. DSH's own rule for long results is always there first.
 * @param options.abilities - what the service of the model can do. By default that of deepseek-flash.
 * @param options.programs - whether the model has one tool that runs its programs, and these call the others (PTC mode).
 */
export async function start(script, {
  tools = {}, config = {}, store = true, before, later, abilities = { systemPromptUpdate: 'in-history', toolUpdate: 'addition-only' }, plugin = true, persona = {}, programs = false,
} = {}) {
  const [{ Context }, { LlmAdapter, createUserMessage }, { isAppendSurfaceEvent }, { defineTool }] = await Promise.all(
    ['cordis', 'dsh-llm', 'dsh-session', 'dsh-tools'].map(name => import(`@deepseek-ai/${name}`)))
  const ctx = new Context()
  running.push(ctx)
  for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection']) await ctx.plugin(await load(name))
  await ctx.plugin(await load('system-prompt'), { personaPrefix: 'You are a coding agent.', personaSuffix: '', ...persona })
  for (const name of ['tools', ...programs ? [] : ['tool-registry-native'], 'agent', 'token-meter']) await ctx.plugin(await load(name))
  if (programs) {
    for (const name of ['fs-local', 'subprocess-local', 'sandbox-local', 'working-directory']) await ctx.plugin(await load(name))
    await ctx.plugin(await load('sandbox-policy'), { mode: 'danger-full-access', workspaceRoot: folder })
    for (const name of ['ptc-runtime-node', 'tool-registry-ptc']) await ctx.plugin(await load(name), {})
  }
  if (store === true) await ctx.plugin(await load('spill-local'), { root: join(folder, 'spill'), cleanupPeriodDays: 0 })
  else if (store) await ctx.plugin(store)
  await ctx.plugin(await load('spill-policy'), { maxInlineTokens: 12_500 })
  if (before) await ctx.plugin({ name: 'before', apply: before })
  const settings = Object.fromEntries(Object.entries({ shortenResults: true, shortAnswers: false, lessCode: false, ...config }).map(([key, value]) => [key, setting(value)]))
  let fiber
  if (plugin) {
    const { apply, inject, name } = await import('../lib/index.js')
    fiber = await ctx.plugin({ name, inject, apply: scope => { apply(scope, settings) } })
  }
  if (later) await ctx.plugin({ name: 'later', apply: later })
  await ctx.plugin(await load('agent-loop'), {})

  const add = (name, answer, more = {}) => ctx.tools.register({ ...defineTool({
    name, description: name, parameters: { command: { type: 'string' }, path: { type: 'string' } },
    output: { schema: { type: 'json' }, render: (_args, value) => value.blocks ?? text(value.text) },
    async execute(args, run) {
      const result = typeof answer === 'function' ? await answer(args, run) : answer
      return typeof result === 'string' ? { text: result } : Array.isArray(result) ? { blocks: result } : { ...result.value, text: result.text }
    },
  }), ...more })
  for (const [name, answer] of Object.entries(tools)) add(name, answer)

  const requests = []
  class Model extends LlmAdapter {
    resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model, ...abilities }) }
    async * stream(options) {
      requests.push(JSON.parse(JSON.stringify({ messages: options.messages, tools: options.tools })))
      const answer = script.shift()
      if (answer === undefined) throw new Error('the script of the model has ended')
      yield * typeof answer === 'function' ? await answer(options) : answer
    }
  }
  ctx.llm.registerAdapter(['test'], new Model())
  const { agent } = await ctx.agents.create({ sessionId: `s-${Math.random().toString(36).slice(2)}`, agentOptions: { provider: 'test', model: 'model' }, meta: { cwd: folder } })
  const events = () => agent.session.snapshotEvents()
  const say = (value) => { agent.followup(createUserMessage({ content: text(value), source: { kind: 'user' } })) }
  return {
    ctx, agent, requests, events, settings, fiber, add, say,
    /** What the plugin wrote into the log of DSH. */
    warnings: () => ctx.logger.buffer.map(({ args }) => String(args[0])).filter(line => line.startsWith('token: ')),
    /** Changes settings as DSH does it: only listeners of the plugin's own context hear of it. */
    change: (values) => {
      for (const [name, value] of Object.entries(values)) settings[name].value = value
      const own = Object.create(fiber.ctx)
      own[Context.filter] = owner => owner.fiber === fiber
      fiber.ctx.emit(own, 'loader/volatile-update', Object.keys(values).map(name => [name]))
    },
    /** Sends a message and waits until the agent has done everything. */
    send: async (value) => { say(value); await agent.whenIdle() },
    /** The result of a call as the model reads it in one of its requests. */
    read: (request, id) => plain(requests[request].messages.find(({ role, toolCallId }) => role === 'tool' && toolCallId === id).content),
    /** The same result as the chat shows it. */
    chat: id => plain(events().find(event => event.type === 'tool/result' && isAppendSurfaceEvent(event) && event.data.message.toolCallId === id).data.message.content),
    /** Whether every request begins with all of the one before it, so that the service has it in its cache. */
    keepsCache: () => requests.slice(1).every((request, index) => JSON.stringify(front(request)) === JSON.stringify(front(requests[index]))
      && JSON.stringify(request.messages.slice(0, requests[index].messages.length)) === JSON.stringify(requests[index].messages)),
  }
}
