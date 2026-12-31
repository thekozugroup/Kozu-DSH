/** The built page with DSH's own components, in a headless Chrome. Needs both apps (see client-harness.js), and `npm run build` first. */
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { buildPage, inPage, missing } from './client-harness.js'

describe('the page', { skip: missing !== undefined && `${missing} is missing`, concurrency: 4 }, () => {
  let page
  before(() => { page = buildPage() })
  after(() => { page?.remove() })
  /** `run` runs in the page, so it can use nothing from this file. */
  const check = (name, query, run, expected) => test(name, async () => { assert.deepEqual(await inPage(page.folder, run, query), expected) })

  for (const theme of ['light', 'dark']) {
    for (const width of [1100, 390]) {
      check(`every state can be read and fits, ${theme} at ${width} points`, { theme, width }, async h => {
        const faults = {}
        for (const state of h.states) {
          await h.show(state)
          if (document.querySelector('.token-more')) await h.press('button', 'By tool')
          const found = h.faults()
          if (h.text() === '' || found.length > 0) faults[state] = found
        }
        return faults
      }, {})
    }
  }

  // What was left out

  check('the total stands above a chart of the last 30 days, with a date every week up to today', {}, async h => {
    await h.show()
    return [h.text('.token-figure'), h.text('.token-legend'), h.text('.token-date'), document.querySelectorAll('.token-column').length, h.text().includes('Counting started')]
  }, ['About 3M tokens, 30%', 'Total Left out 3M Read by the model 6.8M Tokens', 'Nov 28 | Dec 5 | Dec 12 | Dec 19 | Dec 26', 30, false])

  check('before anything was counted, the page says when it starts', {}, async h => {
    await h.show('unused')
    return [h.text('.token-status'), document.querySelector('.token-figure, .token-chart, .token-more'), h.switches().length]
  }, ['Nothing counted yet. The next tool result in any session is counted here.', null, 3])

  check('the chart comes with the second day, and the first weeks say when counting started', {}, async h => {
    const seen = []
    for (const state of ['firstDay', 'thirdDay']) {
      await h.show(state)
      seen.push([h.text('.token-figure'), h.text('.token-group:first-child > .token-hint'), document.querySelectorAll('.token-column').length, h.text('.token-more')])
    }
    return seen
  }, [
    ['About 19K tokens, 34%', 'Counting started Dec 26. Earlier use is not included.', 0, 'By tool'],
    ['About 280K tokens, 32%', 'Counting started Dec 24. Earlier use is not included.', 3, 'By tool'],
  ])

  check('a day on which more was looked up than left out is drawn as 0, and the total subtracts it', {}, async h => {
    await h.show()
    h.savings.days = [{ date: '2026-12-25', left: -100, read: 500 }, { date: '2026-12-26', left: 400, read: 600 }]
    await h.reconnect()
    const [first, second] = [...document.querySelectorAll('.token-bar')].map(bar => [...bar.children].map(part => part.dataset.series))
    document.querySelector('.token-plot').focus()
    await h.key('Home')
    return [h.text('.token-figure'), first, second, h.text('.token-legend')]
  }, ['About 300 tokens, 21%', ['read'], ['left', 'read'], 'Fri, Dec 25 Left out 0 Read by the model 500 Tokens'])

  check('every column is as high as its day, with what was left out at the bottom', {}, async h => {
    await h.show()
    h.savings.days = [{ date: '2026-12-25', left: 600, read: 400 }, { date: '2026-12-26', left: 1, read: 399 }]
    await h.reconnect()
    const plot = document.querySelector('.token-plot').getBoundingClientRect()
    const above = edge => Math.round((plot.bottom - edge) * 10) / 10
    const lines = [...document.querySelectorAll('.token-line')].map(line => [line.innerText, above(line.getBoundingClientRect().bottom)])
    const parts = [...document.querySelectorAll('.token-bar')].map(bar => [...bar.children].map(part => [part.dataset.series, above(part.getBoundingClientRect().bottom), above(part.getBoundingClientRect().top)]))
    const colours = selector => ['left', 'read'].map(series => getComputedStyle(document.querySelector(`${selector}[data-series=${series}]`)).backgroundColor)
    return [plot.height, lines, parts, colours('.token-swatch').join() === colours('.token-bar ').join(), new Set(colours('.token-swatch')).size]
  }, [160, [['0', 0], ['250', 40], ['500', 80], ['750', 120], ['1K', 160]], [
    [['left', 0, 94.8], ['read', 96.8, 160]],
    // However little it is, it can be seen.
    [['left', 0, 1], ['read', 3, 64]],
  ], true, 2])

  check('a total that is not above 0 is None', {}, async h => {
    await h.show('nothingLeftOut')
    const zero = h.text('.token-figure')
    h.savings.days[3].left = -9_000
    await h.reconnect()
    const below = [h.text('.token-figure'), h.text('.token-legend')]
    for (const day of h.savings.days) Object.assign(day, { left: 0, read: 0 })
    h.savings.tools = []
    await h.reconnect()
    return [zero, below, h.text('.token-figure'), document.querySelector('.token-chart, .token-more')]
  }, ['None', ['None', 'Total Left out 0 Read by the model 6.8M Tokens'], 'None', null])

  check('the arrow opens a table by tool, with the most left out first', {}, async h => {
    await h.show()
    const table = document.querySelector('.token-table')
    const state = button => [button.getAttribute('aria-expanded'), document.getElementById(button.getAttribute('aria-controls')).checkVisibility(), document.activeElement === button]
    const before = table.checkVisibility()
    const open = state(await h.press('button', 'By tool'))
    const rows = [...table.rows].map(row => [...row.cells].map(cell => cell.innerText).join(' | '))
    return [before, open, rows, state(await h.press('button', 'By tool'))]
  }, [false, ['true', true, true], [
    'Tool | Left out | Read by the model',
    'Commands | 2.1M, 53% | 1.8M',
    'Searches | 500K, 42% | 680K',
    'File lists | 150K, 35% | 270K',
    'MCP tools | 99K, 30% | 230K',
    'Web | 59K, 30% | 140K',
    'Other tools | 49K, 30% | 110K',
    'Files | 0 | 3.5M',
  ], ['false', false, true]])

  check('keys go through the days, and only a day chosen that way is read out', {}, async h => {
    await h.show()
    const chart = document.querySelector('.token-chart')
    const spoken = () => chart.querySelector('[role=status]').textContent
    document.querySelector('.token-plot').focus()
    const said = [spoken()]
    for (const name of ['ArrowLeft', 'ArrowRight', 'ArrowLeft', 'Home', 'ArrowLeft', 'ArrowRight', 'End', 'Escape']) {
      await h.key(name)
      said.push(spoken())
    }
    const day = document.querySelectorAll('.token-column')[24]
    day.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    await h.wait(50)
    const pointed = [h.text('.token-legend'), spoken()]
    day.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
    await h.wait(50)
    return [said, pointed, h.text('.token-legend-period'), chart.querySelectorAll('[role=status], [aria-live]').length]
  }, [[
    '', 'Sat, Dec 26. Left out 19K. Read by the model 37K', 'Sat, Dec 26. Left out 19K. Read by the model 37K', 'Fri, Dec 25. Left out 120K. Read by the model 360K',
    'Fri, Nov 27. Left out 110K. Read by the model 370K', 'Fri, Nov 27. Left out 110K. Read by the model 370K', 'Sat, Nov 28. Left out 23K. Read by the model 24K',
    'Sat, Dec 26. Left out 19K. Read by the model 37K', '',
  ], ['Mon, Dec 21 Left out 210K Read by the model 420K Tokens', ''], 'Total', 1])

  check('the chosen day stands out in the chart, until the focus leaves', {}, async h => {
    await h.show()
    const plot = document.querySelector('.token-plot')
    const standOut = () => [...document.querySelectorAll('.token-column')].flatMap((column, index) => getComputedStyle(column).backgroundColor === 'rgba(0, 0, 0, 0)' ? [] : [index])
    plot.focus()
    const ring = getComputedStyle(plot).outlineStyle
    const used = [await h.key('ArrowLeft'), await h.key('ArrowDown')]
    const seen = [standOut()]
    // Someone deleted the older counts.
    h.savings.days = h.savings.days.slice(-3)
    await h.reconnect()
    seen.push(standOut(), h.text('.token-legend-period'))
    plot.blur()
    await h.wait(50)
    return [ring, used, ...seen, standOut(), h.text('.token-legend-period')]
  }, ['solid', [true, false], [29], [2], 'Sat, Dec 26', [], 'Total'])

  check('a refresh says nothing, not even while today is chosen with the keys', {}, async h => {
    await h.show()
    document.querySelector('.token-plot').focus()
    await h.key('End')
    const said = document.querySelector('.token-spoken').textContent
    h.savings.days.at(-1).left += 9_000
    await h.reconnect()
    return [said !== '' && document.querySelector('.token-spoken').textContent === said, h.text('.token-legend')]
  }, [true, 'Sat, Dec 26 Left out 28K Read by the model 37K Tokens'])

  check('the chart leaves shortcuts to the browser', {}, async h => {
    await h.show()
    document.querySelector('.token-plot').focus()
    const used = []
    for (const held of ['altKey', 'ctrlKey', 'metaKey']) used.push(await h.key('ArrowLeft', { [held]: true }))
    return [used, h.text('.token-legend-period')]
  }, [[false, false, false], 'Total'])

  check('a tap on a day shows its figures until the chart loses the focus', { width: 390 }, async h => {
    await h.show()
    const day = document.querySelectorAll('.token-column')[24]
    // What a finger does before its tap counts as a click
    for (const type of ['pointerover', 'pointerout']) day.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch', relatedTarget: document.body }))
    document.querySelector('.token-plot').focus()
    day.click()
    await h.wait(50)
    const shown = h.text('.token-legend-period')
    h.named('button', 'By tool').focus()
    await h.wait(50)
    return [shown, h.text('.token-legend-period')]
  }, ['Mon, Dec 21', 'Total'])

  check('page, groups, switches, chart and table say to a screen reader what they are', {}, async h => {
    await h.show('loading')
    const loading = document.querySelector('.token-status').getAttribute('role')
    await h.show()
    const by = (element, attribute) => document.getElementById(element.getAttribute(attribute))?.innerText
    const page = document.querySelector('.token-page'), plot = document.querySelector('.token-plot')
    return [
      [page.tagName, page.ariaLabel, page.lang], loading, [...document.querySelectorAll('.token-group')].map(group => by(group, 'aria-labelledby')),
      [...document.querySelectorAll('[role=switch]')].map(control => by(control, 'aria-describedby') === control.closest('.token-row').querySelector('.token-hint').innerText),
      [plot.role, plot.ariaLabel], document.querySelector('.token-table').ariaLabel,
    ]
  }, [['SECTION', 'Token', 'en'], 'status', ['Tool results in the last 30 days', 'Settings'], [true, true, true], ['application', 'Daily tokens in tool results. Use the left and right arrow keys to read each day.'], 'By tool'])

  // Settings

  check('every switch changes its own setting', {}, async h => {
    await h.show()
    const before = h.switches()
    for (const name of ['Shorten tool results', 'Keep answers short', 'Write less code']) await h.press('[role=switch]', name)
    await h.press('[role=switch]', 'Keep answers short')
    return [before, h.changes, h.switches()]
  }, [['true', 'true', 'true'], [{ shortenResults: false }, { shortAnswers: false }, { lessCode: false }, { shortAnswers: true }], ['false', 'true', 'false']])

  check('a double click is one change, and the switch keeps the focus', {}, async h => {
    await h.show()
    const control = h.named('[role=switch]', 'Write less code')
    control.focus()
    control.click()
    control.click()
    await h.settled()
    return [h.changes, h.switches()[2], document.activeElement === control]
  }, [[{ lessCode: false }], 'false', true])

  check('of two quick changes, neither switch goes back in between', {}, async h => {
    await h.show()
    const seen = []
    h.named('[role=switch]', 'Shorten tool results').click()
    await h.wait(10)
    h.named('[role=switch]', 'Keep answers short').click()
    for (let step = 0; step < 20; step++) {
      await h.wait(5)
      seen.push(h.switches().join())
    }
    return [...new Set(seen)]
  }, ['false,false,true'])

  check('a change that was not saved goes back, and its row says so until one is', {}, async h => {
    await h.show()
    const seen = []
    for (const accept of [() => false, h.silent, () => true]) {
      h.accept = accept
      const control = await h.press('[role=switch]', 'Keep answers short')
      const alert = document.querySelector('.token-row [role=alert]')
      seen.push([h.switches()[1], alert?.innerText ?? null, alert === null || alert.closest('.token-row').contains(control)])
    }
    return seen
  }, [
    ['true', 'This setting was not saved. Try again.', true],
    ['true', 'This setting was not saved. Try again.', true],
    ['false', null, true],
  ])

  for (const theme of ['light', 'dark']) {
    check(`the message about it can be read, ${theme}`, { theme }, async h => {
      await h.show()
      h.accept = () => false
      await h.press('[role=switch]', 'Keep answers short')
      return [h.text('.token-error'), h.faults()]
    }, ['This setting was not saved. Try again.', []])
  }

  check('a change that arrived although its answer was lost is not called unsaved', {}, async h => {
    await h.show()
    h.accept = (field, value) => {
      h.form.put({ value: { ...h.form.snapshot.value, [field]: value } })
      throw new Error('transport failure: HTTP 502')
    }
    // DSH keeps showing what it has saved.
    h.form.set = new Proxy(h.form.set, { apply: async (set, form, [field, value]) => { h.changes.push({ [field]: value }); await h.wait(20); return h.accept(field, value) } })
    await h.press('[role=switch]', 'Keep answers short')
    return [h.switches()[1], h.text('.token-row [role=alert]')]
  }, ['false', ''])

  check('a switch follows a change made in another window, also after a change that failed or was saved here', {}, async h => {
    await h.show()
    const elsewhere = async value => { h.form.put({ value: { ...h.form.snapshot.value, shortAnswers: value } }); await h.settled(); return [h.switches()[1], h.text('.token-row [role=alert]')] }
    h.accept = () => false
    await h.press('[role=switch]', 'Keep answers short')
    const seen = [await elsewhere(false), await elsewhere(true)]
    h.accept = () => true
    await h.press('[role=switch]', 'Keep answers short')
    return [...seen, await elsewhere(true)]
  }, [['false', ''], ['true', ''], ['true', '']])

  check('settings that cannot be changed say so', {}, async h => {
    await h.show('readOnly')
    await h.press('[role=switch]', 'Shorten tool results')
    return [h.changes, h.text('.token-group > .token-hint'), [...document.querySelectorAll('[role=switch]')].every(control => control.disabled)]
  }, [[], 'These settings are read-only here. | In Chat mode and Minimal mode, the model is not asked for short answers or less code.', true])

  check('at 390 points a switch stays beside its text, and the chart keeps its place for every day', { width: 390 }, async h => {
    await h.show()
    const beside = [...document.querySelectorAll('.token-row')].filter(row => row.querySelector('[role=switch]')).map(row => {
      const [text, control] = [row.querySelector('.token-row-text'), row.querySelector('[role=switch]')].map(element => element.getBoundingClientRect())
      return control.left >= text.right && control.top > text.top && control.bottom < text.bottom
    })
    const places = new Set()
    document.querySelector('.token-plot').focus()
    for (let day = 0; day < 30; day++) {
      await h.key('ArrowLeft')
      places.add(document.querySelector('.token-plot').getBoundingClientRect().top)
    }
    return [beside, places.size]
  }, [[true, true, true], 1])

  // What can go wrong

  check('loading says so, and that it takes long after eight seconds', {}, async h => {
    await h.show('loading')
    const soon = h.text('.token-status')
    await h.wait(8_000)
    return [soon, h.text('.token-status'), h.switches()]
  }, ['Loading…', 'This is taking longer than usual…', []])

  check('a failed refresh keeps the figures and says how old they are, until another one works', {}, async h => {
    await h.show()
    h.answer = h.silent
    await h.reconnect()
    const failed = [h.text('.token-figure'), h.text('.token-group [role=alert]')]
    h.answer = () => ({ ok: true, value: { ...h.savings, days: h.savings.days.map(day => ({ ...day, left: 0 })) } })
    await h.press('button', 'Try again')
    return [failed, h.text('.token-figure'), document.querySelector('[role=alert]')]
  }, [['About 3M tokens, 30%', 'DeepSeek Harness did not answer. Check that it is still running, then try again. Last updated 8:00 AM.'], 'None', null])

  check('without any figures, the page says what went wrong and tries again', {}, async h => {
    const seen = []
    for (const state of ['unreachable', 'internal', 'notOwner']) {
      await h.show(state)
      await h.press('button', 'Try again')
      seen.push([h.text('.token-group [role=alert]'), document.querySelector('.token-status'), h.asked, h.switches().length])
    }
    return seen
  }, [
    ['DeepSeek Harness did not answer. Check that it is still running, then try again.', null, 2, 3],
    ['Token could not read its figures. Try again. If this message comes back, restart DeepSeek Harness.', null, 2, 3],
    ['Only the owner of this DeepSeek Harness can see this.', null, 2, 3],
  ])

  check('"Try again" keeps the focus while the page reads, and leaves it to the title when it worked', {}, async h => {
    await h.show('unreachable')
    h.answer = async () => { await h.wait(500); return h.silent() }
    const button = h.named('button', 'Try again')
    button.focus()
    const kept = []
    for (const read of [h.reconnect, () => h.press('button', 'Try again')]) {
      const done = read()
      await h.wait(100)
      kept.push([button.disabled, document.activeElement === button])
      await done
      kept.push([button.disabled, document.activeElement === button])
    }
    h.answer = () => ({ ok: true, value: h.savings })
    await h.press('button', 'Try again')
    return [kept, document.activeElement.tagName]
  }, [[[false, true], [false, true], [false, true], [false, true]], 'H1'])

  check('a page that recovers by itself leaves the focus where it is', {}, async h => {
    await h.show('unreachable')
    const control = h.named('[role=switch]', 'Write less code')
    control.focus()
    h.answer = () => ({ ok: true, value: h.savings })
    await h.reconnect()
    return [h.text('.token-figure'), document.activeElement === control]
  }, ['About 3M tokens, 30%', true])

  check('when the engine fails, the page says so and the rest stays usable', {}, async h => {
    await h.show('engineFailed')
    await h.press('[role=switch]', 'Shorten tool results')
    return [h.text('[role=alert]'), h.text('.token-figure'), h.changes]
  }, ['Token cannot shorten or count tool results right now. Restart DeepSeek Harness. If this message comes back, uninstall Token and install it again.', 'About 3M tokens, 30%', [{ shortenResults: false }]])

  check('when the engine failed before anything was counted, the page promises no counting', {}, async h => {
    await h.show('unused')
    h.savings.engine = 'failed'
    await h.reconnect()
    return h.text('.token-status')
  }, 'Nothing counted yet.')

  check('what DSH says about an internal error is folded', {}, async h => {
    await h.show('internal')
    const [toggle, retry] = document.querySelectorAll('.token-group button')
    const shown = () => h.text('.token-group:first-child').includes('EISDIR')
    const before = shown()
    toggle.click()
    await h.wait(50)
    return [toggle.innerText, before, shown(), retry.innerText]
  }, ['Token could not read its figures. Try again. If this message comes back, restart DeepSeek Harness.', false, true, 'Try again'])

  check('when Token is not running, the page says only that', {}, async h => {
    await h.show('gone')
    return [h.text(), document.querySelectorAll('.token-page button').length]
  }, ['Token Token is not running. Restart DeepSeek Harness. If this message comes back, uninstall Token and install it again.', 0])

  // In DSH

  check('the figures are read again every minute while the page is visible, and after a reconnect', {}, async h => {
    await h.show()
    const asked = [h.asked]
    await h.wait(60_000)
    asked.push(h.asked)
    await h.setVisible(false)
    await h.wait(120_000)
    asked.push(h.asked)
    await h.setVisible(true)
    asked.push(h.asked)
    await h.reconnect()
    asked.push(h.asked)
    return asked
  }, [1, 2, 2, 3, 4])

  check('once the person has left the page, nothing is read', {}, async h => {
    await h.show()
    h.close()
    await h.wait(120_000)
    await h.setVisible(true)
    await h.reconnect()
    return h.asked
  }, 1)

  check('the Plugins page of DSH leads to this one', {}, async h => {
    await h.show('full', 'plugins.bundle.config')
    await h.press('button', 'Open Token')
    return [h.slots['plugins.bundle.config'].entry.key, h.text('.token-summary'), h.opened]
  }, ['@kozu/dsh-token', 'Token See what was left out and change the settings on the Token page in the sidebar. Open Token', ['token']])

  check('the page and its row in the sidebar belong together', {}, async h => {
    await h.show()
    const { main: { entry: page }, 'sidebar.panellist': { entry: row, component: Icon } } = h.slots
    return [page.key, row.id, row.order, row.label(), Icon({ size: 16 }).props.size, h.text('.token-page h1'), h.text('.token-page h2')]
  }, ['token', 'token', 40, 'Token', 16, 'Token', 'Tool results in the last 30 days | Settings'])
})
