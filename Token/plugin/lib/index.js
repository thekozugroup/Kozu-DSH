// @ts-check
/**
 * The host half of Token: it lets models read a shorter form of what tools return, asks them to write less, and tells
 * the page what was left out.
 */
import z from '@deepseek-ai/schemastery'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { Engine } from './engine.js'
import { shortenResults } from './results.js'
import { addRules } from './rules.js'
import { Savings } from './savings.js'

export const name = 'dsh-token'
export const inject = ['tools', 'tokenMeter']
export const Config = z.object({
  shortenResults: z.boolean().default(true).volatile(),
  shortAnswers: z.boolean().default(true).volatile(),
  lessCode: z.boolean().default(true).volatile(),
})

/** @param {any} ctx @param {any} config */
export function apply(ctx, config) {
  const log = (/** @type {string} */ text) => { ctx.logger.warn(text) }
  const savings = new Savings({ file: dshPath('state', 'token', 'savings.json'), log })
  ctx.effect(() => () => savings.flush(), 'dsh-token: counts')
  const engine = new Engine({ log })
  ctx.effect(() => () => engine.close(), 'dsh-token: engine')

  // Token has a page of its own. Without this, Settings would show the same switches a second time.
  ctx.inject(['settings'], (/** @type {any} */ scope) => { scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber)) })
  // DSH refuses a channel as long as it has no web server.
  ctx.inject(['connection', 'webServer'], (/** @type {any} */ scope) => {
    scope.connection.rpc.handle('/token', async (/** @type {string} */ method, /** @type {unknown} */ _args, /** @type {AbortSignal} */ _signal, /** @type {any} */ peer) => {
      // DSH's page drops a failure without `details`.
      if (peer.principal.kind !== 'owner') return { ok: false, error: { code: 'refused', message: 'Only the owner of this DeepSeek Harness can see this.', details: {} } }
      try {
        if (method !== 'savings') throw new Error(`There is no method ${method}.`)
        return { ok: true, value: { engine: engine.state === 'failed' ? 'failed' : 'ready', ...await savings.report() } }
      } catch (error) {
        return { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} } }
      }
    })
  })

  addRules(ctx, config)
  shortenResults(ctx, {
    engine,
    isOn: () => config.shortenResults.get(),
    read: ({ kind, isLookup, original, used }) => {
      void Promise.all([used?.before ?? engine.count(original), used?.tokens]).then(([before, after = before]) => {
        // Only the engine can count. While it does not run there are no numbers.
        if (before === undefined || after === undefined) return
        savings.add(kind, [isLookup ? -after : before - after, after])
      })
    },
  })
}
