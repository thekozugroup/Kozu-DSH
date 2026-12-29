// @ts-check
/**
 * The Host half of Quota: it starts the core, answers the page, counts what
 * DSH's model requests use, and refuses those over a monthly limit.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { apis, configured, OWN, payerOf } from './apis.js'
import { Core } from './core.js'
import { decisions } from './decisions.js'
import { failed, quotaError } from './failure.js'
import { guarded, Limits, sourceOf } from './limits.js'
import { metered, tokensOf } from './meter.js'
import { priceOf } from './prices.js'
import { Recorder } from './recorder.js'

export const name = 'dsh-quota'

const CHANNEL = '/quota'
const PROGRAM = fileURLToPath(new URL('../bin/dsh-quota', import.meta.url))
/** What the page may ask of the subscription engine. */
const SUBSCRIPTION_METHODS = [
  'subscriptions', 'account.import', 'account.pause', 'account.credits', 'account.remove', 'pool.rule', 'chat.options', 'chat.fast', 'chat.account',
  'login.start', 'login.status', 'login.cancel', 'reset.prepare', 'reset.use',
]

/** @param {any} ctx */
export function apply(ctx) {
  const dataDir = dshPath('data', 'quota')
  const log = (/** @type {string} */ text) => { ctx.logger.warn(text) }
  const core = new Core({
    command: process.env.QUOTA_CORE_PROGRAM ?? PROGRAM,
    folder: dataDir,
    log,
    // Counts what waited, and renews the copy of the limits. Without an answer the copy stands.
    started: () => { limits.spend().catch(() => {}) },
  })
  const recorder = new Recorder(core, log)
  const { record } = recorder
  const limits = new Limits({ core, recorder, folder: dataDir, log })
  ctx.effect(() => {
    core.start()
    return async () => {
      await recorder.stop()
      await core.stop()
    }
  }, 'dsh-quota: core')

  /** @param {string} id @returns {{ id: string, name: string, baseUrl: string | null, profile?: any }} */
  const provider = (id) => {
    try {
      const found = configured({ settings: ctx.get('settings'), llm: ctx.get('llm') }).find(entry => entry.id === id)
      if (found !== undefined) return found
    } catch {
      // A name and a price are not worth losing the count for.
    }
    return { id, name: id, baseUrl: null }
  }
  ctx.on('llm/stream', (/** @type {{ provider: string, model: string, signal?: AbortSignal }} */ options, /** @type {() => AsyncIterable<any>} */ next) => {
    const { provider: id, model, signal } = options
    // The engine counts these.
    if (OWN.has(id)) return next()
    const counted = () => metered(next(), (usage, cutOff) => record(async () => {
      const { name, baseUrl, profile } = provider(id)
      const kind = await payerOf({ credentials: ctx.get('credentials') }, { id, baseUrl, profile })
      const tokens = usage && tokensOf(usage)
      const price = kind === 'other' ? null
        : await priceOf({ provider: id, baseUrl, model, inputTokens: tokens?.input, longCache: profile?.cacheRetention === 'long' })
      return { source: sourceOf(id), name, kind, model, account: null, tokens, price, ...cutOff && { cutOff } }
    }, sourceOf(id)))
    return limits.has(id) ? guarded(() => limits.refusal(id, () => provider(id).name, signal), counted) : counted()
  }, { global: true })

  /** @type {Promise<{ engine: any, lend: (provider: any) => Promise<any>, call: (method: string, params: unknown, signal: AbortSignal) => Promise<unknown> }> | undefined} */
  let subscriptions
  // Plugins of their own, so that nothing that goes wrong in them reaches the rest. DSH logs it.
  ctx.plugin({
    name: 'dsh-quota-subscriptions',
    inject: ['credentials'],
    apply: async (/** @type {any} */ scope) => {
      // @ts-ignore: build.mjs makes it.
      subscriptions = import('./subscriptions.js').then(({ applySubscriptions }) => applySubscriptions(scope, { record, dataDir }))
      const { engine, lend } = await subscriptions
      scope.provide('quotaLoans', {
        providers: [...OWN],
        lend: async (/** @type {string} */ id) => {
          const data = await lend(id.replace('quota-', ''))
          return data && { until: data.until, module: await readFile(new URL('loan.js', import.meta.url), 'utf8'), data }
        },
        onChange: (/** @type {() => void} */ listener) => engine.onChange(listener),
      })
      scope.plugin({
        name: 'dsh-quota-media',
        apply: async (/** @type {any} */ inner) => {
          const { applyMedia } = await import('./media.js')
          await applyMedia(inner, { engine, dataDir, record })
        },
      })
    },
  })
  const subscription = (/** @type {string} */ method) => async (/** @type {any} */ params, /** @type {AbortSignal} */ signal) => {
    if (subscriptions === undefined) throw quotaError('internal', 'Subscriptions are not available in this DeepSeek Harness')
    const { call } = await subscriptions.catch((error) => { throw quotaError('internal', `Subscriptions could not start: ${error.message}`) })
    return call(method, params, signal)
  }

  ctx.inject(['credentials', 'llm', 'settings'], (/** @type {any} */ scope) => {
    scope.provide('quotaDecisions', decisions(scope, { limits, record }))
  })

  // Some DSH have no page to answer.
  ctx.inject(['connection', 'credentials', 'llm', 'settings'], (/** @type {any} */ scope) => {
    /** `record`, `spend` and `limit.set` are for this half alone. @type {Record<string, (params: any, signal: AbortSignal) => unknown>} */
    const actions = {
      usage: (params, signal) => core.request('usage', params, signal),
      ...Object.fromEntries(SUBSCRIPTION_METHODS.map(method => [method, subscription(method)])),
      ...apis(scope, limits),
    }
    scope.connection.rpc.handle(CHANNEL, async (/** @type {string} */ method, /** @type {any} */ args, /** @type {AbortSignal} */ signal, /** @type {any} */ peer) => {
      try {
        if (peer.principal.kind !== 'owner') throw quotaError('dsh_rejected', 'Only the owner of this DeepSeek Harness can see its quota')
        const action = Object.hasOwn(actions, method) ? actions[method] : undefined
        if (action === undefined) throw quotaError('invalid', `There is no method ${method}`)
        return { ok: true, value: await action(args ?? {}, signal) ?? null }
      } catch (error) {
        return failed(error)
      }
    })
  })
}
