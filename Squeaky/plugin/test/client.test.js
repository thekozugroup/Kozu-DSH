import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, test } from 'node:test'
import { remove, restore, tidy } from '../client/actions.ts'
import { ago, listed, moment, parent, sayFor, short, size } from '../client/format.ts'
import { en } from '../client/locales.ts'
import { groupOf, matched, removable, statement, stays, wrong } from '../client/says.ts'
import { Squeaky } from '../client/state.ts'
import { report } from './fakes.js'

const t = (key, params = {}) => {
  assert.ok(Object.hasOwn(en, key), `there are no words for ${key}`)
  return en[key].replace(/\{(\w+)\}/g, (_, name) => { assert.ok(name in params, `${key} needs ${name}`); return String(params[name]) })
}
const mac = sayFor(t, true)
const pc = sayFor(t, false)
const settle = () => new Promise((resolve) => { setImmediate(resolve) })
const state = (state, reasons = [], more) => ({ report: report('/work/a', { state, reasons, ...more }), problem: null })
const reason = (kind, count = 1) => ({ kind, count, names: [] })

test('sizes read as in Finder', () => {
  assert.deepEqual([0, 1, 999, 1000, 999_499, 999_500, 48_290_000, 119_000_000, 999_600_000, 1_234_000_000, 5e15].map(size),
    ['0 bytes', '1 byte', '999 bytes', '1 KB', '999 KB', '1 MB', '48.3 MB', '119 MB', '1 GB', '1.23 GB', '5,000 TB'])
})

test('times read as somebody would say them', () => {
  const now = new Date(2026, 11, 31, 15, 0).getTime()
  const at = (...parts) => new Date(...parts).getTime()
  const plain = text => text.replace(/\s/g, ' ')
  assert.deepEqual([now + 5000, now - 59_000, now - 60_000, at(2026, 11, 31, 9), at(2026, 11, 30, 23), at(2026, 11, 28), at(2026, 10, 3), at(2025, 10, 3)].map(when => ago(when, now)),
    ['just now', 'just now', '1 minute ago', '6 hours ago', 'yesterday', '3 days ago', 'on Nov 3', 'on Nov 3, 2025'])
  assert.equal(ago(at(2026, 11, 31, 23, 30), at(2027, 0, 1, 0, 30)), '1 hour ago', 'and not yesterday')
  assert.deepEqual([at(2026, 11, 31, 18), at(2027, 0, 1, 9), at(2027, 0, 7, 9)].map(when => plain(moment(when, now))), ['today at 6:00 PM', 'tomorrow at 9:00 AM', 'on Jan 7, 2027 at 9:00 AM'])
})

test('paths and lists', () => {
  assert.deepEqual([short('/Users/alex/a', '/Users/alex'), short('/Users/alex', '/Users/alex'), short('/Users/alexa', '/Users/alex')], ['~/a', '~', '/Users/alexa'])
  assert.deepEqual([parent('/a/b'), parent('/a')], ['/a', '/'])
  assert.deepEqual([listed(['a']), listed(['a', 'b']), listed(['a', 'b', 'c'])], ['a', 'a and b', 'a, b and c'])
  assert.deepEqual([mac.names(['a', 'b', 'c']), mac.names(['a', 'b', 'c'], 9), mac.names([], 4)], ['a, b, c', 'a, b and 7 more', ''])
})

test('the words fit the computer', () => {
  assert.deepEqual([mac('reveal'), pc('reveal')], ['Show in Finder', 'Show in the file manager'])
  assert.match(wrong(mac, { code: 'unreadable', message: '' }), /System Settings/)
  assert.doesNotMatch(wrong(pc, { code: 'unreadable', message: '' }), /System Settings|macOS/)
  for (const key of Object.keys(en).filter(key => key.endsWith('.mac'))) assert.ok(Object.hasOwn(en, key.replace(/mac$/, 'pc')), key)
  for (const key of Object.keys(en).filter(key => key.endsWith('.one'))) assert.ok(Object.hasOwn(en, key.replace(/one$/, 'other')), key)
})

/** The members of a union in types.ts. */
const types = readFileSync(new URL('../client/types.ts', import.meta.url), 'utf8')
const union = name => [...new RegExp(`type ${name} =([^\\n]*(?:\\n {2}\\|[^\\n]*)*)`).exec(types)[1].matchAll(/'(\w+)'/g)].map(match => match[1])

test('there are words for all that can be found or go wrong', () => {
  assert.equal(union('Kind').length, 20)
  for (const kind of union('Kind')) assert.match(statement(mac, state('notBackedUp', [reason(kind, 2)])), /\.$/, kind)
  for (const one of union('State')) assert.match(statement(mac, state(one, [reason('commits')])), /\.$/, one)
  for (const one of union('Stays')) assert.match(stays(mac, state('backedUp', [], { stays: one, partOf: '/work/whole' })), /^(It|Another|DeepSeek|The) .*\.$/, one)
  for (const code of [...union('ErrorCode'), 'unreachable']) assert.match(wrong(mac, { code, message: 'Xcode' }), /\.$| Xcode$/, code)
  for (const match of ['same', 'ahead', 'behind', 'diverged', 'missing', 'unknown']) assert.ok(matched(mac, { match, ahead: 1, behind: 2 }))
  // The page lists the names that the engine gives for these.
  for (const kind of ['changed', 'untracked', 'hidden', 'stash', 'commits', 'inside', 'checkouts', 'insideUnknown', 'unreadable', 'away', 'largeFiles']) t(`kind.${kind}`)
  for (const code of ['notBackedUp', 'private', 'stays', 'unknown']) mac(`why.${code}`)
})

test('one line says how a project is', () => {
  assert.equal(statement(mac, { report: null }), 'Waiting to be checked…')
  assert.equal(statement(mac, state('backedUp')), 'Everything committed is on github.com.')
  assert.equal(statement(mac, state('backedUp', [], { private: [{ path: '.env' }] })), 'Everything committed is on github.com. 1 private file is only on this Mac.')
  assert.equal(statement(mac, state('backedUp', [], { private: [{ path: '.env' }], onlyHereCount: 2, tags: ['v1'] })), 'Everything committed is on github.com. 1 private file, 2 ignored files and 1 tag are only on this Mac.')
  assert.equal(statement(mac, state('notBackedUp', [reason('changed')])), '1 changed file is only on this Mac.')
  assert.equal(statement(pc, state('notBackedUp', [reason('untracked', 3), reason('commits', 1200), reason('stash')])), '1,200 commits, 3 new files and 1 stash are only on this computer.')
  assert.equal(statement(mac, state('notBackedUp', [reason('commits', 2), reason('noServer', 0)])), 'It is not connected to a server like GitHub. 2 commits are only on this Mac.')
  assert.equal(statement(mac, state('unknown', [reason('offline', 0)], { server: null })), 'The server cannot be reached. Check your connection, then check again.')
})

test('only what is backed up and may go can be chosen', () => {
  assert.deepEqual(['backedUp', 'notBackedUp', 'unknown', 'noGit', 'empty', 'missing'].map(one => [groupOf(state(one)), removable(state(one))]),
    [['backedUp', true], ['notBackedUp', false], ['unknown', false], ['notBackedUp', false], ['nothing', false], ['unknown', false]])
  assert.equal(removable(state('backedUp', [], { stays: 'home' })), false)
  assert.deepEqual([groupOf({ report: null, problem: null }), groupOf({ report: null, problem: { code: 'busy' } }), removable({ report: null })], ['waiting', 'unknown', false])
})

// The state that outlives the page.
let squeaky, asked, answers, marks
const view = (revision, more) => ({ ok: true, value: { revision, mac: true, projects: [], checking: null, cleanup: { running: false }, ...more } })
beforeEach(() => {
  globalThis.document = { visibilityState: 'visible' }
  marks = false
  asked = []
  answers = { view: async ({ seen }) => seen === 'r1' ? { ok: true, value: { revision: 'r1' } } : view('r1') }
  squeaky = new Squeaky((method, params) => { asked.push([method, params]); return answers[method](params) }, () => marks)
})
afterEach(() => { squeaky.close(); delete globalThis.document })

test('the page asks when it opens, often while something happens, and not once it is closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let told = 0
  squeaky.subscribe(() => { told++ })
  const close = squeaky.open()
  await settle()
  assert.deepEqual([asked, told, squeaky.getSnapshot().view.revision], [[['view', { seen: undefined, looking: true }]], 1, 'r1'])
  t.mock.timers.tick(30_000)
  await settle()
  assert.deepEqual([asked[1], told], [['view', { seen: 'r1', looking: false }], 1], 'nothing was new, so nothing is drawn again')
  answers.view = async () => view('r2', { checking: { done: 0, of: 2 } })
  t.mock.timers.tick(30_000)
  await settle()
  t.mock.timers.tick(800)
  await settle()
  assert.equal(asked.length, 4)
  close()
  t.mock.timers.tick(600_000)
  await settle()
  assert.equal(asked.length, 4)
})

test('without a page it only asks for the marks in the sidebar, and never in a hidden window', async () => {
  squeaky.notice()
  assert.equal(asked.length, 0)
  marks = true
  document.visibilityState = 'hidden'
  squeaky.notice()
  assert.equal(asked.length, 0)
  document.visibilityState = 'visible'
  squeaky.notice()
  await settle()
  assert.equal(asked.length, 1)
})

test('a change while an answer is on its way is asked for once more', async () => {
  const gates = []
  answers.view = () => new Promise((resolve) => { gates.push(resolve) })
  const first = squeaky.refresh()
  void squeaky.refresh()
  void squeaky.refresh(true)
  gates.shift()(view('r1'))
  await settle()
  gates.shift()(view('r2'))
  await first
  assert.deepEqual([asked.map(([, { looking }]) => looking), squeaky.getSnapshot().view.revision], [[false, true], 'r2'])
})

test('a failed answer keeps what is known', async () => {
  await squeaky.refresh()
  answers.view = () => { throw new Error('HTTP 502') }
  await squeaky.refresh()
  assert.deepEqual([squeaky.getSnapshot().view.revision, squeaky.getSnapshot().problem], ['r1', { code: 'unreachable', message: 'HTTP 502' }])
  answers.view = async () => view('r3')
  await squeaky.refresh()
  assert.equal(squeaky.getSnapshot().problem, null)
})

const notice = () => squeaky.getSnapshot().notice
test('a removal can be undone from its message', async () => {
  answers.remove = async () => ({ ok: true, value: { done: ['r-a', 'r-b'], failed: [], bytes: 5 } })
  answers.restore = async () => ({ ok: true, value: { done: ['r-a', 'r-b'], failed: [], bytes: 0 } })
  await remove(squeaky, mac, [{ id: 'a', title: 'A', report: { seen: 's' } }, { id: 'b', title: 'B', report: null }])
  assert.deepEqual(asked.find(([method]) => method === 'remove')[1], { items: [{ id: 'a', seen: 's' }, { id: 'b', seen: '' }] })
  assert.deepEqual([notice().text, notice().good], ['2 projects are in the Trash', true])
  notice().undo()
  await settle()
  await settle()
  assert.deepEqual(asked.find(([method]) => method === 'restore')[1], { ids: ['r-a', 'r-b'] })
  assert.equal(notice().text, '2 projects are back')
})

test('what did not work is said, with the reason', async () => {
  const failed = (id, code, message = '') => ({ id, title: id, code, message })
  answers.remove = async () => ({ ok: true, value: { done: [], failed: [failed('A', 'busy', 'Xcode')], bytes: 0 } })
  await remove(squeaky, mac, [{ id: 'a', title: 'A', report: null }])
  assert.deepEqual([notice().text, notice().good, notice().undo], ['“A” was not moved. It is in use by Xcode. Quit that first.', false, undefined])
  answers.restore = async () => ({ ok: true, value: { done: [], failed: [failed('A', 'refused'), failed('B', 'refused')], bytes: 0 } })
  await restore(squeaky, mac, [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
  assert.match(notice().text, /^2 projects could not be put back\. macOS lets only Finder/)
  answers.clear = async () => ({ ok: true, value: { bytes: 5, gone: ['dist'], kept: [{ path: 'target', code: 'busy', message: 'cargo' }] } })
  await tidy(squeaky, mac, { id: 'a', title: 'A' }, 'clear')
  assert.equal(notice().text, 'target: It is in use by cargo. Quit that first.')
  answers.clear = async () => { throw new Error('gone') }
  await tidy(squeaky, mac, { id: 'a', title: 'A' }, 'clear')
  assert.match(notice().text, /did not answer/)
})
