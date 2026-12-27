// Codex and Grok as providers of DSH, there while the pool has an account for them.
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { SubscriptionProvider, UsageRecord } from '../../client/types'
import type { Engine } from '../contract'
import { SubscriptionAdapter } from './adapter'
import { codex, grok, type Model } from './services'

/**
 * @param options - `folder` keeps the lists of models; it, `fetch` and `idleMs` are there for tests.
 * @returns the higher speed of a model, if it has one.
 */
export function applyModels(ctx: any, { engine, record, folder = dshPath('data', 'quota'), fetch = globalThis.fetch, idleMs = 300_000 }: {
  engine: Engine
  record: (usage: UsageRecord) => unknown
  folder?: string
  fetch?: typeof globalThis.fetch
  idleMs?: number
}): (provider: SubscriptionProvider, model: string) => Model['fast'] {
  const adapters = new Map<SubscriptionProvider, SubscriptionAdapter>()
  ctx.inject(['llm'], (scope: any) => {
    for (const service of [codex, grok]) {
      const adapter = new SubscriptionAdapter({
        service,
        engine,
        record,
        file: join(folder, `models-${service.provider}.json`),
        fetch,
        idleMs,
        attachments: () => scope.get('attachments'),
        hostPath: path => scope.get('fs')?.processPathFromHostPath(path),
        modelsChanged: () => { scope.emit('llm/models-updated', service.id) },
        warn: (message) => { scope.logger.warn(message) },
      })
      adapters.set(service.provider, adapter)
      scope.effect(() => {
        let release: (() => void) | undefined
        const update = () => {
          if (engine.hasAccount(service.provider)) release ??= scope.llm.registerAdapter([service.id], adapter)
          else {
            release?.()
            release = undefined
          }
        }
        const off = engine.onChange(update)
        update()
        return () => {
          off()
          release?.()
        }
      }, `dsh-quota: ${service.id}`)
    }
  })
  return (provider, model) => adapters.get(provider)?.fast(model)
}
