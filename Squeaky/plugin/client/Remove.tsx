/** The question before projects go to the Trash. It names everything that would be gone for good. */
import { useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { quietly } from './actions.ts'
import { listed, sentences, size, sum, type Say } from './format.ts'
import { Caution, Few, Question, ShowAll, type Shared } from './parts.tsx'
import { loses } from './says.ts'
import type { Project } from './types.ts'

/** So many names fit into a few lines. */
const MOST = 8

export function RemoveQuestion({ say, squeaky, projects, onConfirm, onClose }: Pick<Shared, 'say' | 'squeaky'> & { projects: readonly Project[], onConfirm: () => void, onClose: () => void }) {
  const [first] = projects
  const several = projects.length > 1
  const going = projects.flatMap(({ title, report }) => report === null ? [] : [{ title, report }])
  const hosts = [...new Set(going.flatMap(({ report }) => report.hosts))]
  const threads = projects.reduce((sum, project) => sum + project.threads.length, 0)
  const caches = going.reduce((sum, { report }) => sum + report.cacheBytes, 0)
  const traces = sum(going.map(({ report }) => report.traces))
  const lost = going.map(({ title, report }) => ({ title, path: report.path, names: loses(say, report) })).filter(({ names }) => names.length > 0)
  const services = [...new Set(going.flatMap(({ report }) => report.syncedBy ?? []))]
    .map(service => ({ service, names: going.filter(({ report }) => report.syncedBy === service).map(({ title }) => say('quoted', { name: title })) }))
  const beside = sentences(
    threads > 0 && say.count('removeThreads', threads), caches > 0 && say('removeCaches', { size: size(caches) }), traces > 0 && say('removeTraces', { size: size(traces) }))
  return (
    <Question say={say} danger title={say.count('remove', projects.length, { name: first?.title ?? '' })} confirm={say('remove')} onConfirm={onConfirm} onClose={onClose}
      about={
        <>
          <p>{sentences(hosts.length > 0 ? say('on.server', { hosts: listed(hosts) }) : say('on.some'), say.count('removeText', projects.length))}</p>
          {lost.length > 0 && (
            <Caution>
              <p>{say('removeLose')}</p>
              <ul className="ksq-lost">{lost.map(({ title, path, names }) => <li key={path}><Lost say={say} title={several ? title : null} names={names} /></li>)}</ul>
              {!several && first !== undefined && (
                <Button variant="outline" size="sm" onClick={() => { void quietly(squeaky, say, 'reveal', { id: first.id }) }}>{say('reveal')}</Button>
              )}
            </Caution>
          )}
          {services.map(({ service, names }) => <Caution key={service}><p>{say.count('removeSynced', names.length, { names: listed(names), service })}</p></Caution>)}
          {beside !== '' && <p className="ksq-hint">{beside}</p>}
        </>
      }>
      {several && (
        <div role="group" aria-label={say('removeList')}>
          <Few say={say} className="ksq-names" items={going}>{({ title, report }) => <li key={report.path}><span>{title}</span><span>{size(report.bytes)}</span></li>}</Few>
        </div>
      )}
    </Question>
  )
}

function Lost({ say, title, names }: { say: Say, title: string | null, names: readonly string[] }) {
  const [all, setAll] = useState(false)
  const text = useRef<HTMLSpanElement>(null)
  return (
    <>
      <span ref={text} tabIndex={-1}>{title !== null && <strong>{title}: </strong>}{say.names(names, names.length, all ? names.length : MOST)}</span>
      {!all && names.length > MOST && <> <ShowAll say={say} count={names.length} onClick={() => { text.current?.focus(); setAll(true) }} /></>}
    </>
  )
}
