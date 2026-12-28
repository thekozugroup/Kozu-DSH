/** Quota's button on DSH's own Models page. */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Translate } from './locales.ts'
import type { Call, Sources } from './state.ts'
import { AddSubscription } from './Subscriptions.tsx'

/**
 * Hands over DSH's button for a new provider, now and whenever `page` changes, until the answer is called.
 * shortcut: found by its class name, since DSH has no name or seat for it. Use that once there is one.
 */
export function watchAddButton(page: Element, found: (button: HTMLButtonElement) => void): () => void {
  const look = () => {
    const button = page.querySelector<HTMLButtonElement>("[class*='_addActions'] > button[class*='_addButton']")
    if (button !== null) found(button)
  }
  const observer = new MutationObserver(look)
  observer.observe(page, { subtree: true, childList: true, attributeFilter: ['disabled'] })
  queueMicrotask(look)
  return () => { observer.disconnect() }
}

/** Opens DSH's form for a new provider, with `provider` chosen in it if DSH offers that one. */
export function openForm(button: HTMLButtonElement, provider: string | undefined): void {
  const form = button.parentElement?.parentElement
  button.click()
  // Not in the next frame: a window nobody sees draws none.
  setTimeout(() => {
    const select = [...form?.querySelectorAll('option') ?? []].find(({ value }) => value === provider)?.closest('select')
    if (select) {
      select.value = provider!
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
    form?.scrollIntoView()
  })
}

/** Adds a subscription, left of DSH's own button. DSH's seat is below the page, so it stays there if that button is not found. */
export function AddOnModelsPage({ t, call, sources }: { t: Translate; call: Call; sources: Sources }) {
  const add = useRef<HTMLButtonElement>(null)
  const seat = useRef<HTMLDivElement>(null)
  const [place] = useState(() => Object.assign(document.createElement('div'), { className: 'kq-beside' }))
  useEffect(() => {
    seat.current!.append(place)
    return watchAddButton(seat.current!.closest('[data-slot-factory]') ?? document.body, button => {
      add.current = button
      if (button.previousSibling !== place) button.before(place)
      const label = button.lastChild
      if (label?.nodeValue === 'Add model provider') label.nodeValue = t('addApi')
    })
  }, [place, t])
  return (
    <div ref={seat} className="kq-beside">
      {createPortal(<AddSubscription t={t} call={call} sources={sources} variant="outline" className="kq-add-row"
        addPlan={provider => { if (add.current !== null) openForm(add.current, provider) }} />, place)}
    </div>
  )
}
