/** The Squeaky page in Settings. */
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { Button, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Gone } from './actions.ts'
import { Cleanup } from './Cleanup.tsx'
import { sayFor } from './format.ts'
import type { Translate } from './locales.ts'
import { Caution, Going, useSqueaky, type Form, type Shared } from './parts.tsx'
import { Projects, type StartThread } from './Projects.tsx'
import { wrong } from './says.ts'
import type { Squeaky } from './state.ts'

const TABS = ['projects', 'cleanup'] as const
type Tab = typeof TABS[number]

/** `close`: closes Settings. */
export interface PageProps { t: Translate, squeaky: Squeaky, form: Form, gone: Gone, threads: () => StartThread, close: () => void }

export function Page({ t, squeaky, form, gone, threads, close }: PageProps) {
  const id = useId()
  const [tab, setTab] = useState<Tab>('projects')
  const { view, problem } = useSqueaky(squeaky)
  const { status, value: settings, writable } = useSyncExternalStore(form.subscribe, form.getSnapshot)
  const say = useMemo(() => sayFor(t, view?.mac ?? true), [t, view?.mac])
  useEffect(() => squeaky.open(), [squeaky])

  const start = threads()
  const startThread: StartThread = start && ((project, text) => { start(project, text); close() })
  const shared: Omit<Shared, 'settings'> = {
    say, squeaky, writable,
    // It resolves to false when DSH refuses, and rejects when DSH does not answer.
    change: (field, value) => form.set(field, value).then(saved => saved, () => false).finally(() => { void squeaky.refresh() }),
  }
  return (
    <div className="ksq-page">
      <div className="ksq-head">
        <h2>{t('nav')}</h2>
        <p>{t('intro')}</p>
      </div>
      <SegmentedControl id={id} value={tab} onChange={setTab} label={t('sections')} options={TABS.map(value => ({ value, label: t(value) }))} />
      {problem !== null && <Caution alert action={<Button variant="outline" size="sm" onClick={() => { void squeaky.refresh(true) }}>{t('tryAgain')}</Button>}>{wrong(say, problem)}</Caution>}
      {view !== null && view.stopped !== null && <Caution alert>{say('stopped')}</Caution>}
      {view !== null && view.stopped === null && !view.git && <Caution alert>{say('noGit')}</Caution>}
      {status === 'ready' && !writable && <Caution>{say('readOnly')}</Caution>}
      {status === 'unavailable' && settings === undefined && <Caution alert>{say('noSettings')}</Caution>}
      <div id={`${id}-${tab}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}`} tabIndex={-1} className="ksq-panel">
        {view === null || settings === undefined
          ? problem === null && status !== 'unavailable' && <Going>{t('loading')}</Going>
          : tab === 'projects' ? <Projects {...shared} settings={settings} view={view} startThread={startThread} /> : <Cleanup {...shared} settings={settings} view={view} gone={gone} />}
      </div>
    </div>
  )
}
