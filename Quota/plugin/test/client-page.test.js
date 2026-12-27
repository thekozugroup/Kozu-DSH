/** The built page with DSH's own primitives, in a headless Chrome. Needs both apps, and `npm run build` first. */
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { buildPage, inPage, missing } from './client-harness.js'

describe('the page', { skip: missing !== undefined && `${missing} is missing`, concurrency: 4 }, () => {
  let page
  before(() => { page = buildPage() })
  after(() => { page?.remove() })
  /** `check` runs in the page, so it can use nothing from this file. */
  const check = (name, query, run, expected) => test(name, async () => { assert.deepEqual(await inPage(page.folder, run, query), expected) })

  check('unknown spend is never shown as nothing', { variant: 'trouble' }, async h => {
    const words = h.text(document.body)
    return [words.includes('Unknown'), /(^|\s)\$0(\.00)?(\s|$)/.test(words), words.includes('Not counted')]
  }, [true, false, true])

  check('API spend and subscription value stay apart', {}, async h => {
    const words = h.text(document.body)
    return [words.includes('At least $41.27'), words.includes('At least $188.40'), words.includes('229.67')]
  }, [true, true, false])

  check('arrow keys move between tabs', {}, async h => {
    h.named('[role=tab]', 'Overview').focus()
    await h.key('ArrowRight')
    const selected = document.querySelector('[role=tab][aria-selected=true]')
    return [h.labelOf(selected), document.activeElement === selected, document.querySelector('[role=tabpanel]') !== null]
  }, ['Subscriptions', true, true])

  check('a reset names what it costs, starts on Cancel and is sent once', { tab: 'subscriptions' }, async h => {
    await h.press('Use reset', h.card('Personal'))
    const words = h.text(h.dialog())
    const first = h.labelOf(document.activeElement)
    const before = h.sent('reset.use').length
    const confirm = h.named('button', 'Use reset', h.dialog())
    confirm.click()
    confirm.click()
    await h.wait(200)
    return [['Personal', 'Weekly', '82%', 'cannot be undone or returned'].every(part => words.includes(part)), first, before, h.sent('reset.use').length, h.text(h.dialog()).includes('The limit was reset')]
  }, [true, 'Cancel', 0, 1, true])

  check('Escape leaves a reset unused and gives the focus back', { tab: 'subscriptions' }, async h => {
    await h.press('Use reset', h.card('Personal'))
    await h.key('Escape')
    for (let i = 0; i < 40 && (h.dialog() !== null || h.labelOf(document.activeElement) !== 'Use reset'); i++) await h.wait(100)
    return [h.dialog() === null, h.sent('reset.use').length, h.labelOf(document.activeElement)]
  }, [true, 0, 'Use reset'])

  check('an unconfirmed reset is not offered again, and the numbers are read again', { tab: 'subscriptions' }, async h => {
    h.host['reset.use'] = () => h.refuse('reset_uncertain', 'No answer')
    await h.press('Use reset', h.card('Personal'))
    const reads = h.sent('subscriptions').length
    await h.press('Use reset', h.dialog())
    await h.wait(200)
    const words = h.text(h.dialog())
    await h.press('Done', h.dialog())
    await h.wait(400)
    return [words.includes('The outcome is unknown'), h.named('button', 'Use reset', h.card('Personal')).disabled, h.sent('subscriptions').length > reads, h.sent('reset.use').length]
  }, [true, true, true, 1])

  check('moving a login warns first and says when opencodex still runs', { tab: 'subscriptions', variant: 'trouble' }, async h => {
    await h.press('Move to Quota', h.card('Grok'))
    const first = h.labelOf(document.activeElement)
    const asked = h.sent('account.move').length
    await h.press('Move to Quota', h.dialog())
    await h.wait(200)
    return [first, asked, h.dialog().querySelector('[role=alert]') !== null, /opencodex is still running/i.test(h.text(h.dialog()))]
  }, ['Cancel', 0, true, true])

  check('a switch that fails goes back and says why', { tab: 'subscriptions' }, async h => {
    h.host['account.pause'] = () => h.refuse('internal', 'Disk full.')
    const toggle = h.card('Work').querySelector('[role=switch]')
    const before = toggle.getAttribute('aria-checked')
    toggle.click()
    await h.wait(300)
    return [before, h.card('Work').querySelector('[role=switch]').getAttribute('aria-checked'), h.text(h.card('Work')).includes('Disk full.')]
  }, ['true', 'true', true])

  check('a sign-in opens the browser and reports its end', { tab: 'subscriptions' }, async h => {
    await h.press('Add account')
    await h.wait(2500)
    return [h.sent('window.open'), h.sent('login.status').length, h.text(h.dialog()).includes('You are signed in.')]
  }, [['https://auth.example.com/start'], 1, true])

  check('closing a sign-in cancels it', { tab: 'subscriptions' }, async h => {
    h.host['login.status'] = () => h.ok({ flowId: 'f1', url: 'https://auth.example.com/start', state: 'waiting', message: null })
    await h.press('Add account')
    await h.press('Cancel', h.dialog())
    await h.wait(400)
    return [h.dialog() === null, h.sent('login.cancel').length]
  }, [true, 1])

  check('a limit is checked, set and warns when spend is not priced', { tab: 'apis', variant: 'trouble' }, async h => {
    await h.press('Change limit', [...document.querySelectorAll('.kq-row')].find(row => row.innerText.startsWith('Example')))
    const warned = h.text(h.dialog()).includes('a limit may not stop it')
    await h.fill('Limit in US dollars', '0')
    const refused = h.named('button', 'Set limit', h.dialog()).disabled
    await h.fill('Limit in US dollars', '12.50')
    await h.press('Set limit', h.dialog())
    await h.wait(300)
    return [warned, refused, h.sent('api.limit').map(({ monthlyUsd }) => monthlyUsd), h.dialog() === null]
  }, [true, true, [12.5], true])

  for (const tab of ['overview', 'apis']) {
    check(`spend that cannot be checked is not called a reached limit in ${tab}`, { tab, variant: 'trouble' }, async h => {
      const row = () => [...document.querySelectorAll('.kq-row')].find(element => element.innerText.startsWith('Claude'))
      const words = h.text(row())
      const claude = h.state.apis.apis[2]
      const reads = h.sent('apis').length
      Object.assign(claude, { spentThisMonth: { usd: 99, partial: true }, blocked: null })
      await h.press('Refresh', row())
      await h.wait(200)
      const after = h.text(row())
      return [words.includes('Blocked'), words.includes('cannot check this API’s spend right now'), /reached|Raise|may not stop/.test(words),
        after.includes('cannot check'), after.includes('a limit may not stop it in time'), h.sent('apis').length - reads]
    }, [true, true, false, false, true, 1])
  }

  check('Import all adds what it can and names what failed', { tab: 'apis' }, async h => {
    await h.press('Import all')
    await h.wait(300)
    const words = h.text(document.body)
    return [h.sent('api.import').length, /Could not import \S.*already has a provider with this name/.test(words)]
  }, [2, true])

  check('an API added in DSH shows up while the tab is open', { tab: 'apis' }, async h => {
    h.state.apis.apis.push({ ...h.state.apis.apis[2], id: 'new', name: 'Added in Settings' })
    const before = h.text(document.body).includes('Added in Settings')
    h.listeners['llm/adapters-updated']()
    await h.wait(200)
    return [before, h.text(document.body).includes('Added in Settings'), h.text(document.body).includes('Add APIs in Settings → Models.')]
  }, [false, true, true])

  check('a failed refresh keeps the old figures and calls them old', {}, async h => {
    h.host.usage = () => { throw new Error('HTTP 502') }
    await h.press('Refresh')
    await h.wait(300)
    const words = h.text(document.body)
    return [words.includes('At least $41.27'), document.querySelector('[role=alert]') !== null, /did not answer/.test(words)]
  }, [true, true, true])

  check('nothing is wider than a 500 px window', { tab: 'subscriptions', variant: 'trouble' }, async h => {
    const root = document.getElementById('root')
    root.style.width = '500px'
    await h.wait(100)
    const wide = {}
    for (const tab of ['Overview', 'Subscriptions', 'APIs']) {
      await h.press(tab)
      const scroller = document.querySelector('.kq-scroll')
      wide[tab] = scroller.scrollWidth > scroller.clientWidth
    }
    return wide
  }, { Overview: false, Subscriptions: false, APIs: false })
})
