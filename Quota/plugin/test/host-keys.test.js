// What providers say of their keys, against made-up answers in the shapes their documents and other projects show.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { sent, start, until } from './setup.js'

const real = globalThis.fetch
afterEach(() => { globalThis.fetch = real })
const HOUR = 3600_000

/** A DSH with one provider, whose key gets `answer`. */
async function limitsOf(id, baseURL, answer, { key = 'sk-hidden', status = 200, ...more } = {}) {
  const asked = []
  globalThis.fetch = async (url, { headers, redirect }) => {
    asked.push([String(url), headers.authorization, redirect])
    return Response.json(answer, { status })
  }
  const dsh = start({ providers: { [id]: { api: 'openai-completions', baseURL, apiKeyEnv: 'KEY', models: [{ id: 'm' }] } }, stored: { KEY: key }, ...more })
  const { apis } = await dsh.value('apis')
  assert.ok(!JSON.stringify(apis).includes(key), 'the key stays in DSH')
  return { ...dsh, asked, api: apis.find(api => api.id === id) }
}

test('OpenRouter: the limit of a key, what is spent of it and when it starts again', async () => {
  const { api, asked } = await limitsOf('openrouter', 'https://openrouter.ai/api/v1', { data: { limit: 500, limit_remaining: 375, limit_reset: 'weekly', usage: 900 } })
  assert.deepEqual(asked, [['https://openrouter.ai/api/v1/key', 'Bearer sk-hidden', 'error']])
  const [{ resetsAt, ...limit }, ...others] = api.keyLimits
  assert.deepEqual([limit, others, api.plan], [{ id: 'key', label: 'Weekly key limit', usedPercent: 25, stale: false, money: { spentUsd: 125, limitUsd: 500 } }, [], false])
  const next = new Date(resetsAt)
  assert.deepEqual([next.getUTCDay(), next.getUTCHours(), resetsAt > Date.now(), resetsAt <= Date.now() + 7 * 24 * HOUR], [1, 0, true, true], 'the next Monday in UTC')

  const ofKey = async data => (await limitsOf('openrouter', 'https://openrouter.ai/api/v1', { data })).api.keyLimits
  assert.deepEqual(await ofKey({ limit: null, limit_remaining: null, limit_reset: null }), [], 'no limit')
  assert.deepEqual((await ofKey({ limit: 0, limit_remaining: 0, limit_reset: null })).map(({ usedPercent, resetsAt }) => [usedPercent, resetsAt]), [[100, null]])
  for (const [reset, day] of [['daily', null], ['monthly', 1]]) {
    const [{ resetsAt: at }] = await ofKey({ limit: 1, limit_remaining: 1, limit_reset: reset })
    assert.ok(at > Date.now() && (day === null ? at <= Date.now() + 24 * HOUR : new Date(at).getUTCDate() === day), reset)
  }
})

test('plans: Kimi, GLM and MiniMax', async () => {
  const at = Date.now() + HOUR
  const seen = ({ api }) => [api.plan, api.priced, api.keyLimits?.map(({ label, usedPercent, resetsAt, money }) => [label, Math.round(usedPercent), resetsAt, money])]

  const kimi = await limitsOf('kimi-coding', 'https://api.kimi.com/coding/v1', { usages: { limit_5h: { used_ratio: 0.25, reset_time: new Date(at).toISOString() }, limit_7d: { used_ratio: '0.5' } } })
  assert.deepEqual([kimi.asked[0][0], seen(kimi)], ['https://api.kimi.com/coding/v1/usages', [true, false, [['5 hours', 25, at, null], ['Weekly', 50, null, null]]]])

  const glm = await limitsOf('zai', 'https://api.z.ai/api/coding/paas/v4', { success: true, code: 200, data: { level: 'pro', limits: [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 40, nextResetTime: at }, { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 7 }, { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99 },
  ] } })
  assert.deepEqual([glm.asked[0][0], seen(glm)], ['https://api.z.ai/api/monitor/usage/quota/limit', [true, false, [['5 hours', 40, at, null], ['Weekly', 7, null, null]]]])

  const used = { model_remains: [{ model_name: 'general', current_interval_status: 1, current_interval_used_percent: '8%', current_interval_total_percent: '100%', end_time: at, current_weekly_status: 3 }] }
  const minimax = await limitsOf('minimax', 'https://api.minimax.io/anthropic', used, { key: 'sk-cp-hidden' })
  assert.deepEqual([minimax.asked[0][0], seen(minimax)], ['https://api.minimax.io/backend/account/token_plan/remains_percent', [true, false, [['5 hours', 8, at, null]]]])
  await minimax.stream('minimax')
  await until(() => { assert.deepEqual(sent('record').map(({ name, kind }) => [name, kind]), [['MiniMax', 'subscription']], 'use of a plan is not spend') })
  assert.equal((await limitsOf('minimax', 'https://api.minimax.io/anthropic', { base_resp: { status_code: 1003 } })).api.plan, false, 'a key that is paid per request')
})

test('what a provider does not say is unknown, and a key goes only to the host it is for', async () => {
  const kimi = (answer, more) => limitsOf('kimi-coding', 'https://api.kimi.com/coding/v1', answer, more)
  for (const { api } of [await kimi({}), await kimi({ usages: {} }), await kimi({}, { status: 401 })]) assert.deepEqual([api.keyLimits, api.plan, api.hasKey], [null, true, true])
  for (const address of ['https://openrouter.ai.example.com/api/v1', 'http://openrouter.ai/api/v1', 'https://example.com/?u=https://openrouter.ai/']) {
    const { api, asked } = await limitsOf('openrouter', address, { data: { limit: 1, limit_remaining: 1, limit_reset: null } })
    assert.deepEqual([asked, api.keyLimits], [[], null], address)
  }
})
