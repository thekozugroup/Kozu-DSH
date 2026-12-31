/** The building blocks both tabs share, in the style of DSH's own Settings pages. */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { Button, IconChevronDownOutlineRegular, IconWarningOutlineRegular, Menu, Modal, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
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

/** A titled group of rows. */
export function Group({ title, hint, action, children, titleRef }: {
  title: ReactNode, hint?: string | undefined, action?: ReactNode, children: ReactNode, titleRef?: React.Ref<HTMLHeadingElement>
}) {
  const id = useId()
  return (
    <section className="ksq-group" aria-labelledby={id}>
      <div className="ksq-group-head">
        <div>
          {/* Focus comes here when the row that had it goes away. */}
          <h3 id={id} ref={titleRef} tabIndex={-1}>{title}</h3>
          {hint !== undefined && <p className="ksq-hint">{hint}</p>}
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

/** A question. Cancel has the first focus, so Return alone never confirms what `danger` marks. */
export function Question({ say, title, confirm, danger = false, disabled = false, onConfirm, onClose, children }: {
  say: Say, title: string, confirm?: string, danger?: boolean, disabled?: boolean, onConfirm?: () => void, onClose: () => void, children?: ReactNode
}) {
  return (
    <Modal open title={title} closeLabel={say('close')} backdropBlur={false} className="ksq-dialog" onClose={onClose} onKeyDownCapture={once}
      footer={confirm === undefined
        ? <Button variant="primary" data-modal-autofocus onClick={onClose}>{say('done')}</Button>
        : (
            <>
              <Button variant="outline" data-modal-autofocus={danger || undefined} onClick={onClose}>{say('cancel')}</Button>
              <Button variant="primary" className={danger ? 'ksq-danger' : ''} disabled={disabled} onClick={onConfirm}>{confirm}</Button>
            </>
          )}>
      <div className="ksq-dialog-body">{children}</div>
    </Modal>
  )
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

/** Whether the element is still there after something took a while. */
export function useAlive(): () => boolean {
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  return () => alive.current
}
