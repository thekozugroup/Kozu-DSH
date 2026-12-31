/** Everything that is known about one project, and what can be done with it. */
import { useState, type RefObject } from 'react'
import { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { clearCaches, discard } from './actions.ts'
import type { Fact } from './facts.ts'
import { figure, last } from './format.ts'
import { Act, Question, type Shared } from './parts.tsx'
import type { Project, Report } from './types.ts'

export function Details({ id, project, facts, arrow, ...shared }: Shared & { id: string, project: Project, facts: readonly Fact[], arrow: RefObject<HTMLButtonElement | null> }) {
  const { say, squeaky, writable } = shared
  const [picking, setPicking] = useState<Report | null>(null)
  const { title, report, doing } = project
  const start = (action: NonNullable<Fact['action']>) => {
    if (report === null) return
    if (action === 'countPrivate') return setPicking(report)
    // The button goes away with what it is for.
    arrow.current?.focus()
    if (action === 'clear') void clearCaches(squeaky, say, [project.id])
    else void discard(squeaky, say, project, report.scratch.map(({ path }) => path))
  }
  return (
    <>
      <dl id={id} className="ksq-details">
        {facts.map(({ key, id, what, note, action }, index) => (
          <div key={`${key}${index}`} className="ksq-fact">
            <dt>{say(key)}</dt>
            <dd>
              <div>{id != null && <><code>{id.slice(0, 7)}</code> </>}{what}{note !== undefined && <div className="ksq-hint">{note}</div>}</div>
              {action !== undefined && (action !== 'countPrivate' || writable) && (
                <Act variant="outline" size="sm" waits={doing === 'removing' || doing === 'clearing'} aria-label={say(`${action}Of`, { name: title })}
                  onClick={() => { start(action) }}>{say(action)}</Act>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {picking !== null && <PickNames {...shared} report={picking} onClose={() => { setPicking(null) }} />}
    </>
  )
}

/** Files that Squeaky did not recognize as private. */
function PickNames({ say, settings: { ownNames }, change, report, onClose }: Shared & { report: Report, onClose: () => void }) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [problem, setProblem] = useState<string | null>(null)
  const { names = [], count = 0 } = report.reasons.find(({ kind }) => kind === 'untracked') ?? {}
  const save = () => {
    void change('ownNames', [...new Set([...ownNames, ...picked])]).then((saved) => {
      if (saved) onClose()
      else setProblem(say('notSaved'))
    })
  }
  return (
    <Question say={say} title={say('pickTitle')} about={<p>{say('pickText')}</p>} confirm={say('pick')} waits={picked.size === 0} onConfirm={save} onClose={onClose}>
      <ul className="ksq-picks" role="list">
        {[...new Set(names.map(last))].map((name, index) => (
          <li key={name}>
            <Checkbox label={name} checked={picked.has(name)} modalAutofocus={index === 0} onChange={(on) => {
              setPicked(new Set(on ? [...picked, name] : [...picked].filter(other => other !== name)))
            }} />
          </li>
        ))}
      </ul>
      {count > names.length && <p className="ksq-hint">{say('pickMore', { count: figure(count) })}</p>}
      {problem !== null && <p className="ksq-error" role="alert">{problem}</p>}
    </Question>
  )
}
