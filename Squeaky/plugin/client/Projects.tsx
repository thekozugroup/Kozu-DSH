/** Which projects are backed up. */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button, Checkbox, IconCheckCircleOutlineRegular, IconChevronDownOutlineRegular, IconEllipsisOutlineRegular, IconFolderCloseRegular, IconNewChatOutlineRegular,
  IconPinOutlineRegular, IconQuestionOutlineRegular, IconRefreshOutlineRegular, IconSparkleRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, isBehindModal,
  Menu, MenuItemButton, PathLabel, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { clearCaches, quietly, remove } from './actions.ts'
import { Details } from './Details.tsx'
import { factsOf } from './facts.ts'
import { ago, short, size, sum } from './format.ts'
import type { Key } from './locales.ts'
import { Names } from './Names.tsx'
import { Act, Group, openWithArrow, SwitchRow, useKeys, useLeaving, useNow, type Shared } from './parts.tsx'
import { Recent } from './Recent.tsx'
import { RemoveQuestion } from './Remove.tsx'
import { backUpPrompt, commonCause, exposed, groupOf, removable, said, stays, summary, tally, wrong, type Group as GroupName } from './says.ts'
import type { Project, View } from './types.ts'

/** Opens a new thread in a project, with a text in it that somebody still has to send. Nothing: DSH cannot do that. */
export type StartThread = ((project: string, text: string) => void) | undefined

interface Props extends Shared { view: View, startThread: StartThread }

const GROUPS: readonly { name: GroupName, title: Key, hint?: Key }[] = [
  { name: 'backedUp', title: 'group.backedUp', hint: 'group.backedUp.hint' },
  { name: 'notBackedUp', title: 'group.notBackedUp', hint: 'group.notBackedUp.hint' },
  { name: 'unknown', title: 'group.unknown' },
  { name: 'nothing', title: 'group.nothing' },
  { name: 'waiting', title: 'group.waiting' },
]

/** What can go comes first, and of that what frees the most. */
const largest = (a: Project, b: Project) => Number(b.report?.stays === null) - Number(a.report?.stays === null) || (b.report?.bytes ?? 0) - (a.report?.bytes ?? 0)
/** What somebody works on comes first. */
const latest = (a: Project, b: Project) => b.usedAt - a.usedAt

export function Projects({ view, startThread, ...shared }: Props) {
  const { say, settings: { scrubMode }, writable, change } = shared
  const rest = useRef<HTMLHeadingElement>(null)
  return (
    <>
      <div className="ksq-card">
        <SwitchRow say={say} title={say('scrub')} hint={say('scrubHint')} checked={scrubMode} disabled={!writable} save={next => change('scrubMode', next)} />
        {scrubMode && <Status {...shared} view={view} onRest={() => {
          rest.current?.scrollIntoView({ block: 'start' })
          rest.current?.focus({ preventScroll: true })
        }} />}
      </div>
      {scrubMode && <List {...shared} view={view} startThread={startThread} rest={rest} />}
      <Recent {...shared} view={view} />
      {scrubMode && <Names {...shared} />}
    </>
  )
}

/** How many are backed up, or how far the check is. */
function Status({ say, squeaky, view: { projects, checking }, onRest }: Shared & { view: View, onRest: () => void }) {
  const now = useNow()
  const checked = Math.min(...projects.flatMap(({ report }) => report === null ? [] : [report.checkedAt]))
  const { backedUp, notBackedUp, unknown } = tally(projects)
  if (projects.length === 0) return <div className="ksq-row"><p className="ksq-hint">{say('noProjects')}</p></div>
  return (
    <div className="ksq-row">
      <div className="ksq-row-text">
        <div className="ksq-row-title" role="status">{summary(say, projects)}</div>
        {checking === null
          ? (
              <div className="ksq-hint">
                {[Number.isFinite(checked) && say('checked', { time: ago(checked, now) }), unknown > 0 && backedUp + notBackedUp > 0 && say('unchecked', { count: unknown })].filter(Boolean).join(' · ')}
                {backedUp > 0 && notBackedUp > 0 && <> · <button type="button" className="ksq-link" onClick={onRest}>{say.count('rest', notBackedUp)}</button></>}
              </div>
            )
          : (
              <>
                <div className="ksq-hint">{say('checking', { done: Math.min(checking.done + 1, checking.of), of: checking.of })}</div>
                <div className="ksq-progress" role="progressbar" aria-label={say('looking')} aria-valuemin={0} aria-valuemax={checking.of} aria-valuenow={checking.done}>
                  <span style={{ inlineSize: `${100 * checking.done / checking.of}%` }} />
                </div>
              </>
            )}
      </div>
      <Act variant="outline" size="sm" icon={<IconRefreshOutlineRegular />} waits={checking !== null}
        onClick={() => { void quietly(squeaky, say, 'check', {}) }}>{say('checkAgain')}</Act>
    </div>
  )
}

function List({ rest, startThread, ...shared }: Props & { rest: RefObject<HTMLHeadingElement | null> }) {
  const { say, squeaky, view } = shared
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  /** What the question is about. It must not change while somebody reads it. */
  const [asking, setAsking] = useState<readonly Project[] | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  // One that is not backed up any more drops out.
  const free = view.projects.filter(project => removable(project) && project.doing !== 'removing').sort(largest)
  const chosen = free.filter(({ id }) => picked.has(id))
  const pick = (id: string, on: boolean) => {
    const next = new Set(chosen.map(({ id }) => id))
    if (on) next.add(id)
    else next.delete(id)
    setPicked(next)
  }
  const all = chosen.length === free.length

  // The buttons that asked are gone when the question closes with a yes.
  const answered = useRef(false)
  useEffect(() => {
    if (asking === null && answered.current) heading.current?.focus()
    answered.current = false
  }, [asking])

  // As in Finder. Other computers have a key of its own for that.
  useKeys(chosen.length === 0 || asking !== null ? null : (event) => {
    if (isBehindModal(heading.current) || event.ctrlKey || event.altKey || event.shiftKey) return false
    if (!(event.metaKey ? event.key === 'Backspace' : event.key === 'Delete')) return false
    setAsking(chosen)
    return true
  })

  const bar = useLeaving<HTMLDivElement>(heading)
  return (
    <>
      {GROUPS.map(({ name, title, hint }) => {
        const projects = view.projects.filter(project => groupOf(project) === name).sort(name === 'backedUp' ? largest : latest)
        if (projects.length === 0) return null
        const cause = name === 'unknown' ? commonCause(say, projects) : null
        const mine = name === 'backedUp'
        return (
          <GroupOf key={name} say={say} title={say(title)} hint={cause ?? (hint && say(hint))} {...mine ? { heading } : name === 'notBackedUp' ? { heading: rest } : {}}
            action={mine && free.length > 1 && (
              <button type="button" className="ksq-link" onClick={() => { setPicked(new Set(all ? [] : free.map(({ id }) => id))) }}>
                {say(all ? 'selectNone' : 'selectAll')}
              </button>
            )}
            bar={mine && chosen.length > 0 && (
              <div className="ksq-bar" ref={bar}>
                <span role="status">{[say.count('selected', chosen.length), size(sum(chosen.map(({ report }) => ({ bytes: report?.bytes ?? 0 }))))].join(' · ')}</span>
                <Button variant="outline" icon={<IconTrashOutlineRegular />} onClick={() => { setAsking(chosen) }}>{say('moveToTrash')}</Button>
              </div>
            )}>
            {own => projects.map(project => (
              <ProjectRow key={project.id} {...shared} project={project} group={name} cause={cause} heading={own} startThread={startThread}
                picked={picked.has(project.id)} onPick={on => { pick(project.id, on) }} onRemove={() => { setAsking([project]) }} />
            ))}
          </GroupOf>
        )
      })}
      {view.elsewhere > 0 && <p className="ksq-hint ksq-aside">{say.count('elsewhere', view.elsewhere)}</p>}
      {asking !== null && (
        <RemoveQuestion {...shared} projects={asking} onClose={() => { setAsking(null) }} onConfirm={() => {
          answered.current = true
          setAsking(null)
          setPicked(new Set())
          void remove(squeaky, say, asking)
        }} />
      )}
    </>
  )
}

/** `bar` stays at the bottom of the window, but the keyboard gets there right after the heading. */
function GroupOf({ title, hint, action, bar, heading, children }: Pick<Shared, 'say'> & {
  title: string, hint?: string | undefined, action: ReactNode, bar: ReactNode, heading?: RefObject<HTMLHeadingElement | null>, children: (heading: RefObject<HTMLHeadingElement | null>) => ReactNode
}) {
  const other = useRef<HTMLHeadingElement>(null)
  const own = heading ?? other
  return (
    <Group title={title} hint={hint} titleRef={own} action={action}>
      {bar}
      <ul className="ksq-card" role="list">{children(own)}</ul>
    </Group>
  )
}

const GLYPHS: Record<GroupName, ReactNode> = {
  backedUp: <IconCheckCircleOutlineRegular size={16} />,
  notBackedUp: <IconWarningOutlineRegular size={16} />,
  unknown: <IconQuestionOutlineRegular size={16} />,
  nothing: <IconFolderCloseRegular size={16} />,
  waiting: <IconFolderCloseRegular size={16} />,
}

function ProjectRow({ project, group, cause, picked, onPick, onRemove, heading, startThread, ...shared }: Shared & {
  view: View, project: Project, group: GroupName, cause: string | null, picked: boolean, onPick: (on: boolean) => void, onRemove: () => void
  heading: RefObject<HTMLElement | null>, startThread: StartThread
}) {
  const { say, squeaky, view } = shared
  const id = useId()
  const now = useNow()
  const [open, setOpen] = useState(false)
  const row = useLeaving<HTMLLIElement>(heading)
  const arrow = useRef<HTMLButtonElement>(null)
  const { title, path, report, doing, working, usedAt } = project
  const moving = doing === 'removing' || doing === 'clearing'
  // The page says this once for all of them.
  const problem = !view.git && project.problem?.code === 'no_git' ? null : project.problem
  const text = said(say, project)
  const warning = exposed(say, report)
  const facts = report === null ? [] : factsOf(say, report, now)
  const glyph = moving || working || doing === 'checking' ? <StateDot state="ongoing" size={16} /> : group === 'backedUp' && report?.stays != null ? <IconPinOutlineRegular size={16} /> : GLYPHS[group]
  return (
    <li ref={row} className="ksq-item" data-group={group} data-stays={group === 'backedUp' && report?.stays != null || undefined} aria-busy={moving || undefined}>
      <div className="ksq-item-main">
        {removable(project) && !moving ? <Checkbox label={title} checked={picked} onChange={onPick} /> : <span className="ksq-name">{glyph}<span>{title}</span></span>}
        <div className="ksq-where">
          <PathLabel path={short(path, view.home)} />
          <span>{[report !== null && report.bytes > 0 && `${size(report.bytes)}${report.partial ? '+' : ''}`, say('used', { time: ago(usedAt, now) })].filter(Boolean).join(' · ')}</span>
        </div>
        {warning !== null && !moving && <p className="ksq-warning"><IconWarningOutlineRegular size={12} />{warning}</p>}
        {text !== '' && text !== cause && <p className="ksq-said">{text}</p>}
        {problem !== null && !moving && <p className="ksq-error" role="alert">{wrong(say, problem)}</p>}
      </div>
      {facts.length > 0 && (
        <Button ref={arrow} size="sm" className="ksq-icon ksq-arrow" icon={<IconChevronDownOutlineRegular />} aria-label={say('details', { name: title })} aria-expanded={open}
          aria-controls={open ? id : undefined} onClick={() => { setOpen(!open) }} />
      )}
      <More say={say} squeaky={squeaky} project={project} busy={moving} onRemove={onRemove} startThread={startThread} />
      {open && facts.length > 0 && <Details {...shared} id={id} project={project} facts={facts} arrow={arrow} />}
    </li>
  )
}

function More({ say, squeaky, project, busy, onRemove, startThread }: Pick<Shared, 'say' | 'squeaky'> & { project: Project, busy: boolean, onRemove: () => void, startThread: StartThread }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const { id, title, report, uses } = project
  const [use] = uses
  const caches = report?.cacheBytes ?? 0
  const then = (work: () => void) => () => {
    setOpen(false)
    // A dialog gives the focus back to what had it, and the menu is gone by then.
    button.current?.focus()
    work()
  }
  return (
    <Menu open={open} onClose={() => { setOpen(false) }} align="end" portal autoFocus anchor={
      <Act ref={button} size="sm" className="ksq-icon ksq-more" icon={<IconEllipsisOutlineRegular />} aria-label={say('more', { name: title })} aria-haspopup="menu" aria-expanded={open}
        waits={busy} onClick={() => { setOpen(!open) }} onKeyDown={busy ? undefined : openWithArrow(open, setOpen)} />
    }>
      <MenuItemButton icon={<IconRefreshOutlineRegular size={16} />} onSelect={then(() => { void quietly(squeaky, say, 'check', { ids: [id] }) })}>{say('checkAgain')}</MenuItemButton>
      {report !== null && groupOf(project) === 'notBackedUp' && startThread !== undefined && use !== undefined && (
        <MenuItemButton icon={<IconNewChatOutlineRegular size={16} />} onSelect={() => { setOpen(false); startThread(use.id, backUpPrompt(say, report)) }}>{say('backUp')}</MenuItemButton>
      )}
      <MenuItemButton icon={<IconFolderCloseRegular size={16} />} disabled={report?.state === 'missing'} onSelect={then(() => { void quietly(squeaky, say, 'reveal', { id }) })}>{say('reveal')}</MenuItemButton>
      {caches > 0 && (
        <MenuItemButton icon={<IconSparkleRegular size={16} />} onSelect={then(() => { void clearCaches(squeaky, say, [id]) })}>{say('clearCachesMenu', { size: size(caches) })}</MenuItemButton>
      )}
      <MenuItemButton danger separatorBefore icon={<IconTrashOutlineRegular size={16} />} disabled={!removable(project)}
        disabledReason={removable(project) ? undefined : (project.working ? say('atWork') : report && stays(say, report)) ?? say('onlyBackedUp')} onSelect={then(onRemove)}>{say('moveToTrash')}</MenuItemButton>
    </Menu>
  )
}
