/** Projects that went to the Trash, and the way back. */
import { useRef, useState } from 'react'
import {
  Button, IconCopyOutlineRegular, IconEllipsisOutlineRegular, IconFolderCloseRegular, Menu, MenuItemButton, PathLabel, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { quietly, restore } from './actions.ts'
import { ago, parent, sentences, short, size, type Say } from './format.ts'
import { Act, Group, openWithArrow, ShowAll, useLeaving, useNow, type Shared } from './parts.tsx'
import { cloneCommand } from './says.ts'
import type { Removed, View } from './types.ts'

/** More than these are only shown when somebody asks. */
const SHOWN = 5

export function Recent({ say, squeaky, view: { removed, home } }: Shared & { view: View }) {
  const [all, setAll] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  if (removed.length === 0) return null
  return (
    <Group title={say('recent')} hint={removed.some(({ place }) => place !== 'gone') ? say('recentHint') : null} titleRef={heading}
      action={!all && removed.length > SHOWN && <ShowAll say={say} count={removed.length} onClick={() => { heading.current?.focus(); setAll(true) }} />}>
      <ul className="ksq-card" role="list">
        {(all ? removed : removed.slice(0, SHOWN)).map(entry => <Entry key={entry.id} say={say} squeaky={squeaky} entry={entry} home={home} heading={heading} />)}
      </ul>
    </Group>
  )
}

/** What somebody needs to know to get it back. */
function wayBack(say: Say, { place, disk, server, path }: Removed, home: string): string {
  const project = server === null ? '' : `${server.host}/${server.project}`
  if (place === 'away') return say('recentAway', { disk: disk ?? '' })
  if (place === 'gone') return sentences(say('recentGone'), server !== null && say('recentAgain', { project, path: short(path, home) }))
  return server === null ? '' : say('recentServer', { project })
}

function Entry({ say, squeaky, entry, home, heading }: Pick<Shared, 'say' | 'squeaky'> & { entry: Removed, home: string, heading: React.RefObject<HTMLElement | null> }) {
  const now = useNow()
  const row = useLeaving<HTMLLIElement>(heading)
  const [waits, setWaits] = useState(false)
  const { id, title, path, at, bytes, place, byHand } = entry
  const text = wayBack(say, entry, home)
  return (
    <li ref={row} className="ksq-item" data-plain="">
      <div className="ksq-item-main">
        <span className="ksq-name"><span>{title}</span></span>
        <div className="ksq-where"><PathLabel path={short(path, home)} /><span>{[place !== 'gone' && size(bytes), say('recentLine', { time: ago(at, now) })].filter(Boolean).join(' · ')}</span></div>
        {byHand && place === 'trash' && <p className="ksq-error" role="alert">{say.here('byHand', { folder: short(parent(path), home) })}</p>}
        {text !== '' && <p className="ksq-said">{text}</p>}
      </div>
      {(place === 'trash' || place === 'hidden') && (byHand && place === 'trash'
        ? <Button variant="outline" size="sm" className="ksq-back" onClick={() => { void quietly(squeaky, say, 'reveal.removed', { id }) }}>{say('reveal')}</Button>
        : (
            <Act variant="outline" size="sm" className="ksq-back" waits={waits} aria-label={say('putBackOf', { name: title })} onClick={() => {
              setWaits(true)
              void restore(squeaky, say, [entry]).finally(() => { setWaits(false) })
            }}>{say('putBack')}</Act>
          ))}
      <More say={say} squeaky={squeaky} entry={entry} />
    </li>
  )
}

function More({ say, squeaky, entry: { id, title, place, server, path } }: Pick<Shared, 'say' | 'squeaky'> & { entry: Removed }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const then = (work: () => void) => () => {
    setOpen(false)
    // With the last thing in the list the button leaves as well, and hands the focus on.
    button.current?.focus()
    work()
  }
  return (
    <Menu open={open} onClose={() => { setOpen(false) }} align="end" portal autoFocus anchor={
      <Button ref={button} size="sm" className="ksq-icon ksq-more" icon={<IconEllipsisOutlineRegular />} aria-label={say('more', { name: title })} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen(!open) }} onKeyDown={openWithArrow(open, setOpen)} />
    }>
      {place === 'trash' && <MenuItemButton icon={<IconFolderCloseRegular size={16} />} onSelect={then(() => { void quietly(squeaky, say, 'reveal.removed', { id }) })}>{say('reveal')}</MenuItemButton>}
      {server !== null && (
        <MenuItemButton icon={<IconCopyOutlineRegular size={16} />} onSelect={then(() => {
          const command = cloneCommand(server, path)
          void writeClipboard(command).then((copied) => { squeaky.tell(copied ? { text: say('copied'), good: true } : { text: say('notCopied', { command }), good: false }) })
        })}>{say('copyClone')}</MenuItemButton>
      )}
      <MenuItemButton separatorBefore onSelect={then(() => { void quietly(squeaky, say, 'dismiss', { id }) })}>{say('forget')}</MenuItemButton>
    </Menu>
  )
}
