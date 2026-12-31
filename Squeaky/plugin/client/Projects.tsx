/** Which projects are backed up, and removing those that nobody needs here any more. */
import { useCallback, useId, useRef, useState, type ReactNode } from 'react'
import {
  Button, Checkbox, IconCheckCircleOutlineRegular, IconChevronDownOutlineRegular, IconEllipsisOutlineRegular, IconFolderCloseRegular, IconQuestionOutlineRegular,
  IconRefreshOutlineRegular, IconSparkleRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, isBehindModal, Menu, MenuItemButton, PathLabel, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { quietly, remove, restore, tidy } from './actions.ts'
import { ago, listed, parent, short, size } from './format.ts'
import type { Key } from './locales.ts'
import { Caution, Group, openWithArrow, Question, Row, SwitchRow, useNow, type Shared } from './parts.tsx'
import { cacheBytes, groupOf, loses, losesCount, matched, nameOf, removable, statement, stays, wrong, type Group as GroupName } from './says.ts'
import type { Item, Project, Removed, Report, View } from './types.ts'

const GROUPS: readonly { name: GroupName, title: Key, hint?: Key }[] = [
  { name: 'backedUp', title: 'group.backedUp', hint: 'group.backedUp.hint' },
  { name: 'notBackedUp', title: 'group.notBackedUp', hint: 'group.notBackedUp.hint' },
  { name: 'unknown', title: 'group.unknown' },
  { name: 'nothing', title: 'group.nothing' },
  { name: 'waiting', title: 'group.waiting' },
]

/** What frees the most comes first. */
const largest = (a: Project, b: Project) => (b.report?.bytes ?? 0) - (a.report?.bytes ?? 0)
/** What somebody works on comes first. */
const latest = (a: Project, b: Project) => b.usedAt - a.usedAt

export function Projects({ view, ...shared }: Shared & { view: View }) {
  const { say, squeaky, settings, writable, change } = shared
  const { scrubMode } = settings
  return (
    <>
      <div className="ksq-card">
        <SwitchRow say={say} title={say('scrub')} hint={say('scrubHint')} checked={scrubMode} disabled={!writable} save={next => change('scrubMode', next)} />
        {scrubMode && <Status say={say} squeaky={squeaky} view={view} />}
      </div>
      {scrubMode && <List view={view} {...shared} />}
      <Recent view={view} {...shared} />
      {scrubMode && <Names {...shared} />}
    </>
  )
}

/** How many are backed up, or how far the check is. */
function Status({ say, squeaky, view }: Pick<Shared, 'say' | 'squeaky'> & { view: View }) {
  const now = useNow()
  const { projects, checking } = view
  const total = projects.length
  const count = projects.filter(project => groupOf(project) === 'backedUp').length
  const checked = Math.min(...projects.flatMap(({ report }) => report === null ? [] : [report.checkedAt]))
  const summary = total === 1 ? say(count === 1 ? 'summary.only' : 'summary.onlyNot')
    : say(count === 0 ? 'summary.none' : count === total ? 'summary.all' : 'summary.some', { count, total })
  if (total === 0) return <div className="ksq-row"><p className="ksq-hint">{say('noProjects')}</p></div>
  return (
    <div className="ksq-row">
      <div className="ksq-row-text">
        <div className="ksq-row-title" role="status">{checking === null || projects.some(({ report }) => report !== null) ? summary : say('looking')}</div>
        {checking === null
          ? Number.isFinite(checked) && <div className="ksq-hint">{say('checked', { time: ago(checked, now) })}</div>
          : (
              <>
                <div className="ksq-hint">{say('checking', { done: Math.min(checking.done + 1, checking.of), of: checking.of })}</div>
                <div className="ksq-progress" role="progressbar" aria-label={say('looking')} aria-valuemin={0} aria-valuemax={checking.of} aria-valuenow={checking.done}>
                  <span style={{ inlineSize: `${100 * checking.done / checking.of}%` }} />
                </div>
              </>
            )}
      </div>
      <Button variant="outline" size="sm" icon={<IconRefreshOutlineRegular />} disabled={checking !== null}
        onClick={() => { void quietly(squeaky, say, 'check', {}) }}>{say('checkAgain')}</Button>
    </div>
  )
}

function List({ say, squeaky, view }: Shared & { view: View }) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  /** What the question is about. It must not change while somebody reads it. */
  const [asking, setAsking] = useState<readonly Project[] | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  // One that is not backed up any more drops out.
  const free = view.projects.filter(project => removable(project) && project.doing !== 'removing').sort(largest)
  const chosen = free.filter(({ id }) => picked.has(id))
  const bytes = chosen.reduce((sum, { report }) => sum + (report?.bytes ?? 0), 0)
  const pick = (id: string, on: boolean) => {
    const next = new Set(chosen.map(({ id }) => id))
    if (on) next.add(id)
    else next.delete(id)
    setPicked(next)
  }
  const all = chosen.length === free.length
  return (
    <>
      {GROUPS.map(({ name, title, hint }) => {
        const projects = view.projects.filter(project => groupOf(project) === name).sort(name === 'backedUp' ? largest : latest)
        if (projects.length === 0) return null
        return (
          <Group key={name} title={say(title)} hint={hint && say(hint)} {...name === 'backedUp' && { titleRef: heading }}
            action={name === 'backedUp' && free.length > 1 && (
              <button type="button" className="ksq-link" onClick={() => { setPicked(new Set(all ? [] : free.map(({ id }) => id))) }}>
                {say(all ? 'selectNone' : 'selectAll')}
              </button>
            )}>
            <ul className="ksq-card" role="list">
              {projects.map(project => (
                <ProjectRow key={project.id} say={say} squeaky={squeaky} view={view} project={project} group={name} heading={heading}
                  picked={picked.has(project.id)} onPick={on => { pick(project.id, on) }} onRemove={() => { setAsking([project]) }} />
              ))}
            </ul>
          </Group>
        )
      })}
      {view.elsewhere > 0 && <p className="ksq-hint ksq-aside">{say.count('elsewhere', view.elsewhere)}</p>}
      {chosen.length > 0 && (
        <div className="ksq-bar">
          <span role="status">{say.count('selected', chosen.length)}{bytes > 0 && ` · ${size(bytes)}`}</span>
          <Button variant="outline" icon={<IconTrashOutlineRegular />} onClick={() => { setAsking(chosen) }}>{say('moveToTrash')}</Button>
        </div>
      )}
      {asking !== null && (
        <RemoveQuestion say={say} projects={asking} onClose={() => { setAsking(null) }} onConfirm={() => {
          setAsking(null)
          setPicked(new Set())
          heading.current?.focus()
          void remove(squeaky, say, asking)
        }} />
      )}
    </>
  )
}

const GLYPHS: Record<GroupName, ReactNode> = {
  backedUp: <IconCheckCircleOutlineRegular size={16} />,
  notBackedUp: <IconWarningOutlineRegular size={16} />,
  unknown: <IconQuestionOutlineRegular size={16} />,
  nothing: <IconFolderCloseRegular size={16} />,
  waiting: <IconFolderCloseRegular size={16} />,
}

function ProjectRow({ say, squeaky, view, project, group, picked, onPick, onRemove, heading }: Pick<Shared, 'say' | 'squeaky'> & {
  view: View, project: Project, group: GroupName, picked: boolean, onPick: (on: boolean) => void, onRemove: () => void, heading: React.RefObject<HTMLHeadingElement | null>
}) {
  const id = useId()
  const now = useNow()
  const [open, setOpen] = useState(false)
  const { title, path, report, doing, problem, usedAt } = project
  const moving = doing === 'removing' || doing === 'clearing'
  // The element leaves the page after this, while it can still hold the focus.
  const row = useRef<HTMLLIElement>(null)
  const bind = useCallback((next: HTMLLIElement | null) => {
    const gone = row.current
    row.current = next
    if (next === null && gone?.contains(gone.ownerDocument.activeElement) && heading.current?.isConnected && !isBehindModal(heading.current)) heading.current.focus()
  }, [heading])
  const why = stays(say, project)
  const said = doing === 'removing' || doing === 'clearing' ? say(doing) : statement(say, project)
  return (
    <li ref={bind} className="ksq-item" data-group={group} aria-busy={moving || undefined}>
      <div className="ksq-item-main">
        {removable(project) && !moving
          ? <Checkbox label={title} checked={picked} onChange={onPick} />
          : <span className="ksq-name">{doing !== null && doing !== 'waiting' ? <StateDot state="ongoing" size={16} /> : GLYPHS[group]}<span>{title}</span></span>}
        <div className="ksq-where">
          <PathLabel path={short(path, view.home)} />
          <span>{[report !== null && report.bytes > 0 ? `${size(report.bytes)}${report.partial ? '+' : ''}` : '', say('used', { time: ago(usedAt, now) })].filter(Boolean).join(' · ')}</span>
        </div>
        <p className="ksq-said">{said}{why !== null && group === 'backedUp' && !moving && ` ${say('staysHere', { why })}`}</p>
        {problem !== null && !moving && <p className="ksq-error" role="alert">{wrong(say, problem)}</p>}
      </div>
      <Button size="sm" className="ksq-icon" icon={<IconChevronDownOutlineRegular />} aria-label={say('details', { name: title })} aria-expanded={open}
        aria-controls={open ? id : undefined} disabled={report === null} onClick={() => { setOpen(!open) }} />
      <More say={say} squeaky={squeaky} project={project} busy={moving} onRemove={onRemove} />
      {open && report !== null && <Details id={id} say={say} squeaky={squeaky} project={project} report={report} now={now} />}
    </li>
  )
}

function More({ say, squeaky, project, busy, onRemove }: Pick<Shared, 'say' | 'squeaky'> & { project: Project, busy: boolean, onRemove: () => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const { id, title, report } = project
  const caches = cacheBytes(report)
  const then = (work: () => void) => () => {
    setOpen(false)
    // A dialog gives the focus back to what had it, and the menu is gone by then.
    button.current?.focus()
    work()
  }
  return (
    <Menu open={open} onClose={() => { setOpen(false) }} align="end" portal autoFocus anchor={
      <Button ref={button} size="sm" className="ksq-icon" icon={<IconEllipsisOutlineRegular />} aria-label={say('more', { name: title })} aria-haspopup="menu" aria-expanded={open}
        disabled={busy} onClick={() => { setOpen(!open) }} onKeyDown={openWithArrow(open, setOpen)} />
    }>
      <MenuItemButton icon={<IconRefreshOutlineRegular size={16} />} onSelect={then(() => { void quietly(squeaky, say, 'check', { ids: [id] }) })}>{say('checkAgain')}</MenuItemButton>
      <MenuItemButton icon={<IconFolderCloseRegular size={16} />} disabled={report?.state === 'missing'} onSelect={then(() => { void quietly(squeaky, say, 'reveal', { id }) })}>{say('reveal')}</MenuItemButton>
      {caches > 0 && (
        <MenuItemButton icon={<IconSparkleRegular size={16} />} onSelect={then(() => { void tidy(squeaky, say, project, 'clear') })}>{say('clearCachesOf', { size: size(caches) })}</MenuItemButton>
      )}
      <MenuItemButton danger separatorBefore icon={<IconTrashOutlineRegular size={16} />} disabled={!removable(project)}
        disabledReason={removable(project) ? undefined : stays(say, project) ?? say('onlyBackedUp')} onSelect={then(onRemove)}>{say('moveToTrash')}</MenuItemButton>
    </Menu>
  )
}

const Commit = ({ id }: { id: string }) => <code>{id.slice(0, 7)}</code>

function Details({ id, say, squeaky, project, report, now }: Pick<Shared, 'say' | 'squeaky'> & { id: string, project: Project, report: Report, now: number }) {
  const { commit, push, server, reasons, private: secrets, onlyHere, onlyHereCount, tags, exposed, scratch, caches } = report
  const files = (items: readonly Item[], total = items.length) => say.names(items.map(nameOf), total, 6)
  const fact = (key: Key, what: ReactNode, note?: ReactNode, action?: ReactNode) => (
    <div className="ksq-fact">
      <dt>{say(key)}</dt>
      <dd><div>{what}</div>{note !== undefined && <div className="ksq-hint">{note}</div>}</dd>
      {action}
    </div>
  )
  const busy = project.doing === 'removing' || project.doing === 'clearing'
  const missing = reasons.filter(({ names }) => names.length > 0)
  return (
    <dl id={id} className="ksq-details">
      {report.state !== 'noGit' && report.state !== 'empty' && report.state !== 'missing' && (
        <>
          {fact('fact.commit', commit === null ? say('none') : <><Commit id={commit.id} /> {say('commitLine', { subject: commit.subject, time: ago(commit.at, now) })}</>)}
          {fact('fact.push', push === null ? say('never') : <><Commit id={push.id} /> {ago(push.at, now)}</>)}
          {server !== null && fact('fact.server',
            <>{server.id !== null && <Commit id={server.id} />} {matched(say, server)}</>,
            say('serverLine', { project: `${server.host}/${server.project}`, branch: server.branch }))}
        </>
      )}
      {missing.map(({ kind, names, count }) => <div key={kind} className="ksq-fact"><dt>{say(`kind.${kind}` as Key)}</dt><dd>{say.names(names, count, 6)}</dd></div>)}
      {secrets.length > 0 && fact('fact.private', files(secrets), say('privateNote'))}
      {exposed.length > 0 && fact('fact.exposed', say.names(exposed, exposed.length, 6), say('exposedNote'))}
      {onlyHereCount > 0 && fact('fact.others', files(onlyHere, onlyHereCount))}
      {tags.length > 0 && fact('fact.tags', say.names(tags, tags.length, 6), say('tagsNote'))}
      {scratch.length > 0 && fact('fact.scratch', files(scratch), say('scratchNote'), (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { void tidy(squeaky, say, project, 'discard', scratch.map(({ path }) => path)) }}>{say('discard')}</Button>
      ))}
      {caches.length > 0 && fact('fact.caches', files(caches), size(cacheBytes(report)), (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { void tidy(squeaky, say, project, 'clear') }}>{say('clear')}</Button>
      ))}
    </dl>
  )
}

function RemoveQuestion({ say, projects, onConfirm, onClose }: Pick<Shared, 'say'> & { projects: readonly Project[], onConfirm: () => void, onClose: () => void }) {
  const [first] = projects
  const reports = projects.flatMap(({ title, report }) => report === null ? [] : [{ title, report }])
  const hosts = [...new Set(reports.flatMap(({ report: { server } }) => server === null ? [] : [server.host]))]
  const threads = projects.reduce((sum, project) => sum + project.threads.length, 0)
  const caches = projects.reduce((sum, { report }) => sum + cacheBytes(report), 0)
  const lost = reports.filter(({ report }) => losesCount(report) > 0)
  const synced = reports.filter(({ report }) => report.syncedBy !== null)
  return (
    <Question say={say} danger title={say.count('remove', projects.length, { name: first?.title ?? '' })} confirm={say('remove')} onConfirm={onConfirm} onClose={onClose}>
      <p>{say.count('removeText', projects.length, { hosts: listed(hosts) })}</p>
      {threads + caches > 0 && (
        <p className="ksq-hint">{[threads > 0 && say.count('removeThreads', threads), caches > 0 && say('removeCaches', { size: size(caches) })].filter(Boolean).join(' ')}</p>
      )}
      {projects.length > 1 && <ul className="ksq-names">{reports.map(({ title, report }) => <li key={report.path}><span>{title}</span><span>{size(report.bytes)}</span></li>)}</ul>}
      {lost.length > 0 && (
        <Caution>
          <p>{say('removeLose')}</p>
          <ul>
            {lost.map(({ title, report }) => (
              <li key={report.path}>{projects.length > 1 && <strong>{title}: </strong>}{say.names(loses(say, report), losesCount(report), 8)}</li>
            ))}
          </ul>
        </Caution>
      )}
      {synced.map(({ title, report }) => <Caution key={report.path}><p>{say('removeSynced', { name: title, service: report.syncedBy ?? '' })}</p></Caution>)}
    </Question>
  )
}

/** More than these are only shown when somebody asks. */
const SHOWN = 5

/** Projects that went to the Trash. */
function Recent({ say, squeaky, view }: Shared & { view: View }) {
  const now = useNow()
  const [all, setAll] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const { removed, home } = view
  if (removed.length === 0) return null
  // The entry leaves the page, and the whole group with the last one.
  const leave = () => { (removed.length === 1 ? heading.current?.closest<HTMLElement>('[role=tabpanel]') : heading.current)?.focus() }
  return (
    <Group title={say('recent')} hint={removed.some(({ place }) => place !== 'gone') ? say('recentHint') : undefined} titleRef={heading}
      action={!all && removed.length > SHOWN && (
        <button type="button" className="ksq-link" onClick={() => { heading.current?.focus(); setAll(true) }}>{say('showAll', { count: removed.length })}</button>
      )}>
      <ul className="ksq-card" role="list">
        {(all ? removed : removed.slice(0, SHOWN)).map((entry) => {
          const { id, title, path, at, bytes, server, place, byHand } = entry
          return (
            <li key={id} className="ksq-item" data-plain="">
              <div className="ksq-item-main">
                <span className="ksq-name"><span>{title}</span></span>
                <div className="ksq-where"><PathLabel path={short(path, home)} /><span>{place !== 'gone' && `${size(bytes)} · `}{say('recentLine', { time: ago(at, now) })}</span></div>
                {byHand && <p className="ksq-error" role="alert">{say.here('byHand', { folder: short(parent(path), home) })}</p>}
                {(place === 'gone' || server !== null) && (
                  <p className="ksq-said">{[place === 'gone' && say('recentGone'), server !== null && say('recentServer', { project: `${server.host}/${server.project}` })].filter(Boolean).join(' ')}</p>
                )}
              </div>
              {place !== 'gone' && (byHand && place === 'trash'
                ? <Button variant="outline" size="sm" onClick={() => { void quietly(squeaky, say, 'reveal.removed', { id }) }}>{say('reveal')}</Button>
                : <Button variant="outline" size="sm" aria-label={say('putBackOf', { name: title })} onClick={() => { leave(); void restore(squeaky, say, [entry]) }}>{say('putBack')}</Button>)}
              <MoreRemoved say={say} squeaky={squeaky} entry={entry} onForget={leave} />
            </li>
          )
        })}
      </ul>
    </Group>
  )
}

function MoreRemoved({ say, squeaky, entry: { id, title, place }, onForget }: Pick<Shared, 'say' | 'squeaky'> & { entry: Removed, onForget: () => void }) {
  const [open, setOpen] = useState(false)
  const then = (method: 'reveal.removed' | 'dismiss') => () => {
    setOpen(false)
    if (method === 'dismiss') onForget()
    void quietly(squeaky, say, method, { id })
  }
  return (
    <Menu open={open} onClose={() => { setOpen(false) }} align="end" portal autoFocus anchor={
      <Button size="sm" className="ksq-icon" icon={<IconEllipsisOutlineRegular />} aria-label={say('more', { name: title })} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen(!open) }} onKeyDown={openWithArrow(open, setOpen)} />
    }>
      <MenuItemButton icon={<IconFolderCloseRegular size={16} />} disabled={place !== 'trash'} onSelect={then('reveal.removed')}>{say('reveal')}</MenuItemButton>
      <MenuItemButton separatorBefore onSelect={then('dismiss')}>{say('forget')}</MenuItemButton>
    </Menu>
  )
}

/** Names of the user's own that never belong in Git. */
function Names({ say, settings: { ownNames }, writable, change }: Shared) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const id = useId()
  const save = () => {
    const names = [...new Set(text.split('\n').map(name => name.trim().replace(/\/$/, '')).filter(Boolean))]
    const bad = names.find(name => name.includes('/'))
    if (bad !== undefined) return setProblem(say('namesBad', { name: bad }))
    const all = names.find(name => /^[*?.]*$/.test(name))
    if (all !== undefined) return setProblem(say('namesAll', { name: all }))
    void change('ownNames', names).then((saved) => {
      if (saved) setOpen(false)
      else setProblem(say('notSaved'))
    })
  }
  return (
    <Group title={say('privateTitle')}>
      <div className="ksq-card">
        <Row title={say('privateNames')} hint={<>{say('privateHint')}{ownNames.length > 0 && ` ${say.count('privateHint', ownNames.length)}`}</>}>
          <Button variant="outline" size="sm" disabled={!writable} onClick={() => { setText(ownNames.join('\n')); setProblem(null); setOpen(true) }}>{say('editNames')}</Button>
        </Row>
      </div>
      {open && (
        <Question say={say} title={say('namesTitle')} confirm={say('save')} onConfirm={save} onClose={() => { setOpen(false) }}>
          <p id={`${id}-text`}>{say('namesText')}</p>
          <textarea className="ksq-input" rows={6} data-modal-autofocus aria-label={say('namesLabel')} aria-describedby={`${id}-text`} aria-invalid={problem !== null || undefined}
            autoComplete="off" autoCapitalize="off" spellCheck={false} value={text} onChange={(event) => { setText(event.target.value); setProblem(null) }} />
          {problem !== null && <p className="ksq-error" role="alert">{problem}</p>}
        </Question>
      )}
    </Group>
  )
}
