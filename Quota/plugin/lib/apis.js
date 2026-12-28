// @ts-check
/**
 * The API providers of DSH: listed for the page with what they cost.
 *
 * A stored provider can hold secrets, for example an Authorization header. The
 * page gets the fields of `Api` and nothing else.
 */
import { BlockList, isIP } from 'node:net'
import { quotaError } from './failure.js'
import { keyLimits } from './keys.js'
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
      apis: (await Promise.all(configured(ctx).map(async (provider) => {
        const { id, name, baseUrl, profile } = provider
        const { spentThisMonth, monthlyLimitUsd, blocked } = spend.sources.get(sourceOf(id))
          ?? { spentThisMonth: { usd: 0, partial: false }, monthlyLimitUsd: null, blocked: null }
        const models = profile.models?.length > 0 ? profile.models : await ctx.llm.listModels(id).catch(() => [])
        return {
          id, name, baseUrl, spentThisMonth, monthlyLimitUsd, blocked,
          kind: KINDS.includes(profile.api) ? profile.api : null,
          plan: await payerOf(ctx, provider) === 'subscription',
          priced: await isPriced(ctx, provider),
          keyLimits: await keyLimits(baseUrl, () => keyOf(ctx, provider), signal),
          models: models.map((/** @type {any} */ model) => ({ id: model.id, name: model.name || model.id })),
          hasKey: Object.keys(profile.headers ?? {}).some(header => KEY_HEADER.test(header))
            || (!!profile.apiKeyEnv && (await ctx.credentials.describe(profile.apiKeyEnv)).configured)
            || await signedIn(ctx, id) !== undefined,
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
      if (monthlyUsd !== null && !await isPriced(ctx, provider)) throw quotaError('invalid', 'Quota does not know the prices of this API, so it cannot limit what it costs')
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
      name: /** @type {string} */ (profile.displayName || NAMES.get(id) || displayName || running.get(id) || id),
      baseUrl: withoutSecrets(profile.baseURL ?? defaultBaseURL ?? (id === 'deepseek-official' ? DEEPSEEK : undefined)),
      profile,
    }
  })
}

/** The plans the page offers to add. DSH calls them by their ids. */
const NAMES = new Map([['kimi-coding', 'Kimi'], ['zai', 'GLM'], ['minimax', 'MiniMax'], ['qwen-token-plan-individual', 'Qwen'], ['github-copilot', 'GitHub Copilot']])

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

/** What DSH keeps for a provider the user signed in to there. DSH refuses to look for some ids. @param {any} ctx @param {string} id */
const signedIn = async ({ credentials }, id) => {
  try {
    return await credentials.readRecord(`llm-pi-ai/${id}`)
  } catch {
    return undefined
  }
}

/** The key DSH uses for a provider, if there is one that works now. @param {any} ctx @param {{ id: string, profile?: any }} provider @returns {Promise<string | undefined>} */
async function keyOf(ctx, { id, profile }) {
  const set = profile?.apiKeyEnv && (await ctx.credentials.resolve(profile.apiKeyEnv).catch(() => undefined))?.value
  if (set) return set
  const { key, payload } = await signedIn(ctx, id) ?? {}
  return key ?? (payload?.expires > Date.now() ? payload.access : undefined)
}

/** Like `billingOf`, but MiniMax has plans and paid keys at one address, so there the key tells. @param {any} ctx @param {{ id: string, baseUrl: string | null, profile?: any }} provider */
export async function payerOf(ctx, provider) {
  const kind = billingOf(provider)
  return kind === 'api' && /^https:\/\/api\.minimaxi?\.(io|com)\//.test(provider.baseUrl ?? '') && (await keyOf(ctx, provider))?.startsWith('sk-cp-') ? 'subscription' : kind
}

/** Whether a request to it has a price that can be counted: not on a plan, and not at a server or gateway of the user's own. @param {any} ctx @param {{ id: string, baseUrl: string | null, profile?: any }} provider */
const isPriced = async (ctx, provider) => await payerOf(ctx, provider) === 'api' && pricesAt(provider.baseUrl)

/** @param {string | undefined} address */
function withoutSecrets(address) {
  const url = URL.parse(address ?? '')
  if (url === null) return null
  if (url.username === '' && url.password === '' && url.search === '') return address ?? null
  url.username = url.password = url.search = ''
  return url.href
}
