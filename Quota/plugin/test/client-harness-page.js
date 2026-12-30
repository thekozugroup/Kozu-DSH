// Runs in the page that client-harness.js builds: DSH's module loader, a stand-in for the host, and hands for the checks.
/* global modules, fixtures */
window.onerror = message => { document.title = String(message); console.error(message) }
const query = Object.fromEntries(new URLSearchParams(location.search))
const NOW = 1798300800000
const started = performance.now()
Date.now = () => NOW + Math.round(performance.now() - started)

const loaded = new Map()
function load(key) {
  if (loaded.has(key)) return loaded.get(key)
  const entry = modules.get(key)
  if (entry === undefined) throw new Error(`No module ${key}`)
  const exports = entry.factory(name => name.startsWith('./') ? load(`${entry.id}/${name.slice(2)}`) : require(name))
  loaded.set(key, exports)
  for (const { text } of Object.values(entry.meta?.().stylesheets ?? {})) {
    const style = document.createElement('style')
    style.textContent = text({ asset: path => path })
    document.head.append(style)
  }
  return exports
}
function require(name) {
  // Only DSH's settings forms use the store, and Quota has none.
  if (name.startsWith('@deepseek-ai/dsh-client-store')) return { createSnapshotStore: () => ({}) }
  const react = modules.get('@deepseek-ai/dsh-client-ui-react')
  if (react.provides[name]) return react.provides[name](chunk => load(`${react.id}/${chunk.slice(2)}`))
  return load(name.replace(/\/client$/, ''))
}

document.documentElement.dataset.platform = 'darwin'
document.documentElement.style.colorScheme = query.theme === 'dark' ? 'dark' : 'light'
document.body.toggleAttribute('data-ds-dark-theme', query.theme === 'dark')
load('@deepseek-ai/dsh-client-ui-theme')
load('@deepseek-ai/dsh-client-ui-layout')
// DSH's theme plugin puts the artwork of every icon in the document once.
document.body.insertAdjacentHTML('afterbegin', `<svg style="position: absolute; width: 0; height: 0">${
  Object.entries(require('@deepseek-ai/dsh-client-ui-primitives/client').ICON_SYMBOLS)
    .map(([id, svg]) => svg.replace('<svg', `<symbol id="${id}"`).replace('</svg>', '</symbol>')).join('')}</svg>`)

const state = structuredClone(fixtures)
const calls = []
const ok = value => ({ ok: true, value: structuredClone(value) })
const refuse = (code, message) => ({ ok: false, error: { code, message, details: {} } })
const { subscriptions, apis, usage } = state
const accountOf = id => subscriptions.pools.flatMap(pool => pool.accounts).find(account => account.id === id)
const without = (list, id) => list.filter(item => item.id !== id)
const chat = { fast: { on: false, description: '2x speed, increased usage' }, account: { id: 'a1', choices: [{ id: 'a1', name: 'Personal' }, { id: 'a2', name: 'Work' }] } }
const selection = { current: { provider: 'quota-codex', model: 'gpt-6.3-astra' } }
const host = {
  usage: ({ range }) => ok({ ...usage, range, days: range === 'today' ? usage.days.slice(-1) : usage.days }),
  subscriptions: () => ok(subscriptions),
  'account.pause': ({ id, paused }) => { accountOf(id).paused = paused; return ok(subscriptions) },
  'account.import': ({ id }) => { subscriptions.importable = without(subscriptions.importable, id); return ok(subscriptions) },
  'account.remove': ({ id }) => { for (const pool of subscriptions.pools) pool.accounts = without(pool.accounts, id); return ok(subscriptions) },
  'account.credits': ({ id, on }) => { accountOf(id).credits.on = on; return ok(subscriptions) },
  'pool.rule': ({ provider, rule }) => { subscriptions.pools.find(pool => pool.provider === provider).rule = rule; return ok(subscriptions) },
  'chat.options': () => ok(chat),
  'chat.fast': ({ on }) => { chat.fast.on = on; return ok(chat) },
  'chat.account': ({ id }) => { chat.account.id = id; return ok(chat) },
  'login.start': () => ok({ flowId: 'f1', url: 'https://auth.example.com/start', state: 'waiting', message: null }),
  'login.status': () => ok({ flowId: 'f1', url: 'https://auth.example.com/start', state: 'done', message: null }),
  'login.cancel': () => ok(null),
  'reset.prepare': () => ok({ ticket: 'k', expiresAt: NOW + 60_000, accountName: 'Personal', windowLabel: 'Weekly', usedPercent: 82 }),
  'reset.use': () => {
    accountOf('a1').resets = []
    accountOf('a1').windows[0].usedPercent = 0
    return ok({ result: 'reset', subscriptions })
  },
  apis: () => ok(apis),
  'api.limit': ({ id, monthlyUsd }) => { apis.apis.find(api => api.id === id).monthlyLimitUsd = monthlyUsd; return ok(apis) },
}
window.open = url => { calls.push(['window.open', url]); return null }

const VARIANTS = {
  loading() { for (const method of ['usage', 'subscriptions', 'apis']) host[method] = () => new Promise(() => {}) },
  error() {
    host.usage = () => refuse('core_unavailable', 'The helper stopped')
    host.subscriptions = () => refuse('internal', 'The account list could not be read.')
    host.apis = () => { throw new Error('HTTP 502') }
  },
  empty() {
    Object.assign(usage, { sources: [], models: [], days: usage.days.map(({ date }) => ({ date, sources: [] })), billed: { usd: 0, partial: false }, planValue: { usd: 0, partial: false } })
    for (const pool of subscriptions.pools) Object.assign(pool, { accounts: [], combined: [] })
    subscriptions.importable = []
    Object.assign(apis, { apis: [] })
  },
  /** What can go wrong with accounts and limits, and a month with five sources. */
  trouble() {

    const [codex, grok] = subscriptions.pools
    Object.assign(codex.accounts[0], { state: 'needsLogin', windows: [] })
    codex.accounts[1].state = 'limited'
    codex.accounts[1].windows[0].usedPercent = 100
    codex.combined = []
    Object.assign(grok.accounts[0], { paused: true })
    apis.apis[0].spentThisMonth.usd = 48.6
    Object.assign(apis.apis[2], { spentThisMonth: null, monthlyLimitUsd: 100, blocked: 'unchecked' })
    apis.apis[3].monthlyLimitUsd = 25
    usage.billed = { usd: 0, partial: true }
    usage.sources.splice(1, 0, { id: 'grok', name: 'Grok', kind: 'subscription', requests: 14, totalTokens: 0, cost: null })
    const sizes = Object.entries({ codex: 9e5, 'api:openai-main': 3e5, 'api:workstation': 2e5, 'api:example': 1e5 })
    usage.days = Array.from({ length: 30 }, (_, index) => ({
      date: new Date(Date.UTC(2026, 10, 27 + index)).toISOString().slice(0, 10),
      sources: index < 12 ? [] : sizes.map(([id, size], nth) => ({ id, totalTokens: Math.round(size * (1 + Math.sin(index * (nth + 1)))) })),
    }))
    for (const day of usage.days) day.models = day.sources.map(({ id, totalTokens }) => ({ source: id, model: 'example-chat', totalTokens }))
  },
}
VARIANTS[query.variant]?.()

const words = {}
const slots = {}
const listeners = {}
const ctx = {
  connection: { rpc: { call: async (_channel, method, params) => {
    calls.push([method, params])
    await wait(20)
    return host[method](params)
  } } },
  locale: {
    register: (ns, _language, dictionary) => { words[ns] = dictionary; return () => {} },
    bind: ns => (key, params = {}) => words[ns][key].replace(/\{(\w+)\}/g, (whole, name) => String(params[name] ?? whole)),
  },
  slots: { inject: (_slot, register) => register(), register: (entry, component) => { slots[entry.name] = { entry, component }; return () => {} } },
  inject: (_services, apply) => { apply(ctx) },
  modelDirectories: { directoryFor: () => ({ store: { subscribe: () => () => {}, getSnapshot: () => selection } }) },
  logger: { error: error => { calls.push(['logged', String(error)]) } },
  effect: run => { run() },
  on: (event, listener) => { listeners[event] = listener; return () => {} },
  remote: { $on: (event, listener) => { listeners[event] = listener; return () => {} } },
}
load('@kozu/dsh-quota').apply(ctx)

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms) })
const text = (from = document.body) => from.innerText.replace(/\s+/g, ' ')
const labelOf = element => element.getAttribute('aria-label') ?? element.innerText.trim()
const named = (selector, name, from = document) => {
  const found = [...from.querySelectorAll(selector)].find(element => labelOf(element) === name)
  if (found === undefined) throw new Error(`No ${selector} named "${name}" in: ${text(from)}`)
  return found
}
const press = async (name, from) => {
  const button = named('button, [role=tab]', name, from)
  button.focus()
  button.click()
  await wait(150)
}
const key = async (name, on = document.activeElement) => {
  on.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  await wait(80)
}
const fill = async (label, value) => {
  const field = [...document.querySelectorAll('label')].find(element => element.innerText === label).control
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  await wait(50)
}
/** One of the two parts Quota adds to DSH's model menu. */
const menu = async (slot, owner) => {
  const { entry, component } = slots[`conversation.input.model.${slot}`]
  const React = require('react')
  const place = document.createElement('div')
  place.style.width = '240px'
  document.body.prepend(place)
  require('react-dom/client').createRoot(place)
    .render(React.createElement(component, { t: ctx.locale.bind(entry.locale), sessionId: 's1', locked: false, ...entry.inject('s1'), ...owner }))
  await wait(200)
  return place
}
window.harness = {
  menu, selection,
  calls, host, state, slots, listeners, ok, refuse, wait, text, labelOf, named, press, key, fill,
  card: name => named('.kq-card', name),
  dialog: () => document.querySelector('[role=dialog]'),
  sent: method => calls.filter(([name]) => name === method).map(([, params]) => params),
}

/** DSH's own Models page, as far as Quota touches it: its add button works once the settings are read. */
function ModelsPage() {
  const { createElement: h, useEffect, useState } = require('react')
  const [ready, setReady] = useState(false)
  const [open, setOpen] = useState(false)
  const [provider, setProvider] = useState('amazon-bedrock')
  useEffect(() => { setTimeout(() => { setReady(true) }, 60) }, [])
  const { entry, component } = slots['settings.models.footer']
  return h('div', { 'data-slot-factory': '' },
    open
      ? h('div', null,
          h('select', { 'aria-label': 'Provider', value: provider, onChange: event => { setProvider(event.target.value) } }, ['amazon-bedrock', 'zai'].map(id => h('option', { key: id, value: id }, id))),
          h('p', null, `The form for ${provider}`),
          h('button', { onClick: () => { setOpen(false) } }, 'Close the form of DSH'))
      : h('div', { className: 'x_addActions', style: { display: 'flex' } },
          h('button', { className: 'x_addButton', disabled: !ready, onClick: () => { setOpen(true) } }, h('svg'), 'Add model provider')),
    h(component, { t: ctx.locale.bind(entry.locale), ...entry.inject() }))
}

async function show() {
  const { entry, component } = slots.main
  const React = require('react')
  require('react-dom/client').createRoot(document.getElementById('root'))
    .render(React.createElement(component, { t: ctx.locale.bind(entry.locale), ...entry.inject(), renderFactorySlot: () => React.createElement(ModelsPage) }))
  await wait(200)
  if (query.tab) await press(words.quota[query.tab])
  for (const name of query.press?.split('|') ?? []) await press(name)
  if (!query.press) document.activeElement.blur()
  if (query.scroll) document.querySelector('.kq-scroll').scrollTop = Number(query.scroll)
}
const shown = show()
if (query.check) {
  const report = document.createElement('pre')
  report.id = 'report'
  shown.then(() => new Function('h', `return (${query.check})(h)`)(window.harness))
    .then(value => ({ value }), error => ({ error: error.stack ?? String(error) }))
    .then(result => { report.textContent = JSON.stringify(result); document.documentElement.append(report) })
}
