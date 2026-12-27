// The parts of DSH the host half touches, reduced to what it relies on.

const rejection = (code, message, more) => Object.assign(new Error(message), { code, ...more })

export class Settings {
  revision = 4
  /** Runs once, before the next write: another window was faster. */
  race = undefined
  writes = []
  constructor(providers) { this.providers = providers }
  describe() {
    return [{ ns: 'llm-deepseek', revision: 0, value: {} }, { ns: 'llm-pi-ai', revision: this.revision, value: { providers: structuredClone(this.providers) } }]
  }
  async mutate(ns, ops, expected) {
    this.race?.()
    this.race = undefined
    if (expected !== undefined && expected !== this.revision) {
      throw rejection('SETTINGS_CONFLICT', 'changed since it was read', { expected, actual: this.revision })
    }
    for (const { op, path, value } of ops) {
      if (op === 'set') this.providers[path[1]] = structuredClone(value)
      else delete this.providers[path[1]]
    }
    this.revision++
    this.writes.push({ ns, ops, expected })
  }
}

export class Credentials {
  stored = new Map()
  broken = false
  async describe(ref) { return { configured: this.stored.has(ref), writable: true } }
  async resolve(ref) { return this.stored.has(ref) ? { value: this.stored.get(ref), source: 'file' } : undefined }
  async set(ref, value) {
    if (this.broken) throw new Error(`disk full while writing ${value}`)
    this.stored.set(ref, value)
  }
}

export function llm(settings) {
  return {
    listConfigurableProviders: () => ['openai', ...Object.keys(settings.providers)].map(provider => ({
      provider, displayName: provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider],
      ...provider === 'openai' ? { displayName: 'OpenAI', defaultBaseURL: 'https://api.openai.com/v1' } : {},
    })),
    listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }, { id: 'deepseek-official', name: 'DeepSeek API' }, { id: 'quota-codex', name: 'Codex' }],
    listModels: async (id) => {
      if (id !== 'openai') throw new Error('unknown')
      return [{ provider: id, id: 'gpt', name: 'GPT' }]
    },
  }
}

/** A DSH context that starts every plugin at once. */
export function context(services) {
  const disposers = []
  const ctx = {
    ...services,
    warnings: [],
    listeners: {},
    channels: {},
    plugins: [],
    logger: { warn: (text) => { ctx.warnings.push(text) } },
    get: name => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (start) => { disposers.push(start()) },
    on: (name, listener, options) => { ctx.listeners[name] = { listener, options } },
    inject: (names, callback) => { if (names.every(name => ctx[name] != null)) callback(ctx) },
    // Like DSH: a plugin that needs a service that is missing never starts, and one that fails, fails alone.
    plugin: (plugin) => {
      ctx.plugins.push(plugin)
      if ((plugin.inject ?? []).every(name => ctx[name] != null)) ctx.started = Promise.resolve(plugin.apply(ctx)).catch((error) => { ctx.failures.push(error) })
    },
    failures: [],
    dispose: () => Promise.all(disposers.map(dispose => dispose())),
  }
  if (services.connection !== null) ctx.connection = { rpc: { handle: (channel, handler) => { ctx.channels[channel] = handler } } }
  return ctx
}
