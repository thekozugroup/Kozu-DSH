/** Puts the Quota page in DSH and its row in the sidebar. */
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { applyChat } from './Chat.tsx'
import { en, type Translate } from './locales.ts'
import { applyMedia } from './media/index.tsx'
import { AddOnModelsPage } from './ModelsPage.tsx'
import { Page } from './Page.tsx'
import './quota.css'
import { createSources, refreshShown, type Call } from './state.ts'

export const name = 'dsh-quota'
export const inject = ['connection', 'locale', 'remote', 'slots']

const PANEL = 'quota'
const NS = 'quota'

/** The parts of DSH's client context used here. */
interface Context {
  connection: { rpc: { call: (channel: string, method: string, params: unknown) => Promise<never> } }
  locale: { register: (ns: string, language: string, words: object) => () => void; bind: (ns: string) => Translate }
  remote: { $on: (event: string, listener: () => void) => () => void }
  slots: {
    inject: (slot: string, register: () => () => void) => () => void
    register: (entry: object, component: unknown) => () => void
  }
  logger: { error: (error: unknown) => void }
  effect: (run: () => () => void, label: string) => void
  inject: (services: string[], apply: (scope: never) => void) => unknown
  on: (event: string, listener: () => void) => () => void
}

export function apply(ctx: Context): void {
  const call: Call = (method, params) => ctx.connection.rpc.call('/quota', method, params)
  const sources = createSources(call)
  ctx.effect(() => ctx.locale.register(NS, 'en', en), 'dsh-quota: words')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.on('connection/reset', () => { void refreshShown(sources) }), 'dsh-quota: refresh after a reconnect')
  // Settings opens over the page, so an API added there has to be told, as DSH tells its own Models section.
  for (const event of ['settings/document-updated', 'llm/adapters-updated']) {
    ctx.effect(() => ctx.remote.$on(event, () => { if (sources.apis.watched) void sources.apis.refresh() }), `dsh-quota: ${event}`)
  }
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: PANEL, locale: NS, inject: () => ({ call, sources }),
  }, Page)), 'dsh-quota: page')
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL, order: 20, label: () => t('title'), locale: NS,
  }, ({ size }: { size: number }) => <IconGaugeOutlineRegular size={size} />)), 'dsh-quota: sidebar row')

  ctx.effect(() => ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer', id: 'quota-subscription', order: 0, locale: NS, inject: () => ({ call, source: sources.subscriptions }),
  }, AddOnModelsPage)), 'dsh-quota: a subscription on the Models page')

  ctx.inject(['modelDirectories'], (scope) => { applyChat(scope, call, NS) })

  try {
    applyMedia(ctx)
  } catch (error) {
    // The page has to work without it.
    ctx.logger.error(error)
  }
}
