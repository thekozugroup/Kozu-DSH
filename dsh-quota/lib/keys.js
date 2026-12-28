// @ts-check
/** What the provider of an API says about the limits of its key: how full a plan is, or how much of a spending limit is used. */

/** @typedef {import('../client/types.ts').KeyLimit} KeyLimit */

/** @param {string} id @param {string} label @param {unknown} percent @param {unknown} resetsAt @param {KeyLimit['money']} money @returns {KeyLimit[]} */
const limit = (id, label, percent, resetsAt, money = null) => {
  const [used, at] = [Number(percent ?? NaN), typeof resetsAt === 'string' ? Date.parse(resetsAt) : Number(resetsAt ?? NaN)]
  return Number.isFinite(used) ? [{ id, label, usedPercent: Math.min(100, Math.max(0, used)), resetsAt: Number.isFinite(at) ? at : null, stale: false, money }] : []
}

/** An answer without a single limit was not understood, which is not the same as having none. @param {KeyLimit[]} limits */
const known = limits => limits.length > 0 ? limits : null

const PERIODS = { daily: 'Daily key limit', weekly: 'Weekly key limit', monthly: 'Monthly key limit' }

/** OpenRouter's days, weeks and months are those of UTC. @param {string | null} period */
function nextStart(period) {
  const now = new Date()
  const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()]
  return period === 'daily' ? Date.UTC(year, month, day + 1)
    : period === 'weekly' ? Date.UTC(year, month, day + 7 - (now.getUTCDay() + 6) % 7)
      : period === 'monthly' ? Date.UTC(year, month + 1, 1) : null
}

/**
 * Each answers a list, empty when the key has no limit, or null when the answer does not say.
 * Kimi, Z.ai and MiniMax were built from documents and other projects, and not tried with a real plan yet.
 * @type {{ at: RegExp, path: string, read: (answer: any) => KeyLimit[] | null }[]}
 */
const PROVIDERS = [
  {
    // https://openrouter.ai/docs/api/reference/limits
    at: /^https:\/\/openrouter\.ai\//,
    path: '/api/v1/key',
    read: ({ data: { limit: limitUsd, limit_remaining: left, limit_reset: period } }) => {
      if (limitUsd === null) return []
      const spentUsd = limitUsd - left
      return known(limit('key', PERIODS[/** @type {keyof typeof PERIODS} */ (period)] ?? 'Key limit', limitUsd === 0 ? 100 : spentUsd / limitUsd * 100, nextStart(period), { spentUsd, limitUsd }))
    },
  },
  {
    // MoonshotAI/kimi-code, packages/account/src/managed-usage.ts
    at: /^https:\/\/api\.kimi\.(com|ai)\/coding(\/|$)/,
    path: '/coding/v1/usages',
    read: ({ usages }) => known([['limit_5h', '5 hours'], ['limit_7d', 'Weekly'], ['limit_month_total', 'Monthly']]
      .flatMap(([id, label]) => limit(id, label, Number(usages[id]?.used_ratio ?? NaN) * 100, usages[id]?.reset_time))),
  },
  {
    // steipete/CodexBar, docs/zai.md; zai-org/zai-coding-plugins, query-usage.mjs
    at: /^https:\/\/(api\.z\.ai|open\.bigmodel\.cn)\/api\/coding\//,
    path: '/api/monitor/usage/quota/limit',
    read: ({ data: { limits } }) => known(limits
      .filter((/** @type {any} */ { type }) => type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT')
      .flatMap((/** @type {any} */ { unit, number, percentage, nextResetTime }) => {
        const label = unit === 3 ? `${number} hours` : unit === 1 ? `${number} days` : unit === 6 && number === 1 ? 'Weekly' : null
        return label === null ? [] : limit(label, label, percentage, nextResetTime)
      })),
  },
  {
    // https://platform.minimax.io/docs/m-plan/usage-rules
    at: /^https:\/\/api\.minimax\.io\//,
    path: '/backend/account/token_plan/remains_percent',
    read: ({ model_remains: models }) => {
      const plan = models.find((/** @type {any} */ { model_name: name }) => name === 'general')
      // A status of 3 means that there is no such limit.
      return known([
        ...plan.current_interval_status === 3 ? [] : limit('5 hours', '5 hours', share(plan.current_interval_used_percent, plan.current_interval_total_percent), plan.end_time),
        ...plan.current_weekly_status === 3 ? [] : limit('Weekly', 'Weekly', share(plan.current_weekly_used_percent, plan.current_weekly_total_percent), plan.weekly_end_time),
      ])
    },
  },
]
/** "8%" of "100%". @param {string} used @param {string} total */
const share = (used, total) => parseFloat(used) / parseFloat(total) * 100

/**
 * shortcut: asks each time the list of APIs is read, which the page does once a minute; keep the answer once something reads it more often.
 * @param {string | null} baseUrl @param {() => Promise<string | undefined>} keyOf @param {AbortSignal} signal
 * @returns {Promise<KeyLimit[] | null>} null when the provider does not say, or did not answer.
 */
export async function keyLimits(baseUrl, keyOf, signal) {
  const provider = PROVIDERS.find(({ at }) => at.test(baseUrl ?? ''))
  const key = provider && await keyOf()
  if (!key) return null
  try {
    // The key goes to the host it is for, and to no other.
    const response = await fetch(new URL(provider.path, /** @type {string} */ (baseUrl)), {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    })
    return response.ok ? provider.read(await response.json()) : null
  } catch {
    return null
  }
}
