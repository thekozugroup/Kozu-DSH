/** Temporary files of threads, and what goes at regular times. */
import { useEffect, useState } from 'react'
import { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { cleanUp, clearCaches, clearTemporary, type Gone } from './actions.ts'
import { partsOf, type Part } from './facts.ts'
import { ago, day, moment, short, size, sum, type Say } from './format.ts'
import type { Key } from './locales.ts'
import { Act, Caution, Few, Going, Group, Question, Row, SelectRow, SwitchRow, useAnswer, useNow, type Shared } from './parts.tsx'
import { waitsFor, wrong } from './says.ts'
import type { CleanupState, Often, Settings, Tidied, View } from './types.ts'

const OFTEN = ['off', 'daily', 'weekly', 'monthly'] as const satisfies readonly Often[]
const AGES = [0, 7, 14, 30, 90] as const
const LIMITS = [
  { field: 'threadsAfter', title: 'threadsAfter', hint: 'threadsAfterHint' },
  { field: 'projectsAfter', title: 'projectsAfter', hint: 'projectsAfterHint' },
  { field: 'cachesAfter', title: 'cachesAfter', hint: 'cachesAfterHint' },
] as const satisfies readonly { field: keyof Settings, title: Key, hint: Key }[]

export function Cleanup({ view, gone, ...shared }: Shared & { view: View, gone: Gone }) {
  const { say, settings, writable, change } = shared
  const now = useNow()
  const { temporary: { moved }, cleanup } = view
  const age = (days: number) => AGES.some(age => age === days) ? say(`after${days as typeof AGES[number]}`) : say('afterDays', { count: days })
  return (
    <>
      <Group title={say('temporary')}>
        <div className="ksq-card">
          <SwitchRow say={say} title={say('own')} hint={say('ownHint')} checked={settings.scratch} disabled={!writable} save={next => change('scratch', next)} />
          <SwitchRow say={say} title={say('scripts')} hint={say('scriptsHint')} checked={settings.scripts} disabled={!writable} save={next => change('scripts', next)} />
          {moved !== null && <Row title={say('moved')} hint={say('movedLine', { names: say.names(moved.names, moved.names.length, 4), time: ago(moved.at, now) })} />}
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
        </div>
      </Group>
      <Now {...shared} view={view} gone={gone} />
      {cleanup.last !== null && <Last say={say} last={cleanup.last} now={now} home={view.home} />}
    </>
  )
}

/** What can go without waiting for its time. */
function Now({ say, squeaky, view: { temporary: { held }, projects, cleanup }, gone }: Shared & { view: View, gone: Gone }) {
  const [asking, setAsking] = useState<'caches' | 'old' | null>(null)
  const close = () => { setAsking(null) }
  const caches = projects.flatMap(({ report }) => report === null || report.cacheBytes === 0 ? [] : [{ bytes: report.cacheBytes }])
  const none = held !== null && held.threads === 0
  return (
    <Group title={say('nowTitle')}>
      <div className="ksq-card">
        <Row title={say('temporaryNow')} hint={held === null ? say('measuring') : none ? say('temporaryNone') : say.count('temporaryNow', held.threads, { size: size(held.bytes) })}>
          <Act variant="outline" size="sm" waits={held === null || none} aria-label={say('clearTemporary')} onClick={() => { void clearTemporary(squeaky, say) }}>{say('clear')}</Act>
        </Row>
        <Row title={say('cachesNow')} hint={caches.length === 0 ? say('cachesNowHint') : say.count('cachesNow', caches.length, { size: size(sum(caches)) })}>
          <Act variant="outline" size="sm" aria-label={say('chooseCachesOf')} onClick={() => { setAsking('caches') }}>{say('chooseCaches')}</Act>
        </Row>
        <Row title={say('oldNow')} hint={cleanup.running ? <Going>{say('cleaning')}</Going> : say('oldNowHint')}>
          <Act variant="outline" size="sm" waits={cleanup.running} onClick={() => { setAsking('old') }}>{say('now')}</Act>
        </Row>
      </div>
      {asking === 'caches' && <Caches say={say} squeaky={squeaky} onClose={close} />}
      {asking === 'old' && <Old say={say} squeaky={squeaky} gone={gone} onClose={close} />}
    </Group>
  )
}

function Parts({ say, items }: { say: Say, items: readonly Part[] }) {
  return items.map(({ text, bytes, items }) => (
    <div key={text} className="ksq-part">
      <p><span>{text}</span>{bytes > 0 && <span className="ksq-figure">{size(bytes)}</span>}</p>
      {items.length > 0 && (
        <Few say={say} className="ksq-names" items={items.map((item, index) => ({ ...item, index }))}>
          {({ title, beside, index }) => <li key={index}><span>{title}</span><span>{beside}</span></li>}
        </Few>
      )}
    </div>
  ))
}

/** Archived projects that need a look, and why. */
function Waiting({ say, waiting }: { say: Say } & Pick<Tidied, 'waiting'>) {
  if (waiting.length === 0) return null
  return (
    <div className="ksq-part">
      <p>{say('waits')}</p>
      <Few say={say} className="ksq-names" items={waiting}>{project => <li key={project.path} data-long=""><span>{project.title}</span><span>{waitsFor(say, project)}</span></li>}</Few>
    </div>
  )
}

function Last({ say, last, now, home }: { say: Say, last: NonNullable<CleanupState['last']>, now: number, home: string }) {
  const items = partsOf(say, 'did', last)
  return (
    <Group title={say('last')} hint={ago(last.at, now)}>
      <div className="ksq-card ksq-last">
        {items.length === 0 ? <p>{say('lastNothing')}</p> : <Parts say={say} items={items} />}
        {last.later > 0 && <p className="ksq-hint">{say.count('did.later', last.later)}</p>}
        {last.failed.length > 0 && (
          <div className="ksq-part">
            <p>{say.count('did.failed', last.failed.length)}</p>
            <Few say={say} className="ksq-names" items={last.failed.map((item, index) => ({ ...item, index }))}>
              {({ title, index, ...failure }) => <li key={index} data-long=""><span>{short(title, home)}</span><span>{wrong(say, failure)}</span></li>}
            </Few>
          </div>
        )}
        <Waiting say={say} waiting={last.waiting} />
      </div>
    </Group>
  )
}

/** Looks for what is old enough, shows it, and asks. */
function Old({ say, squeaky, gone, onClose }: Pick<Shared, 'say' | 'squeaky'> & { gone: Gone, onClose: () => void }) {
  const answer = useAnswer(() => squeaky.act('cleanup.preview', {}))
  if (answer === null) return <Question say={say} danger waits title={say('previewTitle')} confirm={say('previewUse')} onClose={onClose}><Going>{say('looksThrough')}</Going></Question>
  if (!answer.ok) return <Question say={say} title={say('previewFailed')} about={<p>{wrong(say, answer.error)}</p>} onClose={onClose} />
  const { ticket, first, waiting } = answer.value
  const items = partsOf(say, 'goes', answer.value)
  if (items.length === 0) {
    return (
      <Question say={say} title={say(waiting.length === 0 ? 'previewNothing' : 'previewStuck')} onClose={onClose}
        about={waiting.length === 0 && <p>{first === null ? say('previewNothingText') : say('previewFirst', { day: day(first) })}</p>}>
        <Waiting say={say} waiting={waiting} />
      </Question>
    )
  }
  return (
    <Question say={say} danger title={say('previewTitle')} confirm={say('previewUse')} onClose={onClose} onConfirm={() => {
      onClose()
      void cleanUp(squeaky, say, ticket, gone)
    }} about={<Parts say={say} items={items} />}>
      <Waiting say={say} waiting={waiting} />
    </Question>
  )
}

/** Measures the caches of every project, and asks which of them may go. */
function Caches({ say, squeaky, onClose }: Pick<Shared, 'say' | 'squeaky'> & { onClose: () => void }) {
  const answer = useAnswer(() => squeaky.act('caches', {}))
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => { if (answer?.ok === true) setPicked(new Set(answer.value.map(({ id }) => id))) }, [answer])
  if (answer === null) return <Question say={say} danger waits title={say('cachesTitle')} confirm={say('clear')} onClose={onClose}><Going>{say('measuring')}</Going></Question>
  if (!answer.ok) return <Question say={say} title={say('previewFailed')} about={<p>{wrong(say, answer.error)}</p>} onClose={onClose} />
  if (answer.value.length === 0) return <Question say={say} title={say('cachesNothing')} about={<p>{say('cachesNothingText')}</p>} onClose={onClose} />
  const chosen = answer.value.filter(({ id }) => picked.has(id))
  return (
    <Question say={say} danger title={say('cachesTitle')} confirm={say('clear')} waits={chosen.length === 0} onClose={onClose} about={<p>{say('cachesText')}</p>} onConfirm={() => {
      onClose()
      void clearCaches(squeaky, say, chosen.map(({ id }) => id))
    }}>
      <ul className="ksq-picks" role="list" aria-label={say('cachesList')}>
        {answer.value.map(({ id, title, bytes }) => (
          <li key={id}>
            <Checkbox label={title} checked={picked.has(id)} onChange={(on) => { setPicked(new Set(on ? [...picked, id] : [...picked].filter(other => other !== id))) }} />
            <span className="ksq-figure">{size(bytes)}</span>
          </li>
        ))}
      </ul>
      <p className="ksq-hint" role="status">{say('inAll', { size: size(sum(chosen)) })}</p>
    </Question>
  )
}
