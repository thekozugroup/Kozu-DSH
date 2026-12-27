// Codex and Grok as providers of DSH, there while the pool has an account for them.
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { UsageRecord } from '../../client/types'
import type { Engine } from '../contract'
import { SubscriptionAdapter } from './adapter'
import { codex, grok } from './services'

/** @param options - `folder` keeps the lists of models; it, `fetch` and `idleMs` are there for tests. */
export function applyModels(ctx: any, { engine, record, folder = dshPath('data', 'quota'), fetch = globalThis.fetch, idleMs = 300_000 }: {
  engine: Engine
  record: (usage: UsageRecord) => unknown
  folder?: string
  fetch?: typeof globalThis.fetch
  idleMs?: number
}): void {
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
}
