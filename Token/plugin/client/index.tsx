/** Puts the Token page in DSH, its row in the sidebar, and the way to it on the Plugins page. */
import { IconEnhanceOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { en, type Translate } from './locales.ts'
import { Page, Summary } from './Page.tsx'
import './page.css'
import { Source, type Snapshot } from './state.ts'
import type { Savings, Settings } from './types.ts'

export const name = 'dsh-token'
export const inject = ['configForms', 'connection', 'layout', 'locale', 'slots']

const PANEL = 'token'
const NS = 'token'
/** The id in cordis.patch.yml. DSH names the settings after it. */
const ROW = 'dsh-token'
/** The name in package.json. DSH finds what belongs to a plugin on its Plugins page by it. */
const PACKAGE = '@kozu/dsh-token'

/** The part of DSH's settings form used here. */
interface Form {
  getSnapshot: () => { status: 'loading' | 'ready' | 'unavailable'; value?: Settings; writable: boolean }
  subscribe: (listener: () => void) => () => void
  /** Resolves to whether DSH stored the value, but not to why it did not. */
  set: (field: keyof Settings, value: boolean) => Promise<boolean>
}

/** The parts of DSH's client context used here. */
interface Context {
  configForms: { get: (row: string) => Form }
  connection: { rpc: { call: (channel: string, method: string, params: unknown) => Promise<never> } }
  layout: { selectPanel: (id: string) => void }
  locale: { register: (ns: string, language: string, words: object) => () => void; bind: (ns: string) => Translate }
  slots: {
    inject: (slot: string, register: () => () => void) => () => void
    register: (entry: object, component: unknown) => () => void
  }
  effect: (run: () => () => void, label: string) => void
  on: (event: string, listener: () => void) => () => void
}

/** What the page is given beside `t`. DSH makes `useSavings` and `useSettings` from the stores under `hooks`. */
export interface Given {
  useSavings: <T>(select: (snapshot: Snapshot<Savings>) => T) => T
  useSettings: <T>(select: (snapshot: ReturnType<Form['getSnapshot']>) => T) => T
  refresh: () => void
  save: Form['set']
}

export function apply(ctx: Context): void {
  const savings = new Source<Savings>(() => ctx.connection.rpc.call('/token', 'savings', {}))
  const settings = ctx.configForms.get(ROW)
  const save: Given['save'] = (field, value) => settings.set(field, value).catch(() => false)
  ctx.effect(() => ctx.locale.register(NS, 'en', en), 'dsh-token: words')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.on('connection/reset', () => { if (savings.watched) void savings.refresh() }), 'dsh-token: refresh after a reconnect')
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: PANEL, locale: NS, inject: () => ({ hooks: { savings, settings }, refresh: savings.refresh, save }),
  }, Page)), 'dsh-token: page')
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL, order: 40, label: () => t('title'), locale: NS,
  }, ({ size }: { size: number }) => <IconEnhanceOutlineRegular size={size} />)), 'dsh-token: sidebar row')
  ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config', key: PACKAGE, locale: NS, inject: () => ({ openPage: () => { ctx.layout.selectPanel(PANEL) } }),
  }, Summary)), 'dsh-token: the way from Plugins')
}
