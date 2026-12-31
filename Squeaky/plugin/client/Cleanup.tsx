/** Temporary files of threads, and what goes at regular times. */
import { useRef, useState } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { cleanUp, clearTemporary, type Gone } from './actions.ts'
import { ago, moment, size } from './format.ts'
import type { Key } from './locales.ts'
import { Caution, Group, Question, Row, SelectRow, SwitchRow, useAlive, useNow, type Shared } from './parts.tsx'
import { wrong } from './says.ts'
import type { Problem } from './state.ts'
import type { CleanupState, Often, Preview, Settings, Tidied, View } from './types.ts'

const OFTEN = ['off', 'daily', 'weekly', 'monthly'] as const satisfies readonly Often[]
const AGES = [0, 7, 14, 30, 90] as const
const LIMITS = [
  { field: 'threadsAfter', title: 'threadsAfter', hint: 'threadsAfterHint' },
  { field: 'projectsAfter', title: 'projectsAfter', hint: 'projectsAfterHint' },
  { field: 'cachesAfter', title: 'cachesAfter', hint: 'cachesAfterHint' },
] as const satisfies readonly { field: keyof Settings, title: Key, hint: Key }[]

export function Cleanup({ say, squeaky, settings, writable, change, view, gone }: Shared & { view: View, gone: Gone }) {
  const now = useNow()
  const [asking, setAsking] = useState(false)
  const { temporary, cleanup } = view
  const age = (days: number) => AGES.some(age => age === days) ? say(`after${days as typeof AGES[number]}`) : say('afterDays', { count: days })
  return (
    <>
      <Group title={say('temporary')}>
        <div className="ksq-card">
          <SwitchRow say={say} title={say('own')} hint={say('ownHint')} checked={settings.scratch} disabled={!writable} save={next => change('scratch', next)} />
          <SwitchRow say={say} title={say('scripts')} hint={say('scriptsHint')} checked={settings.scripts} disabled={!writable} save={next => change('scripts', next)} />
          <Row title={say('inUse')} hint={temporary.threads === 0 ? say('inUseNone') : say.count('inUse', temporary.threads, { size: size(temporary.bytes) })}>
            <Button variant="outline" size="sm" disabled={temporary.threads === 0} onClick={() => { void clearTemporary(squeaky, say) }}>{say('clear')}</Button>
          </Row>
        </div>
      </Group>
      <Group title={say('regular')}>
        <div className="ksq-card">
          <SelectRow say={say} title={say('often')} disabled={!writable} value={settings.cleanup} options={OFTEN.map(id => ({ id, label: say(id) }))}
            hint={cleanup.next === null || settings.cleanup === 'off' ? say('oftenOff') : say('oftenNext', { time: moment(cleanup.next, now) })}
            save={next => change('cleanup', next)} />
          {LIMITS.map(({ field, title, hint }) => (
            <SelectRow key={field} say={say} title={say(title)} hint={say(hint)} disabled={!writable} value={String(settings[field])}
              options={[...new Set([...AGES, settings[field]])].map(days => ({ id: String(days), label: age(days) }))}
              save={next => change(field, Number(next))} />
          ))}
          <Row title={say('nowTitle')} hint={say('nowHint')}>
            <Button variant="outline" size="sm" disabled={cleanup.running} onClick={() => { setAsking(true) }}>{say('now')}</Button>
          </Row>
          {cleanup.running && <div className="ksq-row"><p className="ksq-hint ksq-going" role="status"><StateDot state="ongoing" />{say('cleaning')}</p></div>}
        </div>
      </Group>
      {cleanup.last !== null && <Last say={say} last={cleanup.last} now={now} />}
      {asking && <Now say={say} squeaky={squeaky} gone={gone} onClose={() => { setAsking(false) }} />}
    </>
  )
}

/** The parts of a cleanup that there was something to do for. */
function parts(say: Shared['say'], start: 'goes' | 'did', { threads, projects, caches, leftovers }: Tidied): { text: string, bytes: number, names: string[] }[] {
  const sum = (items: Tidied['projects']) => items.reduce((sum, { bytes }) => sum + bytes, 0)
  return [
    ...threads > 0 ? [{ text: say.count(`${start}.threads`, threads), bytes: 0, names: [] }] : [],
    ...projects.length > 0 ? [{ text: say.count(`${start}.projects`, projects.length), bytes: sum(projects), names: projects.map(({ title }) => title) }] : [],
    ...caches.length > 0 ? [{ text: say.count(`${start}.caches`, caches.length), bytes: sum(caches), names: caches.map(({ title }) => title) }] : [],
    ...leftovers.count > 0 ? [{ text: say(`${start}.leftovers`), bytes: leftovers.bytes, names: [] }] : [],
  ]
}

function Parts({ say, items }: Pick<Shared, 'say'> & { items: ReturnType<typeof parts> }) {
  return (
    <ul className="ksq-parts">
      {items.map(({ text, bytes, names }) => (
        <li key={text}>
          <span>{text}{names.length > 0 && <span className="ksq-hint">{say.names(names, names.length, 6)}</span>}</span>
          {bytes > 0 && <span className="ksq-figure">{size(bytes)}</span>}
        </li>
      ))}
    </ul>
  )
}

function Waiting({ say, waiting }: Pick<Shared, 'say'> & Pick<Tidied, 'waiting'>) {
  if (waiting.length === 0) return null
  return (
    <div className="ksq-hint">
      <p>{say('waits')}</p>
      <ul>{waiting.map(({ title, path, why }) => <li key={path}>{title}: {say(`why.${why}`)}</li>)}</ul>
    </div>
  )
}

function Last({ say, last, now }: Pick<Shared, 'say'> & { last: NonNullable<CleanupState['last']>, now: number }) {
  const items = parts(say, 'did', last)
  return (
    <Group title={say('last')} hint={ago(last.at, now)}>
      <div className="ksq-card ksq-last">
        {items.length === 0 ? <p>{say('lastNothing')}</p> : <Parts say={say} items={items} />}
        {last.later > 0 && <p className="ksq-hint">{say.count('did.later', last.later)}</p>}
        {last.failed > 0 && <p className="ksq-error">{say.count('did.failed', last.failed)}</p>}
        <Waiting say={say} waiting={last.waiting} />
      </div>
    </Group>
  )
}

/** Looks for what can go, shows it, and asks. */
function Now({ say, squeaky, gone, onClose }: Pick<Shared, 'say' | 'squeaky'> & { gone: Gone, onClose: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [problem, setProblem] = useState<Problem | null>(null)
  const alive = useAlive()
  const asked = useRef(false)
  if (!asked.current) {
    asked.current = true
    void squeaky.act('cleanup.preview', {}).then((answer) => {
      if (!alive()) return
      if (answer.ok) setPreview(answer.value)
      else setProblem(answer.error)
    })
  }
  const items = preview === null ? [] : parts(say, 'goes', preview)
  const nothing = preview !== null && items.length === 0
  return (
    <Question say={say} danger title={say(nothing ? 'previewNothing' : 'previewTitle')} onClose={onClose}
      {...nothing || problem !== null ? {} : { confirm: say('previewUse'), disabled: preview === null, onConfirm: () => {
        onClose()
        if (preview !== null) void cleanUp(squeaky, say, preview.ticket, gone)
      } }}>
      {problem !== null && <Caution alert>{wrong(say, problem)}</Caution>}
      {preview === null && problem === null && <p className="ksq-going" role="status"><StateDot state="ongoing" />{say('looksThrough')}</p>}
      {nothing && <p>{say('previewNothingText')}</p>}
      {items.length > 0 && <Parts say={say} items={items} />}
      {preview !== null && <Waiting say={say} waiting={preview.waiting} />}
    </Question>
  )
}
