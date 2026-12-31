/** The building blocks both tabs share, in the style of DSH's own Settings pages. */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { Button, IconChevronDownOutlineRegular, IconWarningOutlineRegular, isBehindModal, Menu, Modal, StateDot, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Say } from './format.ts'
import type { Squeaky, State } from './state.ts'
import type { Settings } from './types.ts'

/** DSH's own form for the settings of a plugin. */
export interface Form {
  getSnapshot: () => { status: 'loading' | 'ready' | 'unavailable', value: Settings | undefined, writable: boolean }
  subscribe: (listener: () => void) => () => void
  /** False: DSH refused it. */
  set: (field: string, value: unknown) => Promise<boolean>
}

export const useSqueaky = (squeaky: Squeaky): State => useSyncExternalStore(squeaky.subscribe, squeaky.getSnapshot)

/** What both tabs get. */
export interface Shared {
  say: Say
  squeaky: Squeaky
  settings: Settings
  /** Whether settings can be changed from here. */
  writable: boolean
  change: <K extends keyof Settings>(field: K, value: Settings[K]) => Promise<boolean>
}

/**
 * For something that can leave the page while the focus is in it. The focus then
 * goes to the heading of its group, or to the whole tab if that leaves as well.
 */
export function useLeaving<T extends HTMLElement>(heading?: RefObject<HTMLElement | null>): (next: T | null) => void {
  const element = useRef<T | null>(null)
  return useCallback((next: T | null) => {
    const gone = element.current
    element.current = next
    if (next !== null || gone === null || !gone.contains(gone.ownerDocument.activeElement)) return
    // React says so before it takes the element off the page.
    const target = heading?.current ?? gone.closest<HTMLElement>('[role=tabpanel]')
    if (target !== null && !isBehindModal(target)) target.focus()
  }, [heading])
}

/** A titled group of rows. */
export function Group({ title, hint, action, children, titleRef }: {
  title: ReactNode, hint?: string | null | undefined, action?: ReactNode, children: ReactNode, titleRef?: RefObject<HTMLHeadingElement | null>
}) {
  const id = useId()
  const leaving = useLeaving<HTMLHeadingElement>()
  const bind = useCallback((next: HTMLHeadingElement | null) => {
    leaving(next)
    if (titleRef !== undefined) titleRef.current = next
  }, [leaving, titleRef])
  return (
    <section className="ksq-group" aria-labelledby={id}>
      <div className="ksq-group-head">
        <div>
          <h3 id={id} ref={bind} tabIndex={-1}>{title}</h3>
          {hint != null && <p className="ksq-hint">{hint}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** What a row is about on the left, its control on the right. */
export function Row({ title, hint, hintId, problem, children }: { title: string, hint?: ReactNode, hintId?: string, problem?: string | null, children?: ReactNode }) {
  return (
    <div className="ksq-row">
      <div className="ksq-row-text">
        <div className="ksq-row-title">{title}</div>
        {hint != null && <div className="ksq-hint" id={hintId}>{hint}</div>}
        {problem != null && <p className="ksq-error" role="alert">{problem}</p>}
      </div>
      {children}
    </div>
  )
}

/** A button that may have to wait. It keeps the focus meanwhile, which a disabled one would lose. */
export function Act({ waits = false, onClick, ...rest }: ComponentProps<typeof Button> & { waits?: boolean }) {
  return <Button {...rest} aria-disabled={waits || undefined} onClick={waits ? undefined : onClick} />
}

export const Going = ({ children }: { children: ReactNode }) => <p className="ksq-going" role="status"><StateDot state="ongoing" />{children}</p>

/** Shows what was asked for while DSH saves it, and the true value again if that fails. */
function useSaved<T>(say: Say, value: T, save: (next: T) => Promise<boolean>) {
  const [asked, setAsked] = useState<{ value: T } | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const change = (next: T) => {
    // Two clicks can arrive before the page has drawn the first one.
    if (asked !== null || next === value) return
    setAsked({ value: next })
    setProblem(null)
    void save(next).then((saved) => {
      setAsked(null)
      if (!saved) setProblem(say('notSaved'))
    })
  }
  return { shown: asked === null ? value : asked.value, problem, change }
}

export function SwitchRow({ say, title, hint, checked, disabled = false, save }: {
  say: Say, title: string, hint: ReactNode, checked: boolean, disabled?: boolean, save: (next: boolean) => Promise<boolean>
}) {
  const id = useId()
  const { shown, problem, change } = useSaved(say, checked, save)
  return (
    <Row title={title} hint={hint} hintId={id} problem={problem}>
      <Switch label={title} checked={shown} disabled={disabled} describedBy={id} onChange={change} />
    </Row>
  )
}

/** One of a few values, chosen from a menu. */
export function SelectRow<T extends string>({ say, title, hint, value, options, disabled = false, save }: {
  say: Say, title: string, hint?: ReactNode, value: T, options: readonly { id: T, label: string }[], disabled?: boolean, save: (next: T) => Promise<boolean>
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const { shown, problem, change } = useSaved(say, value, save)
  return (
    <Row title={title} hint={hint} hintId={id} problem={problem}>
      <Menu open={open} onClose={() => { setOpen(false) }} align="end" portal autoFocus items={options} selectedId={shown}
        onSelect={next => { setOpen(false); change(next as T) }}
        anchor={
          <button type="button" className="ksq-select" disabled={disabled} aria-haspopup="menu" aria-expanded={open} aria-describedby={hint == null ? undefined : id}
            aria-label={`${title}: ${options.find(option => option.id === shown)?.label ?? shown}`}
            onClick={() => { setOpen(!open) }} onKeyDown={openWithArrow(open, setOpen)}>
            {options.find(option => option.id === shown)?.label ?? shown}
            <IconChevronDownOutlineRegular />
          </button>
        } />
    </Row>
  )
}

export const openWithArrow = (open: boolean, setOpen: (open: boolean) => void) => (event: KeyboardEvent) => {
  if (open || event.key !== 'ArrowDown') return
  event.preventDefault()
  setOpen(true)
}

/** More than these are only shown when somebody asks. */
const SHOWN = 5

/** The first of them, and a button for the rest. */
export function Few<T>({ say, items, className, children }: { say: Say, items: readonly T[], className: string, children: (item: T) => ReactNode }) {
  const [all, setAll] = useState(false)
  const list = useRef<HTMLUListElement>(null)
  return (
    <>
      <ul ref={list} className={className} role="list" tabIndex={-1}>{(all ? items : items.slice(0, SHOWN)).map(children)}</ul>
      {!all && items.length > SHOWN && <ShowAll say={say} count={items.length} onClick={() => { list.current?.focus(); setAll(true) }} />}
    </>
  )
}

/** It goes away with the click, so the caller first puts the focus somewhere else. */
export const ShowAll = ({ say, count, onClick }: { say: Say, count: number, onClick: () => void }) => (
  <button type="button" className="ksq-link" onClick={onClick}>{say('showAll', { count })}</button>
)

/** Something went wrong, or needs care. */
export function Caution({ children, action, alert = false }: { children: ReactNode, action?: ReactNode, alert?: boolean }) {
  return (
    <div className="ksq-caution" role={alert ? 'alert' : undefined}>
      <IconWarningOutlineRegular />
      <div>{children}</div>
      {action}
    </div>
  )
}

/** A key that is held down must not answer the question that it opened. */
const once = (event: KeyboardEvent<HTMLDivElement>) => {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
}

/**
 * A question. Cancel has the first focus, so Return alone never confirms what `danger` marks.
 * `about` is read out with it. Without `confirm` there is nothing to decide.
 */
export function Question({ say, title, about, confirm, danger = false, waits = false, onConfirm, onClose, children }: {
  say: Say, title: string, about?: ReactNode, confirm?: string, danger?: boolean, waits?: boolean, onConfirm?: () => void, onClose: () => void, children?: ReactNode
}) {
  const id = useId()
  const described = about === undefined || about === false ? undefined : id
  const done = useRef<HTMLButtonElement>(null)
  // Cancel had the focus as long as nobody knew that there is nothing to decide.
  useEffect(() => { if (confirm === undefined && document.activeElement === document.body) done.current?.focus() }, [confirm])
  return (
    <Modal open title={title} closeLabel={say('close')} backdropBlur={false} className="ksq-dialog" onClose={onClose} onKeyDownCapture={once}
      footer={confirm === undefined
        ? <Button ref={done} variant="primary" data-modal-autofocus aria-describedby={described} onClick={onClose}>{say('done')}</Button>
        : (
            <>
              <Button variant="outline" data-modal-autofocus={danger || undefined} aria-describedby={described} onClick={onClose}>{say('cancel')}</Button>
              <Act variant="primary" className={danger ? 'ksq-danger' : ''} waits={waits} onClick={onConfirm}>{confirm}</Act>
            </>
          )}>
      <div className="ksq-dialog-body">
        {described !== undefined && <div id={id} className="ksq-dialog-body">{about}</div>}
        {children}
      </div>
    </Modal>
  )
}

/** Something can be typed there, so its keys mean something else. */
const FIELD = 'input:not([type=checkbox]), textarea, select, [contenteditable]'

/** For keys that work wherever the focus is. `pressed` tells whether it took one. Without it, nobody listens. */
export function useKeys(pressed: ((event: globalThis.KeyboardEvent) => boolean) | null): void {
  const latest = useRef(pressed)
  useEffect(() => { latest.current = pressed })
  const on = pressed !== null
  useEffect(() => {
    if (!on) return undefined
    const listen = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.target instanceof Element && event.target.closest(FIELD) !== null) return
      if (latest.current?.(event) === true) event.preventDefault()
    }
    document.addEventListener('keydown', listen)
    return () => { document.removeEventListener('keydown', listen) }
  }, [on])
}

/** Draws again after a while, so that "5 minutes ago" stays true. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => { setNow(Date.now()) }, everyMs)
    return () => { clearInterval(timer) }
  }, [everyMs])
  return now
}

/** Asks for something when it appears. Nothing while the answer is on its way. */
export function useAnswer<T>(ask: () => Promise<T>): T | null {
  const [answer, setAnswer] = useState<{ value: T } | null>(null)
  const first = useRef(ask)
  useEffect(() => {
    let here = true
    void first.current().then((value) => { if (here) setAnswer({ value }) })
    return () => { here = false }
  }, [])
  return answer === null ? null : answer.value
}
