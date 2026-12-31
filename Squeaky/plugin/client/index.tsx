/** Puts the page in DSH's Settings and the marks in its sidebar. */
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { en, type Translate } from './locales.ts'
import { Hover, Mark } from './Mark.tsx'
import { Page } from './Page.tsx'
import { useKeys, useSqueaky, type Form } from './parts.tsx'
import type { StartThread } from './Projects.tsx'
import './squeaky.css'
import { Squeaky, type Call } from './state.ts'

export const name = 'dsh-squeaky-client'
export const inject = ['configForms', 'connection', 'locale', 'remote', 'sessions', 'slots']

/** The same as the row in cordis.patch.yml, where DSH keeps the settings. */
const ID = 'dsh-squeaky'
const NS = 'squeaky'

/** The parts of DSH's client context used here. */
interface Context {
  configForms: { get: (row: string) => Form }
  connection: { rpc: { call: (channel: string, method: string, params: unknown) => Promise<never> } }
  locale: { register: (ns: string, language: string, words: object) => () => void, bind: (ns: string) => Translate }
  remote: { $on: (event: string, listener: (thread: string, running: boolean) => void) => () => void }
  sessions: { refresh: () => Promise<void> }
  slots: {
    inject: (slot: string, register: () => () => void) => () => void
    register: (entry: object, component: unknown) => () => void
  }
  effect: (run: () => () => void, label: string) => void
  on: (event: string, listener: () => void) => () => void
  /** A service that DSH can do without. */
  get: (name: 'uiWorkspace') => { startSession: (project: string, draft: { prompt: string, whenDraftExists: 'append' }) => void } | undefined
}

/** The Host half looks at a project this long after a turn, so the answer is a moment later. */
const SETTLED_MS = 2_500

export function apply(ctx: Context): void {
  const call: Call = (method, params) => ctx.connection.rpc.call('/squeaky', method, params)
  const settings = ctx.configForms.get(ID)
  // React calls these on their own, and DSH's form needs its `this`.
  const form: Form = { getSnapshot: () => settings.getSnapshot(), subscribe: listener => settings.subscribe(listener), set: (field, value) => settings.set(field, value) }
  const scrubbing = () => form.getSnapshot().value?.scrubMode === true
  const squeaky = new Squeaky(call, scrubbing)
  ctx.effect(() => () => { squeaky.close() }, 'dsh-squeaky: state')
  ctx.effect(() => ctx.locale.register(NS, 'en', en), 'dsh-squeaky: words')
  const t = ctx.locale.bind(NS)
  const gone = () => { ctx.sessions.refresh().catch(() => {}) }
  const threads = (): StartThread => {
    const workspace = ctx.get('uiWorkspace')
    return workspace && ((project, prompt) => { workspace.startSession(project, { prompt, whenDraftExists: 'append' }) })
  }

  const add = (slot: string, options: object, component: unknown) => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, locale: NS, inject: () => ({ squeaky }), ...options }, component))
  ctx.effect(() => add('settings.section', { id: ID, order: 30, label: () => t('nav'), inject: () => ({ squeaky, form, gone, threads }) }, Page), 'dsh-squeaky: page')
  ctx.effect(() => add('settings.section.icon', { id: ID }, Broom), 'dsh-squeaky: icon of the page')
  ctx.effect(() => add('shell.overlay', { id: 'dsh-squeaky.notice' }, Notice), 'dsh-squeaky: notices')

  ctx.effect(() => {
    /** Take away again what the sidebar shows. Empty while Scrub mode is off. */
    let marks: (() => void)[] = []
    const sync = () => {
      if (scrubbing() === marks.length > 0) return
      if (marks.length > 0) {
        for (const remove of marks) remove()
        marks = []
        return
      }
      marks = [
        add('sidebar.session.row.trailing', { id: 'dsh-squeaky.mark', order: 20 }, Mark),
        add('sidebar.session.row.hover', { id: 'dsh-squeaky.mark', order: 25 }, Hover),
      ]
      squeaky.notice()
    }
    const stop = form.subscribe(sync)
    sync()
    return () => {
      stop()
      for (const remove of marks) remove()
    }
  }, 'dsh-squeaky: marks')

  // Somebody comes back to the window, maybe from an editor or a terminal.
  ctx.effect(() => {
    const back = () => { squeaky.notice(true) }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, 'dsh-squeaky: back at the window')
  ctx.effect(() => ctx.on('connection/reset', () => { squeaky.notice(true) }), 'dsh-squeaky: a new connection')
  ctx.effect(() => {
    let settled: ReturnType<typeof setTimeout> | undefined
    const stop = ctx.remote.$on('api-session/status', (_thread, running) => {
      // From here on nobody knows whether the project is backed up, so its marks go at once.
      if (running) return squeaky.notice()
      clearTimeout(settled)
      settled = setTimeout(() => { squeaky.notice() }, SETTLED_MS)
    })
    return () => {
      stop()
      clearTimeout(settled)
    }
  }, 'dsh-squeaky: turns of threads')
}

function Notice({ squeaky, t }: { squeaky: Squeaky, t: Translate }) {
  const { notice } = useSqueaky(squeaky)
  const undo = notice?.undo && (() => {
    squeaky.dismiss()
    notice.undo?.()
  })
  // Under Settings the keyboard does not get to the button in the message.
  useKeys(undo === undefined ? null : (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z') return false
    undo()
    return true
  })
  if (notice === null) return null
  const { id, text, good } = notice
  return (
    // Whoever has to read more, or may want to undo it, needs more time.
    <Toast key={id} text={text} holdMs={Math.max(good && undo === undefined ? 3000 : 6000, 60 * text.length)} onDone={squeaky.dismiss}
      {...good ? { tone: 'success' as const } : { icon: <IconWarningOutlineRegular /> }}
      {...undo !== undefined && { actions: [{ label: t('undo'), onClick: undo }] }} />
  )
}

/** The plugin's icon, in the weight of DSH's own beside it. */
function Broom({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.9 2.1 9.3 6.7" />
      <path d="m6.9 5.4 3.7 3.7" />
      <path d="M6.9 5.4C6 7.1 4.3 8.2 2.1 8.6l5.3 5.3c.4-2.2 1.5-3.9 3.2-4.8" />
      <path d="m4.7 11.2 1.7-1.7" />
    </svg>
  )
}
