// @ts-check
/**
 * This Host's AI providers, as its devices use them.
 *
 * A device learns the name, the models and the settings of each provider, but
 * not its key: every request comes back here, and only then address and key are
 * added. The user can decide that a device should keep working without this
 * computer. Only such a device gets the keys as well.
 */
import { remoteError } from './failure.js'
import { pause } from './time.js'

/** The DSH plugins whose providers a device can repeat from their settings, and how the device calls them. */
const ADAPTERS = new Map([
  ['@deepseek-ai/dsh-llm-pi-ai', 'general'],
  ['@deepseek-ai/dsh-llm-pi-ai/provider', 'general'],
  ['@deepseek-ai/dsh-llm-deepseek-api-key', 'deepseek'],
])
const DEEPSEEK_ADDRESS = 'https://api.deepseek.com/anthropic'
/**
 * Providers whose models are not all at the address that DSH names for the
 * provider: requests with these paths go elsewhere. DSH knows the address of
 * each model, but does not tell it to plugins.
 */
export const SCATTERED = new Map(/** @type {[string, { address?: string, others: [string, string][] }][]} */ ([
  ['fireworks', { others: [['/chat/completions', 'https://api.fireworks.ai/inference/v1']] }],
  ['opencode', scatteredBelow('https://opencode.ai/inference')],
  ['opencode-go', scatteredBelow('https://opencode.ai/inference/go')],
  ['openrouter', { others: [['/v1/messages', 'https://openrouter.ai/api']] }],
]))
const ACCOUNT = 'deepseek-account'
/** Settings that say where a provider is and what lets one in. */
const PRIVATE = new Set(['apiKeyEnv', 'baseURL', 'headers'])
/** Everything that can change a provider, its models or its key. */
const NEWS = [
  'llm/adapters-updated', 'llm/models-updated', 'settings/document-updated', 'credentials/reference-updated',
  'credentials/record-updated', 'app-boot/config-reload',
]
const SETTLE_MS = 300
const SEND_MS = 20_000
/** After a device did not take over the providers. */
const AGAIN_MS = 10_000
/** How long a provider that is not there may still be loading. */
const LOADING_MS = 10_000
/** A device needs about two seconds to take over a new provider. */
const PATIENCE_MS = 8000

/**
 * @typedef {import('./hub.js').RemoteDevice} RemoteDevice
 * @typedef {import('./hub.js').Upstream} Upstream
 * @typedef {{ provider: string, model: string, reasoningEffort?: string }} Selection
 * @typedef {{ id: string, adapter: string, entry: any, profile: Record<string, any>, upstream: Upstream }} Provider
 */

export class Models {
  /** What each connected device was told last. @type {Map<string, string>} */
  #sent = new Map()
  /** @type {Promise<void>} */
  #sending = Promise.resolve()
  /** @type {NodeJS.Timeout | undefined} */
  #soon
  /** @type {NodeJS.Timeout | undefined} */
  #again
  #started = false
  /** Devices whose user knows that they cannot use the model chosen here. @type {Set<string>} */
  #told = new Set()
  /** What the UI says about the providers of this Host. @type {{ name: string, shared: boolean, local: boolean }[]} */
  providers = []

  /**
   * @param {object} options
   * @param {any} options.ctx - the DSH services `llm`, `settings`, `configEditor`, `credentials` and `agentDefaultModel`.
   * @param {() => Iterable<RemoteDevice>} options.devices
   * @param {(deviceId: string) => boolean} options.trusted - whether the user lets this device keep the keys.
   * @param {(deviceId: string, keys: 'sent' | 'stored' | undefined) => void} options.holding - whether the keys are on a device: maybe, for sure, or not.
   * @param {(message: string) => void} options.log
   * @param {(text: string) => void} options.notice - tells the person.
   * @param {() => void} options.changed - `providers` is new.
   */
  constructor({ ctx, devices, trusted, holding, log, notice, changed }) {
    this.ctx = ctx
    this.devices = devices
    this.trusted = trusted
    this.holding = holding
    this.log = log
    this.notice = notice
    this.changed = changed
    for (const event of NEWS) ctx.on(event, () => { this.refresh() })
  }

  /** This Host has all of its providers from now on. */
  start() {
    this.#started = true
    this.refresh()
  }

  /** Tell every device what it does not know yet. Changes come in groups, so this waits a moment. */
  refresh() {
    if (!this.#started) return
    clearTimeout(this.#soon)
    this.#soon = setTimeout(() => {
      this.#sending = this.#sending.then(() => this.#send()).catch((error) => {
        this.log(`cannot share the AI providers: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, SETTLE_MS)
    this.#soon.unref()
  }

  /**
   * A device came, went, or changed.
   * @param {RemoteDevice} device
   */
  update(device) {
    if (!device.linked) this.#sent.delete(device.id)
    else if (!this.#sent.has(device.id)) this.refresh()
  }

  /**
   * A device is no longer paired. If it comes back, it knows nothing.
   * @param {string} deviceId
   */
  forget(deviceId) {
    this.#sent.delete(deviceId)
  }

  stop() {
    this.#started = false
    clearTimeout(this.#soon)
    clearTimeout(this.#again)
  }

  /**
   * Where one provider is and what lets a request in.
   * @param {string} id
   * @returns {Promise<Upstream>}
   */
  async upstream(id) {
    const patience = AbortSignal.timeout(LOADING_MS)
    for (;;) {
      const found = (await this.#collect()).find(provider => provider.id === id)
      if (found !== undefined) return found.upstream
      // This ends the session that asks. One that waited for this Host to start
      // asks at once, maybe before the provider is loaded.
      const isLoaded = this.ctx.llm.listProviders().some((/** @type {{ id: string }} */ provider) => provider.id === id)
      if (isLoaded || patience.aborted) throw remoteError('dshRemote/provider', `The main computer no longer offers the AI provider ${id}. Choose another model`)
      await pause(500, patience)
    }
  }

  /**
   * Give a new session the model this Host would give it.
   * @param {RemoteDevice | import('./device.js').Device} device
   * @param {string} sessionId
   * @param {AbortSignal} signal
   */
  async choose(device, sessionId, signal) {
    const wanted = this.ctx.agentDefaultModel.currentSelection()
    const selection = await this.#selection(wanted)
    const request = { sessionId, ...selection }
    const patience = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)])
    for (;;) {
      const result = await device.call('session/selectModel', { args: { request } }, signal)
      if (result.ok) {
        const about = JSON.stringify([device.id, wanted.provider])
        if (selection !== wanted && !this.#told.has(about)) {
          this.#told.add(about)
          this.notice(`${device.info.name} cannot use ${this.#nameOf(wanted.provider)}, which works only on this Mac. New sessions there start with ${selection.model} of ${this.#nameOf(selection.provider)}.`)
        }
        return
      }
      if (result.error.code !== 'session/model-unavailable' || patience.aborted) {
        throw new Error(`${device.info.name} cannot use ${request.model} of ${request.provider}: ${result.error.message}`)
      }
      await pause(400, patience)
    }
  }

  /** @param {string} provider */
  #nameOf(provider) {
    return this.ctx.llm.listProviders().find((/** @type {{ id: string }} */ { id }) => id === provider)?.name ?? provider
  }

  /**
   * The model this Host gives a new session, or one a device can use as well
   * if its provider cannot be shared.
   * @param {Selection} wanted
   * @returns {Promise<Selection>}
   */
  async #selection(wanted) {
    const shared = (await this.#collect()).map(provider => provider.id)
    if (shared.includes(wanted.provider)) return wanted
    for (const provider of shared) {
      const [first] = await this.ctx.llm.listModels(provider)
      if (first !== undefined) return { provider, model: first.id }
    }
    throw new Error('no AI provider of this computer works on other devices')
  }

  /**
   * DSH starts the next session with the model chosen last, wherever that was.
   * @param {Selection} selection
   */
  chosen({ provider, model, reasoningEffort }) {
    this.ctx.agentDefaultModel.saveSelection({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
      .catch((/** @type {unknown} */ error) => { this.log(`cannot save the default model: ${String(error)}`) })
  }

  async #send() {
    const providers = await this.#collect()
    const known = new Map(this.ctx.llm.listConfigurableProviders().map((/** @type {any} */ entry) => [entry.provider, entry]))
    this.providers = (await Promise.all(this.ctx.llm.listProviders().map(async (/** @type {{ id: string, name: string }} */ { id, name }) => {
      const shared = providers.find(provider => provider.id === id)
      if (shared !== undefined) return [{ name, shared: true, local: onThisComputer(shared.upstream.baseUrl) }]
      return await this.#staysHere(id, known.get(id)) ? [{ name, shared: false, local: false }] : []
    }))).flat()
    this.changed()
    await Promise.all(providers.filter(provider => provider.adapter === 'deepseek').map(provider => this.#listed(provider)))
    await Promise.all([...this.devices()].map(async (device) => {
      if (!device.linked) return
      const trusted = this.trusted(device.id)
      const models = { providers: providers.map(provider => described(provider, trusted)) }
      const text = JSON.stringify(models)
      if (this.#sent.get(device.id) === text) return
      try {
        // Noted before they leave: an answer that gets lost must not look like no keys.
        if (trusted) this.holding(device.id, 'sent')
        await device.ask({ op: 'setModels', models }, AbortSignal.timeout(SEND_MS))
        this.#sent.set(device.id, text)
        this.holding(device.id, trusted ? 'stored' : undefined)
      } catch (error) {
        this.#sent.delete(device.id)
        this.log(`${device.info.name} did not take over the AI providers: ${error instanceof Error ? error.message : String(error)}`)
        clearTimeout(this.#again)
        this.#again = setTimeout(() => { this.refresh() }, AGAIN_MS)
        this.#again.unref()
      }
    }))
  }

  /**
   * DeepSeek's own list of models is read from its address, which a device does
   * not have. So it gets the models this Host found.
   * @param {Provider} provider
   */
  async #listed(provider) {
    const { llm } = this.ctx
    try {
      const models = await llm.listModels(provider.id)
      if (models.length === 0) return
      provider.profile = { ...provider.profile, models: await Promise.all(models.map(async (/** @type {{ id: string }} */ { id }) => {
        const { name, description, inputModalities, context, defaultMaxTokens, systemPromptUpdate, toolUpdate } = await llm.resolveModelInfo(provider.id, id)
        // Written as JSON, so what is undefined stays out.
        return { id, name, description, inputModalities, contextWindow: context?.contextWindow, maxTokens: defaultMaxTokens, systemPromptUpdate, toolUpdate }
      })) }
    } catch (error) {
      this.log(`cannot list the models of ${provider.id}, so devices use the ones they know: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Whether a provider works, but only on this computer: the user signed in to
   * it here, or another plugin serves it from within this Host.
   * @param {string} id
   * @param {any} entry nothing for a provider of another plugin.
   */
  async #staysHere(id, entry) {
    if (id !== ACCOUNT && entry === undefined) return true
    if (id !== ACCOUNT && entry.nativeAuth === undefined) return false
    const record = await this.ctx.credentials.readRecord(id === ACCOUNT ? 'deepseek-account-platform/default' : `llm-pi-ai/${id}`)
    return record !== undefined && record.kind !== 'api-key'
  }

  /** @returns {Promise<Provider[]>} every provider that works here and that a device can repeat, in DSH's order. */
  async #collect() {
    const { llm, settings, configEditor } = this.ctx
    const sections = new Map(settings.describe().map((/** @type {any} */ section) => [section.ns, section.value]))
    const plugins = new Map(configEditor.entries().map((/** @type {any} */ { options }) => [options.id, options.name]))
    const known = new Map(llm.listConfigurableProviders().map((/** @type {any} */ entry) => [entry.provider, entry]))
    const providers = []
    for (const { id } of llm.listProviders()) {
      const entry = known.get(id)
      const adapter = ADAPTERS.get(plugins.get(entry?.settingsNs))
      if (adapter === undefined || entry.error !== undefined) continue
      const profile = entry.settingsPath.reduce((/** @type {any} */ value, /** @type {string} */ key) => value?.[key], sections.get(entry.settingsNs)) ?? {}
      const upstream = await this.#reach(id, adapter, entry, profile)
      if (upstream !== undefined) providers.push({ id, adapter, entry, profile, upstream })
    }
    return providers
  }

  /**
   * @param {string} id
   * @param {string} adapter
   * @param {any} entry
   * @param {Record<string, any>} profile
   * @returns {Promise<Upstream | undefined>} nothing for a provider that needs a sign-in, or whose address depends on more than its settings.
   */
  async #reach(id, adapter, entry, profile) {
    if (entry.baseURLEnv !== undefined) return undefined
    // An address in the settings counts for every model.
    const scattered = profile.baseURL ? undefined : SCATTERED.get(id)
    const address = adapter === 'deepseek' ? process.env.DEEPSEEK_BASE_URL || DEEPSEEK_ADDRESS : entry.defaultBaseURL ?? scattered?.address
    const baseUrl = profile.baseURL || address
    // DSH ignores spaces and line breaks around a key. In a header they are an error.
    const key = (await this.#key(id, entry, profile))?.trim() || undefined
    /** @type {[string, string][]} */
    const headers = Object.entries(profile.headers ?? {}).map(([name, value]) => [name, String(value).trim()])
    if (!isAddress(baseUrl) || (key === undefined && headers.length === 0)) return undefined
    return { baseUrl, ...(scattered === undefined ? {} : { others: scattered.others }), ...(key === undefined ? {} : { key }), headers }
  }

  /**
   * @param {string} id
   * @param {any} entry
   * @param {Record<string, any>} profile
   * @returns {Promise<string | undefined>}
   */
  async #key(id, entry, profile) {
    const { credentials } = this.ctx
    if (profile.apiKeyEnv) return (await credentials.resolve(profile.apiKeyEnv))?.value
    if (entry.nativeAuth === undefined) return undefined
    const record = await credentials.readRecord(`llm-pi-ai/${id}`)
    if (record !== undefined) return record.kind === 'api-key' ? record.key : undefined
    for (const name of entry.nativeAuth.env) {
      // The others are not keys, or go into a header of their own.
      const key = name.endsWith('_API_KEY') ? (await credentials.resolve(name))?.value : undefined
      if (key !== undefined) return key
    }
    return undefined
  }
}

/**
 * @param {string} root
 * @returns {{ address: string, others: [string, string][] }}
 */
function scatteredBelow(root) {
  return { address: `${root}/openai/v1`, others: [['/v1/messages', `${root}/anthropic`], ['/models', `${root}/google/v1beta`]] }
}

/**
 * What a device is told about a provider.
 *
 * With the keys, it goes to a provider on the internet by itself. One that runs
 * on this computer, or in the network around it, it still reaches through here.
 * Only while this computer is away does it look whether a provider answers at
 * the same address on its own side.
 * @param {Provider} provider
 * @param {boolean} trusted
 */
function described({ id, adapter, profile, upstream }, trusted) {
  return {
    id, adapter,
    route: trusted && !isNearby(upstream.baseUrl) ? 'direct' : 'parent',
    ...(trusted ? { upstream } : {}),
    host: new URL(upstream.baseUrl).host,
    profile: Object.fromEntries(Object.entries(profile).filter(([name]) => !PRIVATE.has(name))),
  }
}

/** @param {unknown} address */
function isAddress(address) {
  // "localhost:1234" is a URL as well, with "localhost:" as its protocol.
  return typeof address === 'string' && URL.canParse(address) && /^https?:$/.test(new URL(address).protocol)
}

/** @param {string} address */
export function onThisComputer(address) {
  const { hostname } = new URL(address)
  return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127(\.\d+){3}$/.test(hostname) || hostname === '[::1]' || hostname === '0.0.0.0'
}

/**
 * Whether an address is another machine, or none, for a device that is in
 * another network.
 * @param {string} address
 */
export function isNearby(address) {
  const { hostname } = new URL(address)
  if (hostname.startsWith('[')) return /^\[(::1\]|f[cd]|fe[89ab])/.test(hostname)
  if (/^\d+(\.\d+){3}$/.test(hostname)) {
    const [first = 0, second = 0] = hostname.split('.').map(Number)
    return first === 0 || first === 10 || first === 127 || (first === 100 && second >= 64 && second < 128)
      || (first === 169 && second === 254) || (first === 172 && second >= 16 && second < 32) || (first === 192 && second === 168)
  }
  return !hostname.includes('.') || /\.(localhost|local|lan|internal|home\.arpa|ts\.net)$/.test(hostname)
}
