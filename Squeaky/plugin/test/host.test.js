import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { at, read, settle, until, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { apply, Config } = await import('../lib/index.js')
const { hash } = await import('../lib/projects.js')

let running
/** Squeaky in a DSH with the projects `a` and `b`, which have one thread each. */
function start({ settings = {}, services = {}, before = () => {}, plugin = apply } = {}) {
  const channels = {}
  const chosen = { ...Object.fromEntries(Object.entries(Config).map(([key, { value }]) => [key, value])), ...settings }
  const dsh = running = new Dsh({
    connection: { rpc: { handle: (channel, handler) => { channels[channel] = handler } } }, webServer: {},
    settings: { configure: (options) => { dsh.configured = options; return () => {} } }, ...services,
  })
  for (const name of ['b', 'a']) {
    mkdirSync(at('work', name), { recursive: true })
    dsh.project(name, at('work', name))
    dsh.thread(`${name}1`, at('work', name))
  }
  before(dsh)
  plugin(dsh.ctx, Object.fromEntries(Object.keys(chosen).map(key => [key, { get: () => chosen[key] }])))
  const call = (method, params = {}, peer = { principal: { kind: 'owner' } }) => channels['/squeaky'](method, params, new AbortController().signal, peer)
  const value = async (method, params) => {
    const answer = await call(method, params)
    assert.equal(answer.ok, true, JSON.stringify(answer))
    return answer.value
  }
  return {
    dsh, engine: dsh.engine, channels, call, value,
    refused: async (code, method, params) => {
      const { ok, error } = await call(method, params)
      assert.deepEqual([ok, error?.code, error?.details], [false, code, {}])
    },
    set: (changes) => { Object.assign(chosen, changes); dsh.emit('loader/volatile-update', Object.keys(changes).map(key => [key])) },
    /** The page is open, and wants to know what is new. */
    look: () => value('view', { looking: true, open: true }),
    project: async title => (await value('view')).projects.find(project => project.title === title),
    checked: () => dsh.engine.asked('check').map(({ path, quick, answers }) => [path.split('/').at(-1), quick, answers === undefined ? 'ask' : 'known']),
  }
}
afterEach(async () => {
  if (running === undefined) return
  await running.dispose()
  const { warnings, expected = [] } = running
  assert.deepEqual(warnings, expected, 'what goes wrong where nobody waits for it is only told in the log')
})
/** What a DSH needs in which threads can write files. */
const TOOLS = { shellEnv: { register() {} }, systemPrompt: { getContextOrder: () => 1, context() {} }, sandboxPolicy: { resolve: () => ({}), registerWritableRoot: () => () => {} } }

test('nothing is removed until somebody turns it on', () => {
  const { scrubMode, scripts, cleanup, scratch } = Object.fromEntries(Object.entries(Config).map(([key, { value }]) => [key, value]))
  assert.deepEqual([scrubMode, scripts, cleanup, scratch], [false, false, 'off', true])
})

test('each kind of computer gets the engine that was made for it', async (t) => {
  const mine = Object.fromEntries(['platform', 'arch'].map(key => [key, Object.getOwnPropertyDescriptor(process, key)]))
  t.after(() => { Object.defineProperties(process, mine) })
  const engines = { 'darwin arm64': 'dsh-squeaky', 'darwin x64': 'dsh-squeaky', 'linux x64': 'dsh-squeaky-linux-x86_64', 'linux arm64': 'dsh-squeaky-linux-aarch64' }
  for (const [computer, program] of Object.entries(engines)) {
    const [platform, arch] = computer.split(' ')
    Object.defineProperties(process, { platform: { ...mine.platform, value: platform }, arch: { ...mine.arch, value: arch } })
    const { apply: plugin } = await import(`../lib/index.js?${computer.replace(' ', '-')}`)
    const { value } = start({ plugin })
    assert.deepEqual([basename(squeakyTest.core.options.command), (await value('view')).mac], [program, platform === 'darwin'])
    await running.dispose()
  }
  process.env.DSH_SQUEAKY_CORE = '/own/engine'
  t.after(() => { delete process.env.DSH_SQUEAKY_CORE })
  start()
  assert.equal(squeakyTest.core.options.command, '/own/engine')
})

test('only the owner of this DSH is answered', async () => {
  const { call, dsh, engine } = start()
  for (const peer of [{ principal: { kind: 'guest' } }, {}, null]) {
    for (const method of ['view', 'remove', 'cleanup.use']) {
      const { ok, error } = await call(method, { items: [] }, peer)
      assert.deepEqual([ok, typeof error.code, error.details], [false, 'string', {}])
    }
  }
  assert.deepEqual([engine.asked('remove'), dsh.changes], [[], []])
})

test('the page reaches the listed methods and no other, and has to say what it means', async () => {
  const { refused, engine } = start()
  for (const method of ['constructor', '__proto__', 'toString', '', 'scratch.close', 'about']) await refused('invalid', method)
  for (const [method, params] of [
    ['remove', {}], ['remove', { items: 'a' }], ['remove', { items: [null] }], ['remove', { items: [{ id: 'x', seen: 'y' }, null] }], ['remove', { items: [{ id: 'x' }] }],
    ['restore', {}], ['restore', { ids: [1] }], ['dismiss', {}], ['clear', {}], ['clear', { id: 'x', names: 'y' }], ['discard', { id: 'x' }], ['reveal', {}], ['cleanup.use', {}], ['caches.clear', {}],
  ]) await refused('invalid', method, params)
  for (const [method, params] of [['clear', { id: 'x' }], ['discard', { id: 'x', names: [] }], ['reveal', { id: 'x' }], ['reveal.removed', { id: 'x' }]]) await refused('missing', method, params)
  await refused('expired', 'cleanup.use', { ticket: 'x' })
  assert.deepEqual(engine.calls.filter(([method]) => ['remove', 'clear', 'discard', 'restore'].includes(method)), [])
})

test('a page that sends nothing gets an answer, and one never gets nothing', async () => {
  const { channels, value } = start()
  const { ok, value: view } = await channels['/squeaky']('view', undefined, new AbortController().signal, { principal: { kind: 'owner' } })
  assert.deepEqual([ok, view.projects.length], [true, 2])
  assert.deepEqual([await value('check', { ids: [] }), await value('temporary.clear')], [null, { count: 0, bytes: 0 }])
})

test('the page gets what it shows, and only the revision when nothing is new', async () => {
  const { value, dsh, engine, project, look } = start({ settings: { scrubMode: true } })
  engine.answers.check = ({ path }) => report(path, { checkedAt: 5, askedAt: 5, caches: Array.from({ length: 30 }, (_, index) => ({ path: `${index}/dist`, folder: true, bytes: 2, ignored: true })) })
  await look()
  await until(async () => { assert.ok((await project('a')).report && (await project('b')).report) })
  const view = await until(async () => { const view = await value('view', { open: true }); assert.equal(view.checking, null); return view })
  const { report: found, ...rest } = view.projects[0]
  assert.deepEqual(rest, { id: rest.id, title: 'a', path: at('work', 'a'), usedAt: 1000, archivedAt: null, uses: [{ id: 'p-a', title: 'a' }], threads: ['a1'], doing: null, working: false, disk: null, problem: null })
  assert.ok(!('answers' in found) && !('measuredAt' in found), 'what only the Host needs stays there')
  assert.deepEqual([found.caches.length, found.cacheCount, found.cacheBytes], [20, 30, 60])
  assert.deepEqual([view.git, view.stopped, view.elsewhere, view.temporary, view.removed, view.cleanup], [true, null, 0, { held: null, moved: null }, [], { running: false, next: null, last: null }])
  assert.deepEqual(await value('view', { seen: view.revision }), { revision: view.revision })
  await dsh.workspaceRegistry.archiveSession('a1')
  const next = await value('view', { seen: view.revision })
  assert.deepEqual([next.projects[0].threads, typeof next.projects[0].archivedAt], [[], 'number'])
})

test('no page waits long for an engine that is busy or does not run', async () => {
  const { value, engine } = start({ settings: { scrubMode: true }, services: TOOLS })
  const { promise, resolve } = Promise.withResolvers()
  engine.answers.about = async () => { await promise; return { git: false } }
  engine.answers['scratch.list'] = async () => { await promise; return [{ name: 'x', bytes: 7, files: 2 }] }
  engine.answers.check = () => promise
  await value('view')
  assert.deepEqual(engine.asked('scratch.list'), [], 'the sidebar does not need this')
  const began = performance.now()
  const first = await value('view', { looking: true, open: true })
  assert.ok(performance.now() - began < 1000)
  assert.deepEqual([first.git, first.temporary.held, first.projects.length], [true, null, 2])
  assert.equal(squeakyTest.core.woken, 1, 'one that ended starts again when somebody looks')
  resolve()
  await until(async () => {
    const { git, temporary } = await value('view', { open: true })
    assert.deepEqual([git, temporary.held], [false, { threads: 1, bytes: 7 }])
  })
})

test('projects are only looked at in Scrub mode', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { dsh, look, set, checked } = start()
  await look()
  set({ ownNames: ['*.sketch'], scripts: true })
  dsh.emit('api-session/status', 'a1', false)
  t.mock.timers.tick(1500)
  await settle()
  assert.deepEqual(checked(), [])
  set({ scrubMode: true })
  await until(() => { assert.deepEqual(checked(), [['a', false, 'known'], ['b', false, 'known']]) })
})

test('what a thread did is looked at before everything else', async (t) => {
  const { dsh, engine, value, checked } = start({ settings: { scrubMode: true }, before: (dsh) => { for (const name of 'cdefgh') dsh.project(name, at('work', name)) } })
  engine.answers.check = () => new Promise(() => {})
  await value('check')
  await until(() => { assert.equal(checked().length, 3) })
  await settle()
  const { length } = checked()
  assert.equal(length, 3, 'the others wait')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The last one in the list.
  dsh.emit('api-session/status', 'b1', false)
  t.mock.timers.tick(1500)
  await until(() => { assert.deepEqual(checked().slice(length).map(([name]) => name), ['b']) })
})

test('a project is looked at again a moment after a thread did something in it', async (t) => {
  const { dsh, engine, project, look, checked } = start({ settings: { scrubMode: true } })
  await look()
  await until(async () => { assert.ok((await project('b')).report && (await project('a')).report) })
  engine.calls = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const working = async () => Promise.all(['a', 'b'].map(async title => (await project(title)).working))
  // One that DSH has not listed yet.
  dsh.emit('api-session/status', 'unknown', true)
  dsh.emit('api-session/status', 'b1', true)
  assert.deepEqual(await working(), [false, true])
  dsh.emit('api-session/status', 'b1', false)
  t.mock.timers.tick(1000)
  dsh.emit('api-session/status', 'b1', true)
  t.mock.timers.tick(5000)
  await settle()
  assert.deepEqual([checked(), await working()], [[], [false, true]], 'it works again')
  const { promise, resolve } = Promise.withResolvers()
  engine.answers.check = async ({ path }) => { await promise; return report(path) }
  dsh.emit('api-session/status', 'b1', false)
  dsh.emit('api-session/status', 'unknown', false)
  t.mock.timers.tick(1500)
  await until(() => { assert.deepEqual(checked(), [['b', true, 'known']]) })
  assert.deepEqual(await working(), [false, true], 'nobody knows yet what it did')
  dsh.emit('api-session/status', 'b1', true)
  resolve()
  await until(async () => { assert.equal((await project('b')).doing, null) })
  await settle()
  assert.deepEqual(await working(), [false, true], 'it did not wait for that')
  dsh.emit('api-session/status', 'b1', false)
  t.mock.timers.tick(1500)
  await until(async () => { assert.deepEqual(await working(), [false, false]) })
})

test('the list is kept newer while somebody sees it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { engine, look, value, project, checked } = start({ settings: { scrubMode: true } })
  await look()
  await until(async () => { assert.ok((await project('b')).report && (await project('a')).report) })
  engine.calls = []
  t.mock.timers.tick(120_001)
  await value('view', { looking: true })
  await settle()
  assert.deepEqual(checked(), [], 'the marks in the sidebar need less')
  await look()
  await until(() => { assert.deepEqual(checked(), [['a', true, 'known'], ['b', true, 'known']]) })
})

test('what is wrong with a project is told beside it, and what is wrong with the engine only once', async () => {
  const { engine, look, project } = start({ settings: { scrubMode: true } })
  engine.answers.check = ({ path }) => { throw path === at('work', 'a') ? refusal('unreadable', 'denied') : refusal('core_unavailable') }
  await look()
  await until(async () => { assert.deepEqual((await project('a')).problem, { code: 'unreadable', message: 'denied' }) })
  assert.equal((await project('b')).problem, null)
})

test('a helper that works in another folder counts there, also one that was at it before Squeaky', async () => {
  const { dsh, project } = start({
    before: (dsh) => {
      dsh.thread('helper', at('work', 'a', 'src'), { origin: 'subagent', parentSessionId: 'b1' })
      dsh.agents.set('helper', { id: 'helper', status: 'running', session: { header: { id: 'helper' } } })
      dsh.agents.set('b1', { id: 'b1', status: 'idle', session: { header: { id: 'b1' } } })
    },
  })
  assert.deepEqual([(await project('a')).working, (await project('b')).working], [true, false])
  assert.deepEqual((await project('a')).threads, ['a1'], 'it is no thread of its own')
  dsh.emit('api-session/status', 'helper', false)
  await until(async () => { assert.equal((await project('a')).working, false) })
})

test('a new private name changes what counts, in every project', async () => {
  const { engine, set, project, look, checked } = start({ settings: { scrubMode: true } })
  await look()
  await until(async () => { assert.ok((await project('b')).report && (await project('a')).report) })
  engine.calls = []
  set({ ownNames: ['customers-*.csv'] })
  await until(() => { assert.deepEqual(checked(), [['a', true, 'known'], ['b', true, 'known']]) })
  assert.deepEqual(engine.asked('check').map(({ own }) => own), [['customers-*.csv'], ['customers-*.csv']])
  assert.deepEqual(engine.asked('check')[0].projects, [at('work', 'a'), at('work', 'b')], 'the engine knows all projects, so that none goes with another')
})

test('to check again asks the servers, for one project or all', async () => {
  const { engine, value, project, checked } = start()
  const { id } = await project('b')
  await value('check', { ids: [id, 'unknown'] })
  await until(() => { assert.deepEqual(checked(), [['b', false, 'ask']]) })
  engine.calls = []
  await value('check')
  await until(() => { assert.deepEqual(checked(), [['a', false, 'ask'], ['b', false, 'ask']]) })
})

test('while something happens to a project, nobody looks at it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { dsh, engine, value, look, project, checked } = start({ settings: { scrubMode: true } })
  const { promise, resolve } = Promise.withResolvers()
  engine.answers.clear = async () => { await promise; return { bytes: 1, gone: [], kept: [] } }
  const { id } = await project('a')
  const clearing = value('clear', { id })
  await until(async () => { assert.equal((await project('a')).doing, 'clearing') })
  await look()
  await value('check')
  dsh.emit('api-session/status', 'a1', false)
  t.mock.timers.tick(1500)
  await until(() => { assert.ok(checked().length > 0) })
  assert.deepEqual(await value('caches'), [])
  await settle()
  assert.deepEqual([...new Set(checked().map(([name]) => name))], ['b'])
  resolve()
  await clearing
  assert.equal((await project('a')).doing, null)
})

test('Finder opens on a project, and on one in the Trash that only the person may take out', async () => {
  const { dsh, engine, value, look, project, refused } = start()
  mkdirSync(at('trash'))
  engine.answers.remove = ({ path }) => { renameSync(path, at('trash', 'a')); return { trash: at('trash', 'a'), freed: 0, trashed: 1, at: 1, report: report(path) } }
  const { id } = await project('a')
  await value('reveal', { id })
  const { done } = await value('remove', { items: [{ id, seen: 'x' }] })
  engine.answers.restore = () => { throw refusal('refused', 'Operation not permitted') }
  const { failed } = await value('restore', { ids: done.map(({ id }) => id) })
  assert.deepEqual([failed.map(({ code }) => code), squeakyTest.revealed], [['refused'], [at('work', 'a'), at('trash', 'a')]])
  renameSync(at('trash', 'a'), at('work', 'a'))
  await look()
  await until(() => { assert.deepEqual(dsh.titles, ['a', 'b']) })
  dsh.project('x', at('work', 'hidden'))
  dsh.emit('domain/changed', { domain: 'workspace' })
  await refused('internal', 'reveal', { id: (await project('x')).id })
})

test('what somebody removed comes back, and is looked at again', async () => {
  const { dsh, engine, value, project, checked } = start({ settings: { scrubMode: true } })
  const { id } = await project('a')
  const { done } = await value('remove', { items: [{ id, seen: 'x' }] })
  renameSync(at('work', 'a'), at('trash'))
  assert.deepEqual([dsh.titles, done.length], [['b'], 1])
  engine.answers.restore = () => { renameSync(at('trash'), at('work', 'a')); return null }
  const back = await value('restore', { ids: done.map(({ id }) => id) })
  assert.deepEqual([back.failed, back.done.map(({ title }) => title), dsh.titles], [[], ['a'], ['a', 'b']])
  await until(() => { assert.ok(checked().some(([name]) => name === 'a')) })
})

test('a project on a disk that is not connected says which one', async () => {
  const path = '/Volumes/Squeaky nowhere/shop'
  const { engine, look, project } = start({ settings: { scrubMode: true }, before: (dsh) => { dsh.project('shop', path) } })
  engine.answers.check = params => report(params.path, params.path === path ? { state: 'missing' } : {})
  await look()
  await until(async () => { assert.equal((await project('shop')).disk, 'Squeaky nowhere') })
  assert.equal((await project('a')).disk, null)
})

test('caches of all projects are measured on request, and the chosen ones are cleared', async () => {
  const { dsh, engine, value, project } = start()
  dsh.project('c', at('work', 'c'))
  const caches = { a: [1000, 24], b: [5000], c: [] }
  engine.answers.check = ({ path }) => report(path, { caches: caches[path.split('/').at(-1)].map(bytes => ({ path: 'node_modules', folder: true, bytes, ignored: true })) })
  assert.deepEqual((await value('caches')).map(({ title, bytes }) => [title, bytes]), [['b', 5000], ['a', 1024]])
  assert.ok(engine.asked('check').every(({ local }) => local === true))
  engine.answers.clear = ({ path }) => { if (path === at('work', 'b')) throw refusal('busy', 'Xcode'); return { bytes: 1024, gone: ['node_modules'], kept: ['Xcode'] } }
  const [a, b] = [(await project('a')).id, (await project('b')).id]
  const { done, failed, freed, kept } = await value('caches.clear', { ids: [a, b, 'unknown'] })
  assert.deepEqual([done, failed.map(({ title, code }) => [title, code]), freed, kept], [[{ id: a, title: 'a' }], [['b', 'busy'], ['', 'missing']], 1024, ['Xcode']])
})

test('throwaway scripts go with their thread, if somebody wants that', async (t) => {
  const { dsh, engine, value, set } = start({ services: TOOLS })
  const wrote = async (id, name) => {
    const path = write(at('work', name), '')
    dsh.emit('tools/result', { agent: { session: { header: { id, cwd: join(path, '..') } } }, name: 'write' }, { value: { operation: 'create', path } })
    await until(() => { assert.ok(read(at('data', 'squeaky', 'files.json'))[id]) })
  }
  await wrote('a1', 'a/tmp_a.py')
  await wrote('b1', 'b/sub/tmp_b.py')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gone = async (id) => { await until(() => { assert.equal(read(at('data', 'squeaky', 'files.json'))[id], undefined) }) }
  const { workspaceRegistry: registry } = dsh
  await registry.archiveSession('a1')
  t.mock.timers.tick(599_999)
  await registry.unarchiveSession('a1')
  t.mock.timers.tick(600_000)
  await settle()
  assert.deepEqual(engine.asked('scratch.close'), [], 'somebody brought it back in time')
  await registry.archiveSession('a1')
  t.mock.timers.tick(600_000)
  await gone('a1')
  assert.deepEqual(engine.asked('discard'), [])
  set({ scripts: true })
  // One that is deleted has no time to come back.
  await registry.deleteSession('b1')
  t.mock.timers.tick(0)
  await gone('b1')
  assert.deepEqual(engine.asked('discard').map(({ path, names }) => [path, names]), [[at('work', 'b'), ['sub/tmp_b.py']]])
  const { temporary: { moved } } = await value('view')
  assert.deepEqual([moved.names, Math.abs(Date.now() - moved.at) < 5000], [['tmp_x.py'], true])
})

test('a project that cannot be looked at does not keep the others from losing throwaway files', async () => {
  const { dsh, engine } = start({ services: TOOLS, settings: { scripts: true } })
  write(at('data', 'squeaky', 'files.json'), { a1: { at: 1, strays: [], made: [at('work', 'a', 'tmp_a.py'), at('work', 'b', 'tmp_b.py')] } })
  engine.answers.discard = ({ path, names }) => { if (path === at('work', 'a')) throw refusal('unreadable', 'denied'); return { bytes: 1, gone: names, kept: [] } }
  await dsh.workspaceRegistry.deleteSession('a1')
  await until(() => { assert.deepEqual(read(at('data', 'squeaky', 'moved.json')).map(({ name }) => name), ['tmp_b.py']) })
  dsh.expected = ['cannot clear what a thread left in a project: denied']
})

test('throwaway files are not forgotten while the engine does not run', async () => {
  const { dsh, engine } = start({ services: TOOLS, settings: { scripts: true } })
  const notes = { b1: { at: 1, strays: [], made: [at('work', 'b', 'tmp_b.py')] } }
  write(at('data', 'squeaky', 'files.json'), notes)
  engine.answers.discard = () => { throw refusal('core_unavailable', 'it has ended') }
  await dsh.workspaceRegistry.deleteSession('b1')
  await until(() => { assert.deepEqual(dsh.warnings, dsh.expected = ['cannot delete the temporary files of a thread: it has ended']) })
  assert.deepEqual(read(at('data', 'squeaky', 'files.json')), notes)
})

test('folders of threads that rest can be emptied at once', async () => {
  const { dsh, engine, value } = start({ services: TOOLS })
  dsh.open.set('a1', { header: { id: 'a1' } })
  dsh.open.set('b1', { header: { id: 'b1' } })
  dsh.active.add('b1')
  engine.answers['scratch.list'] = ['a1', 'b1'].map(id => ({ name: hash(id, 12), changedAt: 0, bytes: 5, files: 1 }))
  assert.deepEqual(await value('temporary.clear'), { count: 1, bytes: 10 })
  assert.deepEqual(engine.asked('scratch.close'), [{ names: [hash('a1', 12)] }])
})

test('it begins when DSH is ready, has its first look when DSH has time, and ends with it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let ready
  const { dsh, engine, checked } = start({ settings: { scrubMode: true }, services: { ...TOOLS, appReady: { onReady: (begin) => { ready = begin; return () => {} } } } })
  t.mock.timers.tick(60_000)
  await settle()
  assert.deepEqual([squeakyTest.core.started, engine.calls], [true, []])
  ready()
  t.mock.timers.tick(9999)
  await settle()
  assert.deepEqual(engine.calls, [])
  t.mock.timers.tick(1)
  await until(() => { assert.deepEqual([checked().length, engine.asked('scratch.list').length], [2, 1]) })
  engine.calls = []
  // It ended by itself, and what somebody did meanwhile was not looked at.
  engine.answers.check = () => { throw refusal('core_unavailable') }
  dsh.project('new', at('work', 'new'))
  dsh.emit('domain/changed', { domain: 'workspace' })
  const { core } = squeakyTest
  core.options.back()
  await until(() => { assert.deepEqual(checked(), [['new', false, 'known']], 'the others were looked at a moment ago') })
  const { stop } = core
  core.stop = async () => { await settle(); await stop.call(core) }
  await running.dispose()
  assert.equal(core.stopped, true, 'DSH waits for it')
  assert.deepEqual(running.configured, { auto: false }, 'the page is Squeaky\'s own')
})

test('what the last DSH could not finish is finished at the start, and the regular cleanup goes on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const path = at('work', 'gone')
  const { dsh, engine } = start({
    settings: { cleanup: 'daily', projectsAfter: 0 },
    before: (dsh) => {
      dsh.project('gone', path)
      dsh.thread('gone1', path, { archived: true })
      dsh.thread('old', at('work', 'a'), { archived: true })
      write(at('data', 'squeaky', 'archived.json'), { threads: { old: 1000 } })
      write(at('data', 'squeaky', 'cleanup.json'), { often: 'daily', next: 1, seen: Date.now() })
      write(at('data', 'squeaky', 'removed.json'), [{ id: 'x', done: false, by: 2 ** 22 + 1, title: 'gone', path, at: Date.now(), uses: [{ id: 'p-gone', title: 'gone', folders: [path], threads: ['gone1'], archived: ['gone1'] }] }])
    },
  })
  engine.answers.outcome = { trash: at('trash', 'gone'), inode: '1', trashed: 5, at: 9, report: report(path) }
  await until(() => { assert.deepEqual([dsh.titles, read(at('data', 'squeaky', 'removed.json'))[0].trash], [['a', 'b'], at('trash', 'gone')]) })
  assert.deepEqual(dsh.archived, ['gone1', 'old'])
  t.mock.timers.tick(60_000)
  await until(() => { assert.deepEqual(dsh.archived, ['gone1']) })
  assert.ok(existsSync(at('data', 'squeaky', 'cleanup.json')))
})

test('what was found last is there at the next start, without the projects that are gone', async () => {
  const { dsh, value, look, project } = start({ settings: { scrubMode: true } })
  await look()
  await until(async () => { assert.ok((await project('b')).report && (await project('a')).report) })
  await dsh.workspaceRegistry.delete('p-b')
  await value('view')
  await dsh.dispose()
  assert.deepEqual(read(at('data', 'squeaky', 'reports.json')).reports.map(({ path }) => path), [at('work', 'a')])
})

test('once somebody turned it off or updated it, nothing of it goes on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { dsh, engine } = start({
    settings: { scrubMode: true, cleanup: 'daily' }, services: TOOLS,
    before: () => { write(at('data', 'squeaky', 'cleanup.json'), { often: 'daily', next: 1, seen: Date.now() }) },
  })
  await dsh.workspaceRegistry.archiveSession('b1')
  // Its date is written down half a second later.
  t.mock.timers.tick(500)
  dsh.emit('api-session/status', 'a1', false)
  await settle()
  await dsh.dispose()
  let asked = 0
  const { list } = dsh.workspaceRegistry
  dsh.workspaceRegistry.list = () => { asked++; return list() }
  dsh.emit('domain/changed', { domain: 'workspace' })
  engine.calls = []
  t.mock.timers.tick(24 * 3_600_000)
  await settle()
  assert.deepEqual([asked, engine.calls], [0, []])
})

test('DSH waits for a cleanup that has to stop halfway', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { promise: gate, resolve: open } = Promise.withResolvers()
  const { dsh } = start({
    settings: { cleanup: 'daily', projectsAfter: 0 },
    before: (dsh) => {
      for (const id of ['a2', 'a3']) dsh.thread(id, at('work', 'a'), { archived: true })
      write(at('data', 'squeaky', 'archived.json'), { threads: { a2: 1000, a3: 2000 } })
      write(at('data', 'squeaky', 'cleanup.json'), { often: 'daily', next: 1, seen: Date.now() })
      const { deleteSession } = dsh.workspaceRegistry
      dsh.workspaceRegistry.deleteSession = async (id) => { dsh.asked = id; await gate; return deleteSession(id) }
    },
  })
  t.mock.timers.tick(60_000)
  await until(() => { assert.equal(dsh.asked, 'a2') })
  const closed = dsh.dispose()
  open()
  await closed
  const { last, held, next } = read(at('data', 'squeaky', 'cleanup.json'))
  assert.deepEqual([dsh.archived, last.threads.map(({ title }) => title), held, next], [['a3'], ['a2'], ['a3'], 1])
})

test('whatever is in the files of Squeaky, the page opens and everything can be used', async () => {
  const contents = ['', '{', 'null', '5', '"text"', '[]', '{}', '[null]', '[5]', '[[]]', '[{}]', '{"a1":null}', '{"a1":{}}', '{"threads":[null],"folders":5}', '{"version":1,"reports":[null,{}]}', '{"last":{},"held":[null],"next":"soon","often":5,"seen":"x"}']
  const wrong = []
  for (const name of ['removed', 'reports', 'archived', 'cleanup', 'files', 'moved']) {
    for (const content of contents) {
      write(at('data', 'squeaky', `${name}.json`), content)
      const { dsh, call } = start({ settings: { scrubMode: true, cleanup: 'daily' }, services: TOOLS, before: (dsh) => { dsh.thread('a2', at('work', 'a'), { archived: true }) } })
      for (const method of ['view', 'temporary.clear', 'cleanup.preview', 'view']) {
        const { ok, error } = await call(method, { looking: true, open: true })
        if (!ok) wrong.push(`${name}.json with ${content}: ${method} says ${error.message}`)
      }
      const { value: { ticket } = {} } = await call('cleanup.preview')
      const { ok, error } = await call('cleanup.use', { ticket })
      if (!ok) wrong.push(`${name}.json with ${content}: cleanup.use says ${error.message}`)
      wrong.push(...dsh.warnings.map(text => `${name}.json with ${content}: ${text}`))
      await dsh.dispose()
      squeakyTest.home += '+'
    }
  }
  assert.deepEqual(wrong, [])
})

test('a DSH without projects has no Squeaky, and no trouble with it', () => {
  const { channels } = start({ services: { workspaceRegistry: undefined }, before: (dsh) => { dsh.services.workspaceRegistry = undefined } })
  assert.deepEqual([channels, squeakyTest.core], [{}, undefined])
})
