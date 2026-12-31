import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { at, read, settle, write } from './setup.js'
import { Engine, refusal, report } from './fakes.js'
const { Checks } = await import('../lib/checks.js')

const DAY = 86_400_000
let checks
const make = () => {
  const core = new Engine()
  checks = new Checks({ core, folder: at('data', 'squeaky'), about: async path => ({ path, own: ['x'] }) })
  return { core, checks }
}
afterEach(async () => { await checks.close() })

test('no more than three projects are looked at together, and the progress is told', async () => {
  const { core, checks } = make()
  const gates = []
  core.answers.check = params => new Promise((resolve) => { gates.push(() => { resolve(report(params.path)) }) })
  const all = checks.check(['/a', '/b', '/c', '/d'])
  await settle()
  assert.equal(core.asked('check').length, 3)
  assert.deepEqual([checks.progress, checks.doing('/a'), checks.doing('/d'), checks.doing('/e')], [{ done: 0, of: 4 }, 'checking', 'waiting', null])
  gates.shift()()
  await settle()
  assert.deepEqual([checks.progress, checks.doing('/d')], [{ done: 1, of: 4 }, 'checking'])
  for (const open of gates) open()
  await all
  assert.equal(checks.progress, null)
  assert.equal(checks.report('/d').state, 'backedUp')
})

test('a second wish for a project that waits joins the first', async () => {
  const { core, checks } = make()
  let open
  core.answers.check = params => new Promise((resolve) => { open ??= () => { resolve(report('/a')) }; if (params.path !== '/a') resolve(report(params.path)) })
  const running = checks.check(['/a'], { quick: true })
  await settle()
  const again = [{ quick: true }, { ask: true }, { quick: true }].map(how => checks.check(['/a'], how))
  await settle()
  assert.equal(core.asked('check').length, 1, 'one look at a folder at a time')
  core.answers.check = params => report(params.path)
  open()
  await Promise.all([running, ...again])
  const [, second, ...rest] = core.asked('check')
  assert.deepEqual([second.quick, 'answers' in second, rest], [false, false, []], 'the more thorough wish counts')
})

test('what a server said before is passed on, unless it has to be asked or did not answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 * DAY })
  const { core, checks } = make()
  const sent = async (how) => { await checks.check(['/a'], how); return core.asked('check').at(-1).answers }
  assert.deepEqual(await sent(), [])
  assert.equal((await sent()).length, 1)
  assert.equal(await sent({ ask: true }), undefined)
  core.answers.check = report('/a', { state: 'unknown', reasons: [{ kind: 'changed', count: 1, names: ['a'] }, { kind: 'offline', count: 0, names: [] }], askedAt: Date.now(), checkedAt: Date.now() })
  await sent()
  t.mock.timers.tick(60_000)
  assert.equal((await sent()).length, 1, 'not again at once')
  t.mock.timers.tick(1)
  assert.deepEqual(await sent(), [])
  core.answers.check = report('/a', { state: 'unknown', reasons: [{ kind: 'refused', count: 0, names: ['github.com'] }], askedAt: 0 })
  await sent()
  assert.equal((await sent()).length, 1, 'to ask one that wants a sign-in again can cost a touch on a security key')
})

/** What the engine says when a server is silent, or `null`: it answers. */
const about = (path, silent) => silent === null ? report(path) : report(path, {
  state: 'unknown', reasons: [{ kind: 'offline', count: 1, names: [silent] }], hosts: [], asked: false, server: { ...report(path).server, host: silent, match: 'unknown' },
})

test('a server that did not answer is not asked for the next project, unless it answered for another one', async () => {
  const { core, checks } = make()
  const silent = { '/a': 'far.example', '/b': 'slow.example', '/c': null, '/d': null }
  core.answers.check = ({ path }) => about(path, silent[path] ?? null)
  const quiet = async (paths) => { core.calls = []; await checks.check(paths); return Object.fromEntries(core.asked('check').map(({ path, quiet }) => [path, quiet])) }
  assert.deepEqual(await quiet(['/a', '/b', '/c', '/d', '/e']), { '/a': [], '/b': [], '/c': [], '/d': ['far.example', 'slow.example'], '/e': ['far.example', 'slow.example'] })
  // One large project can be too much for a server that answers for all others. Also one without a server of its own can have asked it.
  core.answers.check = ({ path }) => path === '/b' ? about(path, 'github.com') : report(path, { server: null })
  assert.deepEqual(Object.values(await quiet(['/b', '/c', '/d', '/e'])), [[], [], [], []])
  assert.deepEqual(await quiet(['/a']), { '/a': [] }, 'and the next time it is asked again')
})

test('a project that a thread just worked in does not wait for the others', async () => {
  const { core, checks } = make()
  const order = [], gates = []
  core.answers.check = params => new Promise((resolve) => { order.push(params.path); gates.push(() => { resolve(report(params.path)) }) })
  const all = checks.check(['/a', '/b', '/c', '/d', '/e', '/f'])
  await settle()
  const soon = [checks.check(['/e'], { quick: true, soon: true }), checks.check(['/g'], { quick: true, soon: true })]
  await settle()
  assert.deepEqual(order, ['/a', '/b', '/c', '/e'], 'there is one more place for these')
  gates[0]()
  await settle()
  assert.deepEqual(order.slice(4), ['/g'])
  while (checks.progress !== null) { for (const open of gates) open(); await settle() }
  await Promise.all([all, ...soon])
  assert.deepEqual([order.slice(5), core.asked('check')[3].quick], [['/d', '/f'], false], 'and the first wish was more thorough')
})

test('when Squeaky ends, nobody waits for a look that never comes', async () => {
  const { core, checks } = make()
  core.answers.check = () => new Promise(() => {})
  await checks.stored.change(() => ({ version: 1, reports: [] }))
  const all = ['/a', '/b', '/c', '/d'].map(path => checks.check([path]))
  await settle()
  await checks.close()
  await all[3]
  await checks.check(['/e'])
  assert.deepEqual(core.asked('check').map(({ path }) => path), ['/a', '/b', '/c'])
})

test('somebody who looks gets news of what is old', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 * DAY })
  const { core, checks } = make()
  const looked = async (seen = 'list') => { core.calls = []; checks.look(['/a', '/b'], seen); await settle(); return core.asked('check').map(({ path, quick }) => [path, quick]) }
  assert.deepEqual(await looked(), [['/a', false], ['/b', false]])
  t.mock.timers.tick(120_000)
  assert.deepEqual(await looked(), [])
  t.mock.timers.tick(1)
  assert.deepEqual([await looked('marks'), await looked()], [[], [['/a', true], ['/b', true]]], 'the marks in the sidebar need less')
  t.mock.timers.tick(900_001)
  assert.deepEqual(await looked('marks'), [['/a', true], ['/b', true]])
  t.mock.timers.tick(DAY)
  assert.deepEqual(await looked(), [['/a', false], ['/b', false]], 'sizes are measured once a day')
  checks.note('/b', refusal('busy', 'Xcode'))
  assert.deepEqual(await looked('marks'), [['/b', true]])
})

test('a quick look keeps the sizes of caches', async () => {
  const { checks } = make()
  const cache = (path, bytes) => ({ path, folder: true, bytes, ignored: true })
  checks.found(report('/a', { bytes: 1000, caches: [cache('/Library/X', 70), cache('node_modules', 300), cache('dist', 50)] }))
  checks.found(report('/a', { quick: true, bytes: 600, caches: [cache('node_modules', 0), cache('.next', 0)] }))
  const { caches, bytes } = checks.report('/a')
  assert.deepEqual([caches.map(({ path, bytes }) => [path, bytes]), bytes], [[['node_modules', 300], ['/Library/X', 70], ['.next', 0]], 900])
})

test('a failure is noted beside the last report, until a look succeeds', async () => {
  const { core, checks } = make()
  await checks.check(['/a'])
  core.answers.check = () => { throw refusal('no_git') }
  await checks.check(['/a'])
  assert.deepEqual([checks.report('/a').state, checks.problem('/a')], ['backedUp', { code: 'no_git', message: '' }])
  core.answers.check = params => report(params.path, { state: 'empty' })
  await checks.check(['/a'])
  assert.deepEqual([checks.report('/a').state, checks.problem('/a')], ['empty', undefined])
})

test('reports last longer than DSH, but not longer than their project', async () => {
  const FILE = at('data', 'squeaky', 'reports.json')
  write(FILE, { version: 1, reports: [report('/old'), { path: 5 }, 'odd', { ...report('/half'), hosts: undefined }] })
  const { checks } = make()
  await checks.ready
  assert.deepEqual([checks.report('/old').state, checks.report('/half')], ['backedUp', undefined])
  checks.keep(new Set(['/a']))
  assert.equal(checks.report('/old'), undefined)
  await checks.close()
  const next = make().checks
  await next.check(['/a'])
  await next.close()
  const { version, reports } = read(FILE)
  assert.deepEqual([version, reports.map(({ path }) => path)], [1, ['/a']])
  await next.check(['/b'])
  assert.equal(next.report('/b'), undefined, 'nothing starts any more')
  const last = make().checks
  last.found(report('/a', { state: 'empty' }))
  await last.ready
  assert.equal(last.report('/a').state, 'empty', 'what is new counts more than what is in the file')
})

test('reports of another Squeaky are made again', async () => {
  write(at('data', 'squeaky', 'reports.json'), { version: 2, reports: [report('/old')] })
  const { checks } = make()
  await checks.ready
  assert.equal(checks.report('/old'), undefined)
})

test('to measure asks no server, and leaves out what cannot be looked at', async () => {
  const { core, checks } = make()
  core.answers.check = ({ path }) => { if (path === '/b') throw refusal('unreadable'); return report(path) }
  assert.deepEqual([...(await checks.measure(['/a', '/b', '/c', '/d'])).keys()].sort(), ['/a', '/c', '/d'])
  assert.ok(core.asked('check').every(({ local }) => local === true))
  assert.deepEqual([checks.report('/a'), checks.problem('/b')], [undefined, undefined], 'it says nothing about whether they are backed up')
})
