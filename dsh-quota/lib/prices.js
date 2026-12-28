// @ts-check
/**
 * What DSH already knows about models: the catalogue of pi-ai, which is part of
 * the app. Nothing is fetched, and a model it does not list has no price.
 */

/**
 * @typedef {object} Wanted
 * @property {string} model
 * @property {string | null} [baseUrl] - the model is looked up at this address.
 * @property {string} [provider] - without an address: the id of one of DSH's built-in providers.
 */

/** @type {Promise<Map<string, any[]>> | undefined} */
let catalogue

async function load() {
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all')
  /** @type {Map<string, any[]>} */
  const models = new Map()
  const add = (/** @type {string} */ key, /** @type {any} */ model) => { models.set(key, [...models.get(key) ?? [], model]) }
  for (const provider of builtinProviders()) {
    for (const model of provider.getModels()) {
      const host = URL.parse(model.baseUrl)?.host
      if (host !== undefined) add(`at ${host} ${model.id}`, model)
      add(`of ${provider.id} ${model.id}`, model)
    }
  }
  return models
}

/** Another version of DSH may ship another catalogue, or none. */
const known = () => (catalogue ??= load()).catch(() => /** @type {Map<string, any[]>} */ (new Map()))

/** Whether the catalogue has models with a price at this address. @param {string | null} baseUrl */
export async function pricesAt(baseUrl) {
  const host = URL.parse(baseUrl ?? '')?.host
  return host !== undefined && [...await known()].some(([key, models]) => key.startsWith(`at ${host} `) && models.some(({ cost }) => cost?.input > 0 || cost?.output > 0))
}

/**
 * The catalogue's entry for a model, or undefined.
 * @param {Wanted} wanted
 */
async function knownModel({ model, baseUrl, provider }) {
  const found = (await known()).get(baseUrl ? `at ${URL.parse(baseUrl)?.host} ${model}` : `of ${provider} ${model}`) ?? []
  // One address can sell a model under two plans.
  return new Set(found.map((/** @type {any} */ entry) => JSON.stringify(entry.cost))).size === 1 ? found[0] : undefined
}

/**
 * List price in dollars per million tokens, or null when none is known.
 * @param {Wanted & { cost?: any, inputTokens?: number, longCache?: boolean }} wanted - `cost`: the entry's, when the caller has it. `inputTokens` includes the cached ones; long
 *   requests can cost more. `longCache`: the provider was asked to keep its cache for an hour.
 * @returns {Promise<import('../client/types.ts').Price | null>}
 */
export async function priceOf({ cost, inputTokens = 0, longCache = false, ...wanted }) {
  cost ??= (await knownModel(wanted))?.cost
  // The catalogue writes 0 where it knows no price.
  if (!cost || (!cost.input && !cost.output)) return null
  const tier = (cost.tiers ?? [])
    .filter((/** @type {any} */ entry) => inputTokens > entry.inputTokensAbove)
    .sort((/** @type {any} */ a, /** @type {any} */ b) => b.inputTokensAbove - a.inputTokensAbove)[0]
  const { input, output, cacheRead, cacheWrite } = tier ?? cost
  // The catalogue has the price of Claude's five minutes. An hour costs twice the input.
  const hour = longCache && /claude/i.test(wanted.model)
  return { input, output, cachedInput: cacheRead || null, cacheWrite: hour ? input * 2 : cacheWrite || null }
}
