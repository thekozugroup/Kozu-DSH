/** The building blocks the tabs share, in DSH's own settings and plugin page styles. */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, IconWarningOutlineRegular, Modal, StateDot, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { dollars, level, limitDollars, moment, type Level } from './format.ts'
import type { Key, Translate } from './locales.ts'
import type { Failure, Snapshot, Source } from './state.ts'
import type { KeyLimit, QuotaWindow } from './types.ts'

export const failureText = (t: Translate, { code, message }: Failure): string => t(code, { message }).trim()

const POLL_MS = 60_000

/** Reads a source now and every minute, but only while someone can see the page. */
export function useSource<T>(source: Source<T>): Snapshot<T> {
  useEffect(() => {
    const poll = () => { if (document.visibilityState === 'visible') void source.refresh() }
    const back = () => { if (Date.now() - (source.getSnapshot().at ?? 0) >= POLL_MS) poll() }
    poll()
    const timer = setInterval(poll, POLL_MS)
    document.addEventListener('visibilitychange', back)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', back)
    }
  }, [source])
  return useSyncExternalStore(source.subscribe, source.getSnapshot)
}

/** Shows a source once it has answered, and says so when what it shows is old. */
export function Loaded<T>({ t, source, children }: { t: Translate; source: Source<T>; children: (value: T) => ReactNode }) {
  const { value, at, error } = useSource(source)
  const retry = { action: t('tryAgain'), onAction: () => { void source.refresh(true) } }
  if (value === null) return error === null ? <Loading t={t} /> : <Notice alert text={failureText(t, error)} {...retry} />
  return (
    <>
      {error !== null && <Notice alert text={`${failureText(t, error)} ${t('old', { time: moment(at ?? 0) })}`} {...retry} />}
      {children(value)}
    </>
  )
}

function Loading({ t }: { t: Translate }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => { setSlow(true) }, 8_000)
    return () => { clearTimeout(timer) }
  }, [])
  return <p className="kq-status" role="status"><StateDot state="ongoing" />{t(slow ? 'slow' : 'loading')}</p>
}

/** `alert` is for failures; without it this is a remark. */
export function Notice({ alert = false, text, action, onAction }: { alert?: boolean; text: string; action?: string; onAction?: () => void }) {
  return (
    <div className="kq-notice" data-alert={alert || undefined}>
      <IconWarningOutlineRegular className="kq-notice-icon" />
      <p role={alert ? 'alert' : undefined}>{text}</p>
      {action !== undefined && <Button variant="outline" size="sm" onClick={onAction}>{action}</Button>}
    </div>
  )
}

/** A titled group of rows. */
export function Group({ title, action, note, children }: { title: string; action?: ReactNode; note?: string; children: ReactNode }) {
  const id = useId()
  return (
    <section className="kq-group" aria-labelledby={id}>
      <div className="kq-group-head"><h2 id={id}>{title}</h2>{action}</div>
      {children}
      {note !== undefined && <p className="kq-hint">{note}</p>}
    </section>
  )
}

/** What a row is about on the left, its control or figure on the right. */
export function Row({ title, tags, hint, hintId, below, children }: {
  title: ReactNode; tags?: ReactNode; hint?: ReactNode; hintId?: string; below?: ReactNode; children?: ReactNode
}) {
  return (
    <div className="kq-row">
      <div className="kq-row-line">
        <div className="kq-row-text">
          <div className="kq-row-title">{title}{tags}</div>
          {hint != null && <div className="kq-hint" id={hintId}>{hint}</div>}
        </div>
        {children}
      </div>
      {below}
    </div>
  )
}

export const ErrorText = ({ text }: { text: string | null }) => text === null ? null : <p className="kq-error" role="alert">{text}</p>

/** Runs one change at a time, and remembers that it is running and how it failed. */
export function useAction(t: Translate) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // Two clicks can arrive before the page has drawn the first one's busy state.
  const running = useRef(false)
  const run = async (work: () => Promise<Failure | null>): Promise<boolean> => {
    if (running.current) return false
    running.current = true
    setBusy(true)
    setFailure(null)
    const failed = await work()
    running.current = false
    setBusy(false)
    setFailure(failed === null ? null : failureText(t, failed))
    return failed === null
  }
  return { busy, failure, run }
}

/** A button whose work can fail; the reason appears under its row. */
export function useActionButton(t: Translate) {
  const { busy, failure, run } = useAction(t)
  return {
    error: <ErrorText text={failure} />,
    button: (label: string, work: () => Promise<Failure | null>, disabled = false) =>
      <Button variant="outline" size="sm" disabled={busy || disabled} onClick={() => { void run(work) }}>{label}</Button>,
  }
}

/** Shows the asked-for state while the change runs, and the true one again if it fails. */
export function SwitchRow({ t, title, hint, label, checked, onChange }: {
  t: Translate; title: string; hint?: string; label: string; checked: boolean; onChange: (next: boolean) => Promise<Failure | null>
}) {
  const { busy, failure, run } = useAction(t)
  return (
    <Row title={title} hint={hint} below={<ErrorText text={failure} />}>
      {/* Not disabled while busy, which would drop the keyboard focus. A second click does nothing. */}
      <Switch label={label} checked={busy ? !checked : checked} onChange={next => { void run(() => onChange(next)) }} />
    </Row>
  )
}

/**
 * A question or a short form. Return submits it and Escape leaves it. With
 * `warning`, Cancel has the first focus, so Return alone never confirms.
 */
export function Dialog({ t, title, confirm, warning = false, disabled = false, extra, work, onClose, onDone = onClose, children }: {
  t: Translate; title: string; confirm: string; warning?: boolean; disabled?: boolean; extra?: ReactNode
  work: () => Promise<Failure | null>; onClose: () => void; onDone?: () => void; children: ReactNode
}) {
  const { busy, failure, run } = useAction(t)
  const form = useId()
  // The answer to a serious change must not be missed.
  const close = () => { if (!busy || !warning) onClose() }
  return (
    <Modal open onClose={close} title={title} closeLabel={t('close')} className="kq-dialog" {...warning ? { tone: 'warning' as const } : {}}
      footer={
        <>
          {extra !== undefined && <span className="kq-dialog-extra">{extra}</span>}
          <Button variant="outline" disabled={busy && warning} data-modal-autofocus={warning || undefined} onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={form} disabled={disabled || busy}>{confirm}</Button>
        </>
      }>
      <form id={form} className="kq-form" onSubmit={event => {
        event.preventDefault()
        if (!disabled) void run(work).then(done => { if (done) onDone() })
      }}>
        {children}
        <ErrorText text={failure} />
      </form>
    </Modal>
  )
}

const LEVEL_WORDS: Record<Exclude<Level, 'ok'>, Key> = { warning: 'runningLow', critical: 'almostOut', full: 'usedUp' }

export function LevelTag({ t, percent }: { t: Translate; percent: number }) {
  const at = level(percent)
  return at === 'ok' ? null : <Tag tone={at === 'warning' ? 'warning' : 'danger'}>{t(LEVEL_WORDS[at])}</Tag>
}

export function Meter({ label, percent, text }: { label: string; percent: number; text: string }) {
  const filled = Math.min(100, Math.max(0, percent))
  return (
    <div className="kq-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(filled)} aria-valuetext={text}
      data-level={level(percent)}>
      <span style={{ width: `${filled}%` }} />
    </div>
  )
}

/** One limit of a plan or a key: how much is used, and when it starts again. */
export function WindowRow({ t, window, owner, prefix }: { t: Translate; window: QuotaWindow & Partial<KeyLimit>; owner: string; prefix?: string }) {
  const { label, usedPercent, resetsAt, stale, money } = window
  const used = money ? t('spentOfKey', { spent: dollars(money.spentUsd), limit: limitDollars(money.limitUsd) }) : t('used', { percent: Math.round(usedPercent) })
  return (
    <Row title={prefix === undefined ? label : `${prefix} · ${label}`}
      tags={<><LevelTag t={t} percent={usedPercent} />{stale && <Tag tone="neutral">{t('outOfDate')}</Tag>}</>}
      hint={money && resetsAt === null ? t('neverResets') : resetsAt === null || resetsAt <= Date.now() ? t('resetUnknown') : t('resetsAt', { time: moment(resetsAt) })}
      below={<Meter label={`${owner}, ${label}`} percent={usedPercent} text={used} />}>
      <span className="kq-value">{used}</span>
    </Row>
  )
}

/** A labelled text field of a form. */
export function Field({ label, hint, error = null, value, onValue, placeholder, inputMode, first }: {
  label: string; hint?: string; error?: string | null; value: string; onValue: (value: string) => void
  placeholder?: string; inputMode?: 'decimal'; first?: boolean
}) {
  const id = useId()
  const words = error ?? hint
  return (
    <div className="kq-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="kq-input" value={value} placeholder={placeholder} inputMode={inputMode}
        autoComplete="off" spellCheck={false} data-modal-autofocus={first || undefined}
        aria-invalid={error !== null || undefined} aria-describedby={words === undefined ? undefined : `${id}-words`}
        onChange={event => { onValue(event.target.value) }} />
      {words !== undefined && <p id={`${id}-words`} className={error === null ? 'kq-hint' : 'kq-error'}>{words}</p>}
    </div>
  )
}
