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

  check('sources and models are charts, and their tables open on request', {}, async h => {
    const sections = [...document.querySelectorAll('section.kq-block')]
    const shut = [...document.querySelectorAll('.kq-table')].every(table => table.offsetParent === null)
    await h.press('Show table, Models')
    const [sources, models] = [...document.querySelectorAll('.kq-table')].map(table => table.offsetParent !== null)
    const first = h.text(document.querySelectorAll('.kq-ranks')[1].querySelector('li'))
    return [sections.map(section => section.querySelectorAll('.kq-plot').length), shut, sources, models, /gpt-example-large.*by Codex.*47%/.test(first), h.text(document.querySelectorAll('.kq-legend')[1]).includes('gpt-example-large by OpenAI main')]
  }, [[1, 1], true, false, true, true, true])

  check('a model has one colour in the chart and in the ranking, and too many share Other', { variant: 'trouble' }, async h => {
    const ranks = document.querySelectorAll('.kq-ranks')[0]
    const slots = [...ranks.querySelectorAll('[data-slot]')].map(bar => bar.dataset.slot)
    const none = [...ranks.children].find(rank => h.text(rank).includes('Grok'))
    return [new Set(slots).size === slots.length, h.text(none).includes('Not counted'), h.text(none).includes('0%')]
  }, [true, true, true])

  check('arrow keys move between tabs', {}, async h => {
    h.named('[role=tab]', 'Overview').focus()
    await h.key('ArrowRight')
    const selected = document.querySelector('[role=tab][aria-selected=true]')
    return [h.labelOf(selected), document.activeElement === selected, document.querySelector('[role=tabpanel]') !== null]
  }, ['Subscriptions', true, true])

  check('a reset names what it costs, starts on Cancel and is sent once', { tab: 'subscriptions' }, async h => {
    await h.press('Show Codex accounts')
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
    await h.press('Show Codex accounts')
    await h.press('Use reset', h.card('Personal'))
    await h.key('Escape')
    for (let i = 0; i < 40 && (h.dialog() !== null || h.labelOf(document.activeElement) !== 'Use reset'); i++) await h.wait(100)
    return [h.dialog() === null, h.sent('reset.use').length, h.labelOf(document.activeElement)]
  }, [true, 0, 'Use reset'])

  check('an unconfirmed reset is not offered again, and the numbers are read again', { tab: 'subscriptions' }, async h => {
    h.host['reset.use'] = () => h.refuse('reset_uncertain', 'No answer')
    await h.press('Show Codex accounts')
    await h.press('Use reset', h.card('Personal'))
    const reads = h.sent('subscriptions').length
    await h.press('Use reset', h.dialog())
    await h.wait(200)
    const words = h.text(h.dialog())
    await h.press('Done', h.dialog())
    await h.wait(400)
    return [words.includes('The outcome is unknown'), h.named('button', 'Use reset', h.card('Personal')).disabled, h.sent('subscriptions').length > reads, h.sent('reset.use').length]
  }, [true, true, true, 1])

  check('accounts fold out of the card of their pool, and one that is signed out is shown at once', { tab: 'subscriptions' }, async h => {
    const cards = () => [...document.querySelectorAll('.kq-accounts:not([hidden]) > .kq-card')].map(card => card.getAttribute('aria-label'))
    const folded = cards()
    await h.press('Show Codex accounts')
    const shown = cards()
    const expanded = h.named('button', 'Hide Codex accounts').getAttribute('aria-expanded')
    await h.press('Hide Codex accounts')
    h.state.subscriptions.pools[1].accounts[0].state = 'needsLogin'
    await h.press('Refresh')
    await h.wait(200)
    return [folded, shown, expanded, cards()]
  }, [[], ['Personal', 'Work'], 'true', ['Grok']])

  check('at most three accounts are side by side, fewer when there is less room', { tab: 'subscriptions' }, async h => {
    const [pool] = h.state.subscriptions.pools
    pool.accounts = ['A', 'B', 'C', 'D'].map(id => ({ ...pool.accounts[0], id, name: id }))
    await h.press('Refresh')
    await h.press('Show Codex accounts')
    const root = document.getElementById('root')
    const columns = []
    for (const width of [1400, 1056, 720, 400]) {
      root.style.width = `${width}px`
      await h.wait(100)
      const tops = [...document.querySelectorAll('.kq-accounts:not([hidden]) > .kq-card')].map(card => card.getBoundingClientRect().top)
      columns.push(tops.filter(top => top === tops[0]).length)
    }
    return columns
  }, [3, 3, 2, 1])

  check('the rule is there for two accounts or more, and credits are off until switched on', { tab: 'subscriptions' }, async h => {
    const rules = document.querySelectorAll('[role=tablist][aria-label="Pooling"]').length
    h.named('[role=tab]', 'Round robin').click()
    await h.press('Show Codex accounts')
    const credits = () => h.named('[role=switch]', 'Let Work use credits')
    const before = credits().getAttribute('aria-checked')
    credits().click()
    await h.wait(300)
    return [rules, h.sent('pool.rule'), h.text(document.body).includes('New chats take turns'), before, h.sent('account.credits'), credits().getAttribute('aria-checked')]
  }, [1, [{ provider: 'codex', rule: 'turns' }], true, 'false', [{ id: 'a2', on: true }], 'true'])

  check('the model menu has a fast switch and the accounts of the chat, only for a model of Quota', {}, async h => {
    const opened = []
    const entries = await h.menu('options', { openPane: pane => { opened.push(pane) } })
    const words = h.text(entries)
    h.named('[role=menuitem]', 'Account\nPersonal', entries).click()
    const fast = h.named('[role=switch]', 'Fast mode', entries)
    const row = fast.parentElement.getBoundingClientRect()
    const wholeRow = document.elementFromPoint(row.left + 20, row.top + 10) === fast
    const answer = h.host['chat.fast']
    h.host['chat.fast'] = async params => { await h.wait(100); return answer(params) }
    fast.focus()
    fast.click()
    await h.wait(50)
    const kept = document.activeElement === fast && !fast.disabled
    await h.wait(150)
    let left = 0
    const pane = await h.menu('pane', { dismiss: () => { left++ } })
    const marks = () => [...pane.querySelectorAll('[role=menuitemradio]')].map(row => [row.innerText.trim(), row.getAttribute('aria-checked')])
    const [before, focused] = [marks(), document.activeElement.innerText.trim()]
    pane.querySelectorAll('button')[1].click()
    await h.wait(100)
    h.selection.current = { provider: 'openai', model: 'gpt' }
    const other = await h.menu('options', {})
    return [words, opened, wholeRow, kept, fast.getAttribute('aria-checked'), before, focused, marks(), left, h.sent('chat.account'), other.innerHTML]
  }, [
    'Account Personal Fast mode 2x speed, increased usage', [{ key: 'quota-account', title: 'Account' }], true, true, 'true',
    [['Personal', 'true'], ['Work', 'false']], 'Personal', [['Personal', 'false'], ['Work', 'true']], 1,
    [{ provider: 'codex', model: 'gpt-6.3-astra', chat: 's1', id: 'a2' }], '',
  ])

  check('a switch that fails goes back and says why', { tab: 'subscriptions' }, async h => {
    h.host['account.pause'] = () => h.refuse('internal', 'Disk full.')
    await h.press('Show Codex accounts')
    const toggle = h.card('Work').querySelector('[role=switch]')
    const before = toggle.getAttribute('aria-checked')
    toggle.click()
    await h.wait(300)
    return [before, h.card('Work').querySelector('[role=switch]').getAttribute('aria-checked'), h.text(h.card('Work')).includes('Disk full.')]
  }, ['true', 'true', true])

  check('a sign-in opens the browser and reports its end', { tab: 'subscriptions' }, async h => {
    await h.press('Add subscription')
    await h.press('Sign in, Grok')
    await h.wait(2500)
    return [h.sent('login.start'), h.sent('window.open'), h.sent('login.status').length, h.text(h.dialog()).includes('You are signed in.')]
  }, [[{ provider: 'grok' }], ['https://auth.example.com/start'], 1, true])

  check('Subscriptions is empty until one is added', { tab: 'subscriptions', variant: 'empty' }, async h => {
    const panel = h.text(document.querySelector('[role=tabpanel]'))
    return [panel.includes('No subscriptions yet.'), /Codex|Grok/.test(panel)]
  }, [true, false])

  check('a provider goes with its last account, and the rest stays', { tab: 'subscriptions' }, async h => {
    const groups = () => ['Codex', 'Grok'].filter(name => [...document.querySelectorAll('[role=tabpanel] h2, [role=tabpanel] h3')].some(title => h.text(title) === name))
    const before = groups()
    h.host.subscriptions = () => { const value = structuredClone(h.state.subscriptions); value.pools.find(({ provider }) => provider === 'grok').accounts = []; return h.ok(value) }
    await h.press('Refresh')
    await h.wait(400)
    return [before, groups(), h.text(document.body).includes('No subscriptions yet.')]
  }, [['Codex', 'Grok'], ['Codex'], false])

  check('closing a sign-in cancels it', { tab: 'subscriptions' }, async h => {
    h.host['login.status'] = () => h.ok({ flowId: 'f1', url: 'https://auth.example.com/start', state: 'waiting', message: null })
    await h.press('Add subscription')
    await h.press('Sign in, Codex')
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

  check('an API without known prices has no spend and no limit', { tab: 'apis' }, async h => {
    const row = name => [...document.querySelectorAll('.kq-row')].find(element => element.innerText.startsWith(name))
    return ['Claude', 'Example'].map(name => [h.text(row(name)).includes('Set limit'), /this month|Unknown|unknown/.test(h.text(row(name)))])
  }, [[true, true], [false, false]])

  check('an API added in DSH shows up while the tab is open', { tab: 'apis' }, async h => {
    h.state.apis.apis.push({ ...h.state.apis.apis[2], id: 'new', name: 'Added in Settings' })
    const before = h.text(document.body).includes('Added in Settings')
    h.listeners['llm/adapters-updated']()
    await h.wait(200)
    return [before, h.text(document.body).includes('Added in Settings')]
  }, [false, true])

  check('an API is added in the form of DSH, and a subscription left of its button', { tab: 'apis' }, async h => {
    await h.press('Add API provider')
    await h.wait(300)
    const form = h.text(h.dialog()).includes('Close the form of DSH')
    await h.press('Close the form of DSH')
    const row = [...h.dialog().querySelectorAll('.x_addActions button')].map(h.labelOf)
    await h.press('Add subscription', h.dialog())
    const choices = [...document.querySelectorAll('[role=dialog]')].at(-1)
    return [form, row, h.text(choices).includes('Codex'), h.text(choices).includes('Grok')]
  }, [true, ['Add subscription', 'Add API provider'], true, true])

  check('a plan DSH keeps is chosen in the form of DSH, from the Quota page and from the Models page', { tab: 'subscriptions' }, async h => {
    await h.press('Add subscription')
    const added = /Kimi With a Kimi Code membership\. Added/.test(h.text(h.dialog()))
    await h.press('Add, GLM', h.dialog())
    await h.wait(400)
    const chosen = h.text(h.dialog()).includes('The form for zai')
    await h.press('Close the form of DSH')
    await h.press('Add subscription', h.dialog())
    await h.press('Add, GLM', [...document.querySelectorAll('[role=dialog]')].at(-1))
    await h.wait(400)
    return [added, chosen, h.text(h.dialog()).includes('The form for zai')]
  }, [true, true, true])

  check('every limit has a bar: of a plan, of a key, and of Quota', {}, async h => {
    const bars = () => [...document.querySelectorAll('[role=meter]')].map(bar => [bar.getAttribute('aria-label'), bar.getAttribute('aria-valuetext')])
    const overview = bars()
    await h.press('Subscriptions')
    const plan = bars().filter(([label]) => label.startsWith('Kimi'))
    await h.press('APIs')
    return [overview.filter(([label]) => !/^(Codex|Grok)/.test(label)), plan, bars().some(([label]) => label.startsWith('Kimi')), bars().some(([label]) => label.startsWith('OpenRouter'))]
  }, [
    [['Monthly limit for OpenAI main', '$41.27 of $50 this month'], ['Monthly limit for OpenAI second', 'At least $20.10 of $20 this month'], ['OpenRouter, Weekly key limit', '$84.00 of $100'], ['Kimi, 5 hours', '22% used'], ['Kimi, Weekly', '61% used']],
    [['Kimi, 5 hours', '22% used'], ['Kimi, Weekly', '61% used']], false, true,
  ])

  check('paid credits show how many are left, together and per account', { tab: 'subscriptions' }, async h => {
    const all = h.text(document.body).includes('Paid credits left 1,250')
    await h.press('Show Codex accounts')
    return [all, h.text(h.card('Work')).includes('1,250 credits left.'), h.text(h.card('Personal')).includes('credits left')]
  }, [true, true, false])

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

  check('the tabs, the first card and Refresh stay in place from tab to tab', {}, async h => {
    // At this height Overview scrolls and the other two fit.
    document.getElementById('root').style.height = '1500px'
    const place = element => { const { left, right, top } = element.getBoundingClientRect(); return [left, right, top].join(' ') }
    const places = []
    for (const tab of ['Overview', 'Subscriptions', 'APIs']) {
      await h.press(tab)
      places.push({ fixed: [...document.querySelectorAll('.kq-tabs [role=tab]'), document.querySelector('.kq-card')].map(place).join(), refresh: place(h.named('button', 'Refresh')) })
    }
    const [overview, subscriptions, apis] = places
    const { offsetWidth, clientWidth } = document.querySelector('.kq-scroll')
    return [offsetWidth - clientWidth, overview.fixed === subscriptions.fixed, subscriptions.fixed === apis.fixed, subscriptions.refresh === apis.refresh]
  }, [0, true, true, true])

  check('Overview shows one Codex bar while accounts are pooled, else one for each account', {}, async h => {
    const lines = () => [...document.querySelector('.kq-card').querySelectorAll('[role=meter], [role=progressbar]')].map(meter => meter.getAttribute('aria-label')).filter(name => /^(Codex|Grok)/.test(name))
    const pooled = lines()
    await h.press('Subscriptions')
    await h.press('Off')
    await h.press('Overview')
    return [pooled, lines()]
  }, [['Codex, Weekly', 'Grok, Weekly'], ['Codex · Personal, Weekly', 'Codex · Work, Weekly', 'Grok, Weekly']])
})
