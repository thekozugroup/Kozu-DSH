// @ts-check
/**
 * The API providers of DSH: listed for the page with what they cost, and
 * imported from opencodex the way DSH's own "custom provider" card adds one
 * (CustomProviderCard.tsx in dsh-client-ui-settings-models).
 *
 * A stored provider can hold secrets, for example an Authorization header. The
 * page gets the fields of `Api` and `ApiImport` and nothing else.
 */
import { BlockList, isIP } from 'node:net'
import { quotaError } from './failure.js'
import { sourceOf } from './limits.js'
import { defined, findInOpencodex } from './opencodex.js'
import { knownModel } from './prices.js'

/** Quota's own providers: they are subscriptions, and the engine counts them. */
export const OWN = new Set(['quota-codex', 'quota-grok'])

const NS = 'llm-pi-ai'
const KINDS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
/** DSH's rule for a provider id: it also has to begin the name of a credential. */
const ROUTE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const KEY_HEADER = /^(authorization|(x-)?(goog-)?api-key)$/i

const text = (/** @type {unknown} */ error) => error instanceof Error ? error.message : String(error)
const hostOf = (/** @type {string | null} */ address) => URL.parse(address ?? '')?.host

/**
 * @param {any} ctx - with `settings`, `credentials` and `llm`.
 * @param {import('./limits.js').Limits} limits
 */
export function apis(ctx, limits) {
  const importable = async () => {
    const providers = configured(ctx)
    const found = await findInOpencodex(providers.find(({ id }) => id === 'opencodex')?.profile.models ?? [])
    const missing = await Promise.all(found.map(async ({ key, baseUrl }) => {
      const there = providers.filter(provider => hostOf(provider.baseUrl) === hostOf(baseUrl))
      if (key === null) return !there.some(provider => URL.parse(provider.baseUrl ?? '')?.href === URL.parse(baseUrl)?.href)
      const keys = await Promise.all(there.map(({ profile }) => profile.apiKeyEnv && ctx.credentials.resolve(profile.apiKeyEnv).catch(() => undefined)))
      return !keys.some(stored => stored?.value === key)
    }))
    return found.filter((_, index) => missing[index])
  }

  const list = async (/** @type {AbortSignal} */ signal) => {
    const spend = await limits.spend(signal).catch((error) => {
      if (!limits.hasCopy) throw error
      return limits.lastKnown()
    })
    return {
      monthStartsAt: spend.monthStartsAt,
      apis: await Promise.all(configured(ctx).map(async ({ id, name, baseUrl, profile }) => {
        const { spentThisMonth, monthlyLimitUsd, blocked } = spend.sources.get(sourceOf(id))
          ?? { spentThisMonth: { usd: 0, partial: false }, monthlyLimitUsd: null, blocked: null }
        const models = profile.models?.length > 0 ? profile.models : await ctx.llm.listModels(id).catch(() => [])
        return {
          id, name, baseUrl, spentThisMonth, monthlyLimitUsd, blocked,
          kind: KINDS.includes(profile.api) ? profile.api : null,
          models: models.map((/** @type {any} */ model) => ({ id: model.id, name: model.name || model.id })),
          hasKey: Object.keys(profile.headers ?? {}).some(header => KEY_HEADER.test(header))
            || (!!profile.apiKeyEnv && (await ctx.credentials.describe(profile.apiKeyEnv)).configured),
        }
      })),
      importable: (await importable()).map(({ id, name, key, baseUrl, kind }) => ({
        id, name, baseUrl, kind, from: 'opencodex',
        masked: key === null ? null : key.length < 16 ? '****' : `${key.slice(0, 4)}****${key.slice(-4)}`,
      })),
    }
  }

  /** @param {import('./opencodex.js').Found} found @param {AbortSignal} signal */
  const create = async ({ name, kind, baseUrl, key, models }, signal) => {
    const section = ctx.settings.describe({ redactSecrets: true }).find((/** @type {any} */ row) => row.ns === NS)
    if (section === undefined) throw quotaError('dsh_rejected', 'This DeepSeek Harness has no custom APIs')
    const used = new Set([
      ...OWN, ...Object.keys(section.value?.providers ?? {}),
      ...ctx.llm.listConfigurableProviders().map((/** @type {any} */ entry) => entry.provider),
      ...ctx.llm.listProviders().map((/** @type {any} */ entry) => entry.id),
    ])
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const base = ROUTE.test(slug) ? slug : 'imported'
    let route = base
    // Other parts of DSH keep keys under such names too, and storing this one would replace theirs.
    for (let number = 1; used.has(route) || (await ctx.credentials.describe(refOf(route))).configured; number++) {
      route = number === 1 ? `${base}-api` : `${base}-api-${number}`
    }
    const profile = defined({
      displayName: name, apiKeyEnv: refOf(route), api: kind, baseURL: baseUrl,
      // Without it OpenAI holds tool schemas to stricter rules than they are written for, and refuses some.
      compat: kind === 'openai-responses' ? { supportsStrictMode: true } : undefined,
      models: await Promise.all(models.map(model => described(kind, baseUrl, model))),
    })
    signal.throwIfAborted()
    const path = ['providers', route]
    try {
      await ctx.settings.mutate(NS, [{ op: 'set', path, value: profile }], section.revision)
    } catch (/** @type {any} */ error) {
      throw quotaError('dsh_rejected', error?.code === 'SETTINGS_CONFLICT' ? 'The settings of DeepSeek Harness changed at the same moment. Try again' : text(error))
    }
    try {
      // DSH sends nothing to an OpenAI-compatible server without a key, also when the server wants none.
      await ctx.credentials.set(refOf(route), key ?? 'unused')
    } catch (error) {
      await ctx.settings.mutate(NS, [{ op: 'unset', path }]).catch((/** @type {unknown} */ second) => {
        throw quotaError('dsh_rejected', `${name} was added without its key: ${text(error)}. Removing it failed too: ${text(second)}`)
      })
      throw quotaError('dsh_rejected', `DeepSeek Harness could not store the key: ${text(error)}`)
    }
  }

  return {
    apis: (/** @type {any} */ _, /** @type {AbortSignal} */ signal) => list(signal),

    'api.import': async (/** @type {any} */ params, /** @type {AbortSignal} */ signal) => {
      const found = (await importable()).find(({ id }) => id === params.id)
      if (found === undefined) throw quotaError('invalid', 'This API is no longer in opencodex, or DeepSeek Harness already has it')
      // DSH keeps headers readable in its settings, and they can hold secrets.
      if (found.headers.length > 0) {
        throw quotaError('invalid', `opencodex sends ${found.name} the custom headers ${found.headers.join(', ')}, which DeepSeek Harness cannot store safely. Nothing was imported`)
      }
      await create(found, signal).catch((error) => {
        // Whoever refuses a key can repeat it.
        if (found.key !== null && error instanceof Error) error.message = error.message.replaceAll(found.key, '…')
        throw error
      })
      return list(signal)
    },

    'api.limit': async (/** @type {any} */ { id, monthlyUsd }, /** @type {AbortSignal} */ signal) => {
      if (!configured(ctx).some(provider => provider.id === id)) throw quotaError('invalid', 'DeepSeek Harness has no such API')
      await limits.set(id, monthlyUsd, signal)
      return list(signal)
    },
  }
}

/**
 * Every model provider set up in DSH, except Quota's own.
 * `profile` can hold secrets: take single fields from it.
 * @param {{ settings: any, llm: any }} services
 */
export function configured({ settings, llm }) {
  const values = new Map(settings.describe({ redactSecrets: true }).map((/** @type {any} */ row) => [row.ns, row.value]))
  const directory = new Map(llm.listConfigurableProviders().map((/** @type {any} */ entry) => [entry.provider, entry]))
  const running = new Map(llm.listProviders().map((/** @type {any} */ entry) => [entry.id, entry.name]))
  return [...new Set([...running.keys(), ...Object.keys(values.get(NS)?.providers ?? {})])].filter(id => !OWN.has(id)).map((id) => {
    const { settingsNs = NS, settingsPath = ['providers', id], displayName, defaultBaseURL } = directory.get(id) ?? {}
    const profile = settingsPath.reduce((/** @type {any} */ value, /** @type {string} */ key) => value?.[key], values.get(settingsNs)) ?? {}
    return {
      id: /** @type {string} */ (id),
      name: /** @type {string} */ (profile.displayName || displayName || running.get(id) || id),
      baseUrl: withoutSecrets(profile.baseURL ?? defaultBaseURL ?? (id === 'deepseek-official' ? DEEPSEEK : undefined)),
      profile,
    }
  })
}

/** The only provider of DSH that does not tell its address. */
const DEEPSEEK = 'https://api.deepseek.com'

/** DSH's providers that work with a plan only, and the addresses where plans are served, for one that was added by hand. */
const PLANS = new Set(['openai-codex', 'github-copilot', 'kimi-coding', 'opencode-go'])
const PLAN_ADDRESS = /^https:\/\/(chatgpt\.com\/|([^/]+\.)?githubcopilot\.com(\/|$)|token-plan[^/]*\/|coding(-intl)?\.dashscope\.|opencode\.ai\/zen\/go(\/|$)|[^/]+\/(api\/)?coding(\/|$))/

const PRIVATE = new BlockList()
for (const [address, bits] of /** @type {const} */ ([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
])) PRIVATE.addSubnet(address, bits)
for (const [address, bits] of /** @type {const} */ ([['::1', 128], ['fc00::', 7], ['fe80::', 10]])) PRIVATE.addSubnet(address, bits, 'ipv6')

/**
 * Who is paid for a request: the provider by the request ("api"), a plan ("subscription"), or nobody that Quota knows of ("other").
 * @param {{ id: string, baseUrl: string | null }} provider
 * @returns {import('../client/types.ts').SourceKind}
 */
export function billingOf({ id, baseUrl }) {
  // Covered by the sign-in to DeepSeek, not by a key.
  if (id === 'deepseek-account') return 'other'
  const host = URL.parse(baseUrl ?? '')?.hostname.replace(/^\[|\]$/g, '')
  const version = isIP(host ?? '')
  const local = host !== undefined && (version === 0
    ? !host.includes('.') || /\.(localhost|local|lan|home|internal|home\.arpa|ts\.net)$/.test(host)
    : PRIVATE.check(host, version === 6 ? 'ipv6' : 'ipv4'))
  return local ? 'other' : PLANS.has(id) || PLAN_ADDRESS.test(baseUrl ?? '') ? 'subscription' : 'api'
}

/**
 * A model as DSH's settings describe it: what is given, completed from DSH's own catalogue.
 * @param {string} kind
 * @param {string} baseUrl
 * @param {any} given
 */
async function described(kind, baseUrl, given) {
  const known = await knownModel({ baseUrl, model: given.id })
  const native = known?.api === kind ? known : undefined
  const reasoningEfforts = native === undefined ? given.reasoningEfforts : effortsOf(native)
  // Claude models with these levels refuse a thinking budget, which is what DSH sends unless told.
  const adaptive = native?.compat?.forceAdaptiveThinking
    ?? (native === undefined && hostOf(baseUrl) === 'api.anthropic.com' && (reasoningEfforts?.xhigh ?? reasoningEfforts?.max) !== undefined)
  return defined({
    name: known?.name, contextWindow: known?.contextWindow, input: known?.input, ...given, reasoningEfforts,
    compat: kind === 'anthropic-messages' && adaptive ? { forceAdaptiveThinking: true, supportsTemperature: native?.compat.supportsTemperature ?? native !== undefined } : undefined,
  })
}

/** The catalogue lists only the levels that differ from the usual; null is a level the model lacks. @param {any} model */
function effortsOf({ reasoning, thinkingLevelMap = {} }) {
  if (!reasoning) return undefined
  const usual = { off: null, low: 'low', medium: 'medium', high: 'high' }
  const own = Object.fromEntries(Object.entries(thinkingLevelMap).filter(([, value]) => value !== null))
  const missing = Object.keys(thinkingLevelMap).filter(level => thinkingLevelMap[level] === null)
  return Object.fromEntries(Object.entries({ ...usual, ...own }).filter(([level]) => !missing.includes(level)))
}

const refOf = (/** @type {string} */ route) => `${route.toUpperCase().replaceAll('-', '_')}_API_KEY`

/** @param {string | undefined} address */
function withoutSecrets(address) {
  const url = URL.parse(address ?? '')
  if (url === null) return null
  if (url.username === '' && url.password === '' && url.search === '') return address ?? null
  url.username = url.password = url.search = ''
  return url.href
}
