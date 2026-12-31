/** What the sidebar says about the project of a thread, while Scrub mode is on. */
import { useSyncExternalStore } from 'react'
import { IconCheckCircleOutlineRegular, IconWarningOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { sayFor } from './format.ts'
import type { Translate } from './locales.ts'
import { statement } from './says.ts'
import type { Squeaky } from './state.ts'
import type { Project, View } from './types.ts'

/** Which project each thread is in. Every row asks, so this is worked out once for each view. */
const known = new WeakMap<View, ReadonlyMap<string, Project>>()

function projectOf(view: View | null, thread: string): Project | undefined {
  if (view === null) return undefined
  let projects = known.get(view)
  if (projects === undefined) {
    projects = new Map(view.projects.flatMap(project => project.threads.map(id => [id, project] as const)))
    known.set(view, projects)
  }
  return projects.get(thread)
}

interface Props { sessionId: string, squeaky: Squeaky, t: Translate }

/** Only for work that is safe. DSH shows here too what a thread needs, and that comes first. */
export function Mark({ sessionId, squeaky, t }: Props) {
  const safe = useSyncExternalStore(squeaky.subscribe, () => projectOf(squeaky.getSnapshot().view, sessionId)?.report?.state === 'backedUp')
  return safe ? <span className="ksq-mark" role="img" aria-label={t('mark')}><IconCheckCircleOutlineRegular size={14} /></span> : null
}

/** A line in the card that opens when the pointer rests on a thread. */
export function Hover({ sessionId, squeaky, t }: Props) {
  const view = useSyncExternalStore(squeaky.subscribe, () => squeaky.getSnapshot().view)
  const project = projectOf(view, sessionId)
  const state = project?.report?.state
  if (view === null || project === undefined || state !== 'backedUp' && state !== 'notBackedUp') return null
  return (
    <div className="ksq-hover" data-safe={state === 'backedUp' || undefined}>
      {state === 'backedUp' ? <IconCheckCircleOutlineRegular size={12} /> : <IconWarningOutlineRegular size={12} />}
      <div>
        <div>{t(`hover.${state}`)}</div>
        <div>{statement(sayFor(t, view.mac), project)}</div>
      </div>
    </div>
  )
}
