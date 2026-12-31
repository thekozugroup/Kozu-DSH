/** What the sidebar says about the project of a thread, while Scrub mode is on. */
import { useSyncExternalStore } from 'react'
import { IconCheckCircleOutlineRegular, IconQuestionOutlineRegular, IconWarningOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { sayFor } from './format.ts'
import type { Translate } from './locales.ts'
import { groupOf, statement } from './says.ts'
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

/** Only for work that is safe. While any thread works in the project, nobody knows that. */
export function Mark({ sessionId, squeaky, t }: Props) {
  const safe = useSyncExternalStore(squeaky.subscribe, () => {
    const project = projectOf(squeaky.getSnapshot().view, sessionId)
    return project?.report?.state === 'backedUp' && !project.working
  })
  return safe ? <span className="ksq-mark" role="img" aria-label={t('mark')}><IconCheckCircleOutlineRegular size={14} /></span> : null
}

const GLYPHS = {
  backedUp: <IconCheckCircleOutlineRegular size={12} />,
  notBackedUp: <IconWarningOutlineRegular size={12} />,
  unknown: <IconQuestionOutlineRegular size={12} />,
}

/** A line in the card that opens when the pointer rests on a thread. */
export function Hover({ sessionId, squeaky, t }: Props) {
  const view = useSyncExternalStore(squeaky.subscribe, () => squeaky.getSnapshot().view)
  const project = projectOf(view, sessionId)
  if (view === null || project === undefined || project.report === null || project.report.state === 'missing') return null
  const { report, working } = project
  const group = groupOf(project)
  if (group === 'nothing' || group === 'waiting') return null
  const say = sayFor(t, view.mac)
  return (
    <div className="ksq-hover" data-safe={group === 'backedUp' && !working || undefined}>
      {GLYPHS[working ? 'unknown' : group]}
      <div>
        <div>{say(working ? 'hover.atWork' : `hover.${group}`)}</div>
        <div>{working ? say('hover.atWorkText') : statement(say, report)}</div>
      </div>
    </div>
  )
}
