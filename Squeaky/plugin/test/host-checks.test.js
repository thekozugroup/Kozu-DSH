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
  const again = [checks.check(['/a'], { quick: true }), checks.check(['/a'], { ask: true })]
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
  core.answers.check = report('/a', { state: 'unknown', reasons: [{ kind: 'offline', count: 0, names: [] }], askedAt: Date.now(), checkedAt: Date.now() })
  await sent()
  assert.equal((await sent()).length, 1, 'not again at once')
  t.mock.timers.tick(31_000)
  assert.deepEqual(await sent(), [])
})

test('somebody who looks gets news of what is old', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 * DAY })
  const { core, checks } = make()
  const looked = async () => { core.calls = []; checks.look(['/a', '/b']); await settle(); return core.asked('check').map(({ path, quick }) => [path, quick]) }
  assert.deepEqual(await looked(), [['/a', false], ['/b', false]])
  assert.deepEqual(await looked(), [])
  t.mock.timers.tick(121_000)
  assert.deepEqual(await looked(), [['/a', true], ['/b', true]])
  t.mock.timers.tick(DAY)
  assert.deepEqual(await looked(), [['/a', false], ['/b', false]], 'sizes are measured once a day')
  checks.note('/b', refusal('busy', 'Xcode'))
  assert.deepEqual(await looked(), [['/b', true]])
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
  write(at('data', 'squeaky', 'reports.json'), [report('/old'), { path: 5 }, 'odd'])
  const { checks } = make()
  await checks.ready
  assert.equal(checks.report('/old').state, 'backedUp')
  await checks.check(['/a'])
  checks.keep(new Set(['/a']))
  assert.equal(checks.report('/old'), undefined)
  await checks.close()
  assert.deepEqual(read(at('data', 'squeaky', 'reports.json')).map(({ path }) => path), ['/a'])
  await checks.check(['/b'])
  assert.equal(checks.report('/b'), undefined, 'nothing starts any more')
})
