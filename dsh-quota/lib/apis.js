// @ts-check
/**
 * The API providers of DSH: listed for the page with what they cost.
 *
 * A stored provider can hold secrets, for example an Authorization header. The
 * page gets the fields of `Api` and nothing else.
 */
import { BlockList, isIP } from 'node:net'
import { quotaError } from './failure.js'
import { sourceOf } from './limits.js'
import { pricesAt } from './prices.js'

/** Quota's own providers: they are subscriptions, and the engine counts them. */
export const OWN = new Set(['quota-codex', 'quota-grok'])

const NS = 'llm-pi-ai'
const KINDS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
const KEY_HEADER = /^(authorization|(x-)?(goog-)?api-key)$/i

/**
 * @param {any} ctx - with `settings`, `credentials` and `llm`.
 * @param {import('./limits.js').Limits} limits
 */
export function apis(ctx, limits) {
  const list = async (/** @type {AbortSignal} */ signal) => {
    const spend = await limits.spend(signal).catch((error) => {
      if (!limits.hasCopy) throw error
      return limits.lastKnown()
    })
    return {
      monthStartsAt: spend.monthStartsAt,
      apis: (await Promise.all(configured(ctx).map(async ({ id, name, baseUrl, profile }) => {
        const { spentThisMonth, monthlyLimitUsd, blocked } = spend.sources.get(sourceOf(id))
          ?? { spentThisMonth: { usd: 0, partial: false }, monthlyLimitUsd: null, blocked: null }
        const models = profile.models?.length > 0 ? profile.models : await ctx.llm.listModels(id).catch(() => [])
        return {
          id, name, baseUrl, spentThisMonth, monthlyLimitUsd, blocked,
          kind: KINDS.includes(profile.api) ? profile.api : null,
          priced: await isPriced({ id, baseUrl }),
          models: models.map((/** @type {any} */ model) => ({ id: model.id, name: model.name || model.id })),
          hasKey: Object.keys(profile.headers ?? {}).some(header => KEY_HEADER.test(header))
            || (!!profile.apiKeyEnv && (await ctx.credentials.describe(profile.apiKeyEnv)).configured),
        }
        // DSH always has its own DeepSeek services, also when nobody has set them up.
      }))).filter(api => !api.id.startsWith('deepseek-') || api.hasKey || api.monthlyLimitUsd !== null || api.spentThisMonth?.usd || api.spentThisMonth?.partial),
    }
  }

  return {
    apis: (/** @type {any} */ _, /** @type {AbortSignal} */ signal) => list(signal),

    'api.limit': async (/** @type {any} */ { id, monthlyUsd }, /** @type {AbortSignal} */ signal) => {
      const provider = configured(ctx).find(provider => provider.id === id)
      if (provider === undefined) throw quotaError('invalid', 'DeepSeek Harness has no such API')
      if (monthlyUsd !== null && !await isPriced(provider)) throw quotaError('invalid', 'Quota does not know the prices of this API, so it cannot limit what it costs')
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

/** Whether a request to it has a price that can be counted: not on a plan, and not at a server or gateway of the user's own. @param {{ id: string, baseUrl: string | null }} provider */
const isPriced = async provider => billingOf(provider) === 'api' && pricesAt(provider.baseUrl)

/** @param {string | undefined} address */
function withoutSecrets(address) {
  const url = URL.parse(address ?? '')
  if (url === null) return null
  if (url.username === '' && url.password === '' && url.search === '') return address ?? null
  url.username = url.password = url.search = ''
  return url.href
}
