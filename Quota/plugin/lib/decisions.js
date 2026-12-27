// @ts-check
/**
 * Decision ("System One") models for other plugins, as the service
 * `quotaDecisions`: fast answers to choice, score and yes/no questions about a
 * state and pictures, such as a computer-use plugin asks at every step. It
 * offers what the APIs set up in DSH have, and every use is counted and
 * limited like any other. The README shows how to call it.
 */
import { billingOf, configured } from './apis.js'
import { quotaError } from './failure.js'
import { GOOGLE } from './google-decisions.js'
import { sourceOf } from './limits.js'
import { priceOf } from './prices.js'

/** @param {string | null | undefined} address */
const bare = address => address?.replace(/\/$/, '')

/**
 * @param {any} ctx - with `settings`, `credentials` and `llm`.
 * @param {{ limits: import('./limits.js').Limits, record: import('./recorder.js').Recorder['record'] }} counting
 */
export function decisions(ctx, { limits, record }) {
  const find = async () => {
    const { builtinModels } = await import('@earendil-works/pi-ai/providers/all')
    const catalogue = builtinModels()
    const shipped = catalogue.getModelsOfType('classifier')
    const models = shipped.some((/** @type {any} */ { provider }) => provider === 'google') ? shipped : [...shipped, ...GOOGLE]
    const offers = await Promise.all(configured(ctx).map(async (provider) => {
      const at = models.filter((/** @type {any} */ model) => bare(model.baseUrl) === bare(provider.baseUrl))
      const ref = at.length > 0 && provider.profile.apiKeyEnv
      const key = ref && (await ctx.credentials.resolve(ref).catch(() => undefined))?.value
      return key ? at.map((/** @type {any} */ model) => ({ provider, key, model })) : []
    }))
    return { catalogue, offers: offers.flat() }
  }

  return {
    /** The decision models the user's APIs offer. `provider` and `model` are what `decide` takes. */
    list: async () => (await find()).offers.map(({ provider, model }) => ({
      provider: provider.id, providerName: provider.name, model: model.id, name: model.name, images: model.input.includes('image'),
    })),

    /**
     * Answers each question. `state`, `images`, `questions` and the answers are those of `classify` in pi-ai.
     * @param {{ provider: string, model: string, state: unknown, images?: unknown[], questions: Record<string, unknown>, signal?: AbortSignal }} asked
     * @returns {Promise<Record<string, any>>}
     */
    decide: async ({ provider: id, model: wanted, state, images, questions, signal }) => {
      const { catalogue, offers } = await find()
      const offer = offers.find(({ provider, model }) => provider.id === id && model.id === wanted)
      if (offer === undefined) throw quotaError('invalid', `No API in DeepSeek Harness offers the decision model ${wanted} at ${id}`)
      const { provider: { name, baseUrl }, key, model } = offer
      const refusal = limits.has(id) ? await limits.refusal(id, () => name, signal) : undefined
      if (refusal !== undefined) throw Object.assign(new Error(refusal), { code: 'QUOTA_LIMIT_REACHED' })
      signal?.throwIfAborted()
      const { answers, usage, stopReason, errorMessage } = await (model.classify ? model : catalogue).classify(model, { state, images, questions }, { apiKey: key, signal })
      const failed = stopReason === 'error' || stopReason === 'aborted'
      const input = usage && usage.input + usage.cacheRead + usage.cacheWrite
      // One that failed without any usage cost nothing. What a stopped one cost is unknown.
      if (usage || stopReason !== 'error') {
        record(async () => ({
          source: sourceOf(id), name, kind: billingOf({ id, baseUrl }), model: wanted, account: null,
          tokens: usage ? { input, output: usage.output, cached: usage.cacheRead, cacheWrite: usage.cacheWrite, total: usage.totalTokens } : null,
          price: await priceOf({ model: wanted, cost: model.cost, inputTokens: input }),
        }), sourceOf(id))
      }
      if (failed) throw quotaError('upstream_failed', String(errorMessage ?? stopReason).replaceAll(key, '…'))
      return answers
    },
  }
}
