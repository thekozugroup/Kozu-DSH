/** The building blocks of the page, in the style of DSH's own settings. */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { StateDot, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './locales.ts'

export function Loading({ t }: { t: Translate }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => { setSlow(true) }, 8_000)
    return () => { clearTimeout(timer) }
  }, [])
  return <p className="token-status" role="status"><StateDot state="ongoing" />{t(slow ? 'slow' : 'loading')}</p>
}

export function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return <section className="token-group" aria-labelledby={id}><h2 id={id}>{title}</h2>{children}</section>
}

/** What a row is about on the left, its control or figure on the right. */
export function Row({ title, hint, hintId, failure, children }: {
  title: string; hint: string; hintId?: string; failure?: string | undefined; children: ReactNode
}) {
  return (
    <div className="token-row">
      <div className="token-row-text">
        <div className="token-row-title">{title}</div>
        <div className="token-hint" id={hintId}>{hint}</div>
        {failure !== undefined && <div className="token-error" role="alert">{failure}</div>}
      </div>
      {children}
    </div>
  )
}

/** Shows what was asked for at once, and the true state again if it was not saved. */
export function SwitchRow({ t, title, hint, checked, disabled, save }: {
  t: Translate; title: string; hint: string; checked: boolean; disabled: boolean; save: (next: boolean) => Promise<boolean>
}) {
  const hintId = useId()
  const [asked, setAsked] = useState<boolean | null>(null)
  /** What DSH did not save. */
  const [failed, setFailed] = useState<boolean | null>(null)
  const saving = useRef(false)
  // Not already when DSH has saved the change: of two quick ones it shows the first only together with the second.
  useEffect(() => { setAsked(null); setFailed(null) }, [checked])
  const change = async (next: boolean) => {
    // The switch is not disabled meanwhile, which would drop the keyboard focus. A second click does nothing.
    if (saving.current) return
    saving.current = true
    setAsked(next)
    setFailed(null)
    const saved = await save(next)
    saving.current = false
    if (saved) return
    setAsked(null)
    setFailed(next)
  }
  return (
    <Row title={title} hint={hint} hintId={hintId} failure={failed !== null && failed !== checked ? t('notSaved') : undefined}>
      <Switch label={title} describedBy={hintId} checked={asked ?? checked} disabled={disabled} onChange={next => { void change(next) }} />
    </Row>
  )
}
