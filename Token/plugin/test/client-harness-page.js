// Runs in the page that client-harness.js builds: DSH's module loader, a stand-in for the host, and hands for the checks.
/* global modules, fixture */
const query = Object.fromEntries(new URLSearchParams(location.search))
const NOW = 1798300800000
const started = performance.now()
Date.now = () => NOW + Math.round(performance.now() - started)
// React would take its turns through a message port, for which Chrome's virtual time does not wait. Without it, React uses timers.
delete window.MessageChannel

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
  // Only parts of DSH that are not on this page use its store.
  if (name.startsWith('@deepseek-ai/dsh-client-store')) return { createSnapshotStore: () => ({}) }
  const react = modules.get('@deepseek-ai/dsh-client-ui-react')
  if (react.provides[name]) return react.provides[name](chunk => load(`${react.id}/${chunk.slice(2)}`))
  return load(name.replace(/\/client$/, ''))
}

document.documentElement.dataset.platform = 'darwin'
document.documentElement.style.colorScheme = query.theme === 'dark' ? 'dark' : 'light'
document.body.toggleAttribute('data-ds-dark-theme', query.theme === 'dark')
if (query.width) document.getElementById('root').style.width = `${query.width}px`
load('@deepseek-ai/dsh-client-ui-theme')
load('@deepseek-ai/dsh-client-ui-layout')
// DSH's theme plugin puts the artwork of every icon in the document once.
document.body.insertAdjacentHTML('afterbegin', `<svg style="position: absolute; width: 0; height: 0">${
  Object.entries(require('@deepseek-ai/dsh-client-ui-primitives/client').ICON_SYMBOLS)
    .map(([id, svg]) => svg.replace('<svg', `<symbol id="${id}"`).replace('</svg>', '</symbol>')).join('')}</svg>`)

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms) })
/** Until the page has drawn what it knows, on a busy computer too. Chrome skips the time in which nothing happens. */
const settled = () => wait(2_000)
const refuse = (code, message) => ({ ok: false, error: { code, message, details: {} } })
const silent = () => { throw new Error('transport failure: HTTP 502') }

/** The settings as DSH keeps them for a page. `subscribe` and `getSnapshot` have to be called on the object. */
class Form {
  #listeners = new Set()
  #stored = { shortenResults: true, shortAnswers: true, lessCode: true }
  #last = Promise.resolve()
  #sent = 0
  snapshot = { status: 'ready', value: { ...this.#stored }, writable: true }
  getSnapshot() { return this.snapshot }
  subscribe(listener) { this.#listeners.add(listener); return () => { this.#listeners.delete(listener) } }
  put(part) { this.snapshot = { ...this.snapshot, ...part }; for (const listener of this.#listeners) listener() }
  /** One change after the other, and of several quick ones only the last shows the new values. */
  set(field, value) {
    const ticket = ++this.#sent
    h.changes.push({ [field]: value })
    const change = this.#last.then(async () => {
      await wait(20)
      const accepted = await h.accept(field, value)
      if (accepted) this.#stored[field] = value
      if (ticket === this.#sent) this.put({ value: { ...this.#stored } })
      return accepted
    })
    this.#last = change.catch(() => {})
    return change
  }
}

/** What the page can meet. Each state is set up before the page opens. */
const STATES = {
  full() {},
  loading() { h.answer = () => new Promise(() => {}); h.form.put({ status: 'loading', value: undefined, writable: false }) },
  unused() { Object.assign(h.savings, { since: '2026-12-26', days: [], tools: [] }) },
  firstDay() { Object.assign(h.savings, { since: '2026-12-26', days: h.savings.days.slice(-1) }) },
  thirdDay() { Object.assign(h.savings, { since: '2026-12-24', days: h.savings.days.slice(-3) }) },
  nothingLeftOut() { for (const one of [...h.savings.days, ...h.savings.tools]) one.left = 0 },
  engineFailed() { h.savings.engine = 'failed' },
  gone() { h.answer = silent; h.form.put({ status: 'unavailable', value: undefined }) },
  unreachable() { h.answer = silent },
  internal() { h.answer = () => refuse('internal', 'EISDIR: illegal operation on a directory, read') },
  notOwner() { h.answer = () => refuse('refused', 'Only the owner of this DeepSeek Harness can see this.') },
  readOnly() { h.form.put({ writable: false }) },
}

const words = {}
const slots = {}
const listeners = {}
const ctx = {
  configForms: { get: row => { if (row !== 'dsh-token') throw new Error(`No settings of ${row}`); return h.form } },
  connection: { rpc: { call: async (channel, method) => {
    if (channel !== '/token' || method !== 'savings') throw new Error(`No ${channel}/${method}`)
    h.asked += 1
    await wait(20)
    return h.answer()
  } } },
  layout: { selectPanel: id => { h.opened.push(id) } },
  locale: {
    register: (ns, _language, dictionary) => { words[ns] = dictionary; return () => {} },
    bind: ns => (key, params = {}) => words[ns][key].replace(/\{(\w+)\}/g, (whole, name) => String(params[name] ?? whole)),
  },
  slots: { inject: (_slot, register) => register(), register: (entry, component) => { slots[entry.name] = { entry, component }; return () => {} } },
  effect: run => { run() },
  on: (event, listener) => { listeners[event] = listener; return () => {} },
}

/** What DSH's renderer does with `inject`: every store under `hooks` becomes a `useName(selector)`. */
function given({ hooks = {}, ...rest }) {
  const { useSyncExternalStore } = require('react')
  for (const [name, store] of Object.entries(hooks)) {
    const subscribe = listener => store.subscribe(listener), read = () => store.getSnapshot()
    rest[`use${name[0].toUpperCase()}${name.slice(1)}`] = select => select(useSyncExternalStore(subscribe, read))
  }
  return rest
}

const labelOf = element => element.getAttribute('aria-label') ?? element.innerText.trim()
/** The luminance of a colour on top of others, as WCAG defines it. */
const canvas = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
function luminance(colours) {
  for (const colour of colours) {
    canvas.fillStyle = colour
    canvas.fillRect(0, 0, 1, 1)
  }
  const [red, green, blue] = [...canvas.getImageData(0, 0, 1, 1).data].map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

let root
const h = window.harness = {
  /** What the host half knows, what it answers, and what DSH says to a change. `show` sets them. */
  savings: null, answer: null, accept: null, form: null,
  /** How often the page asked, the changes it sent, and the pages it opened. */
  asked: 0, changes: [], opened: [],
  states: Object.keys(STATES), slots, wait, settled, silent,

  /** Opens the page anew in one of the STATES, or what Token shows in another slot of DSH. */
  async show(state = 'full', slot = 'main') {
    root?.unmount()
    Object.assign(h, { savings: structuredClone(fixture), answer: () => ({ ok: true, value: structuredClone(h.savings) }), accept: () => true, form: new Form(), asked: 0, changes: [], opened: [] })
    STATES[state]()
    load('@kozu/dsh-token').apply(ctx)
    const { entry, component } = slots[slot]
    root = require('react-dom/client').createRoot(document.getElementById('root'))
    root.render(require('react').createElement(component, { t: ctx.locale.bind(entry.locale), ...given(entry.inject()) }))
    await settled()
  },
  /** The person goes to another page. */
  close() { root.unmount(); root = undefined },
  /** The connection to DSH broke and is back. */
  async reconnect() { listeners['connection/reset'](); await settled() },
  async setVisible(visible) {
    Object.defineProperty(document, 'visibilityState', { value: visible ? 'visible' : 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await settled()
  },

  text: (from = '.token-page') => [...document.querySelectorAll(from)].map(element => element.innerText.replace(/\s+/g, ' ').trim()).join(' | '),
  named(selector, name) {
    const found = [...document.querySelectorAll(selector)].find(element => labelOf(element) === name)
    if (found === undefined) throw new Error(`No ${selector} named "${name}" in: ${h.text()}`)
    return found
  },
  switches: () => [...document.querySelectorAll('[role=switch]')].map(element => element.getAttribute('aria-checked')),
  async press(selector, name) {
    const control = h.named(selector, name)
    control.focus()
    control.click()
    await settled()
    return control
  },
  /** Resolves to whether the page used the key, so that DSH does not scroll with it as well. */
  async key(name, held = {}) {
    const used = !document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...held }))
    await wait(50)
    return used
  },

  /** What is too wide for the page, and texts with less contrast than WCAG's 4.5 to 1. */
  faults() {
    const page = document.querySelector('.token-page')
    const faults = page.scrollWidth > page.clientWidth ? ['The page scrolls sideways'] : []
    const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement
      if (!element.checkVisibility() || walker.currentNode.data.trim() === '') continue
      const behind = []
      for (let at = element; at !== null; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor)
      const [light, dark] = [luminance(behind), luminance([...behind, getComputedStyle(element).color])].sort((a, b) => b - a)
      const contrast = (light + 0.05) / (dark + 0.05)
      if (contrast < 4.5) faults.push(`${contrast.toFixed(1)}: ${walker.currentNode.data}`)
      const { left, right } = element.getBoundingClientRect()
      if (left < 0 || right > page.getBoundingClientRect().right) faults.push(`Outside: ${walker.currentNode.data}`)
    }
    return faults
  },
}

if (query.check) {
  const report = document.createElement('pre')
  report.id = 'report'
  new Function('h', `return (${query.check})(h)`)(h)
    .then(value => ({ value }), error => ({ error: error.stack ?? String(error) }))
    .then(result => { report.textContent = JSON.stringify(result); document.documentElement.append(report) })
} else void h.show(query.state)
