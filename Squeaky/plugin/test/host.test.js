import assert from 'node:assert/strict'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { at, read, settle, until, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { apply, Config } = await import('../lib/index.js')

let running
/** Squeaky in a DSH with the projects `a` and `b`, which have one thread each. */
function start({ settings = {}, services = {}, before = () => {} } = {}) {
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
  apply(dsh.ctx, Object.fromEntries(Object.keys(chosen).map(key => [key, { get: () => chosen[key] }])))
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
    project: async title => (await value('view')).projects.find(project => project.title === title),
    checked: () => dsh.engine.asked('check').map(({ path, quick, answers }) => [path.split('/').at(-1), quick, answers === undefined ? 'ask' : 'known']),
  }
}
afterEach(() => running?.dispose())

test('nothing is removed until somebody turns it on', () => {
  const { scrubMode, scripts, cleanup, scratch } = Object.fromEntries(Object.entries(Config).map(([key, { value }]) => [key, value]))
  assert.deepEqual([scrubMode, scripts, cleanup, scratch], [false, false, 'off', true])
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
    ['remove', {}], ['remove', { items: 'a' }], ['remove', { items: [null] }], ['remove', { items: [{ id: 'x' }] }],
    ['restore', {}], ['restore', { ids: [1] }], ['dismiss', {}], ['clear', {}], ['clear', { id: 'x', names: 'y' }], ['discard', { id: 'x' }], ['reveal', {}], ['cleanup.use', {}],
  ]) await refused('invalid', method, params)
  for (const [method, params] of [['clear', { id: 'x' }], ['discard', { id: 'x', names: [] }], ['reveal', { id: 'x' }], ['reveal.removed', { id: 'x' }]]) await refused('missing', method, params)
  await refused('expired', 'cleanup.use', { ticket: 'x' })
  assert.deepEqual(engine.calls.filter(([method]) => ['remove', 'clear', 'discard', 'restore'].includes(method)), [])
})

test('the page gets what it shows, and only the revision when nothing is new', async () => {
  const { value, dsh, engine, project } = start({ settings: { scrubMode: true } })
  await until(async () => { assert.equal((await project('a')).report?.state, 'backedUp') })
  const view = await until(async () => { const view = await value('view'); assert.equal(view.checking, null); return view })
  const { report: found, ...rest } = view.projects[0]
  assert.deepEqual(rest, { id: rest.id, title: 'a', path: at('work', 'a'), usedAt: 1000, archivedAt: null, uses: [{ id: 'p-a', title: 'a' }], threads: ['a1'], doing: null, problem: null })
  assert.ok(!('answers' in found) && !('measuredAt' in found), 'what only the Host needs stays there')
  assert.deepEqual([view.git, view.stopped, view.elsewhere, view.temporary, view.removed, view.cleanup], [true, null, 0, { threads: 0, bytes: 0 }, [], { running: false, next: null, last: null }])
  assert.deepEqual(await value('view', { seen: view.revision }), { revision: view.revision })
  engine.answers.about = { version: '0.1.0', git: false }
  await dsh.workspaceRegistry.archiveSession('a1')
  const next = await value('view', { seen: view.revision })
  assert.deepEqual([next.git, next.projects[0].threads, typeof next.projects[0].archivedAt], [false, [], 'number'])
})

test('projects are only looked at in Scrub mode', async () => {
  const { value, set, checked } = start()
  await value('view', { looking: true })
  await settle()
  assert.deepEqual(checked(), [])
  set({ scrubMode: true })
  await until(() => { assert.deepEqual(checked(), [['a', false, 'known'], ['b', false, 'known']]) })
})

test('a project is looked at again a moment after a thread did something in it', async (t) => {
  const { dsh, engine, project, checked } = start({ settings: { scrubMode: true } })
  await until(async () => { assert.ok((await project('b')).report && (await project('a')).report) })
  engine.calls = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  dsh.emit('api-session/status', 'b1', true)
  dsh.emit('api-session/status', 'b1', false)
  t.mock.timers.tick(1000)
  dsh.emit('api-session/status', 'b1', true)
  t.mock.timers.tick(5000)
  await settle()
  assert.deepEqual(checked(), [], 'it works again')
  dsh.emit('api-session/status', 'b1', false)
  dsh.emit('api-session/status', 'unknown', false)
  t.mock.timers.tick(1500)
  await until(() => { assert.deepEqual(checked(), [['b', true, 'known']]) })
})

test('a new private name changes what counts, in every project', async () => {
  const { engine, set, project, checked } = start({ settings: { scrubMode: true } })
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

test('Finder opens on a project, and on one in the Trash that only the person may take out', async () => {
  const { dsh, engine, value, project } = start()
  mkdirSync(at('trash'))
  engine.answers.remove = ({ path }) => { renameSync(path, at('trash', 'a')); return { trash: at('trash', 'a'), freed: 0, trashed: 1, at: 1, report: report(path) } }
  const { id } = await project('a')
  await value('reveal', { id })
  const { done } = await value('remove', { items: [{ id, seen: 'x' }] })
  engine.answers.restore = () => { throw refusal('refused', 'Operation not permitted') }
  const { failed } = await value('restore', { ids: done })
  assert.deepEqual([failed.map(({ code }) => code), squeakyTest.revealed], [['refused'], [at('work', 'a'), at('trash', 'a')]])
  renameSync(at('trash', 'a'), at('work', 'a'))
  await value('view', { looking: true })
  await until(() => { assert.deepEqual(dsh.titles, ['a', 'b']) })
})

test('throwaway scripts go with their thread, if somebody wants that', async (t) => {
  const services = { shellEnv: { register() {} }, systemPrompt: { getContextOrder: () => 1, context() {} }, sandboxPolicy: { resolve: () => ({}), registerWritableRoot: () => () => {} } }
  const { dsh, engine, set } = start({ services })
  const wrote = async (id, name) => {
    const path = write(at('work', name), '')
    dsh.emit('tools/result', { agent: { session: { header: { id, cwd: join(path, '..') } } }, name: 'write' }, { value: { operation: 'create', path } })
    await until(() => { assert.ok(read(at('data', 'squeaky', 'files.json'))[id]) })
  }
  await wrote('a1', 'a/tmp_a.py')
  await wrote('b1', 'b/sub/tmp_b.py')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const leave = async (id) => {
    dsh.emit('workspace/session-archived', { sessionId: id })
    t.mock.timers.tick(600_000)
    await until(() => { assert.equal(read(at('data', 'squeaky', 'files.json'))[id], undefined) })
  }
  await leave('a1')
  assert.deepEqual(engine.asked('discard'), [])
  set({ scripts: true })
  await leave('b1')
  assert.deepEqual(engine.asked('discard').map(({ path, names }) => [path, names]), [[at('work', 'b'), ['sub/tmp_b.py']]])
})

test('it starts when DSH is ready, and ends with it', async () => {
  let ready
  const { engine } = start({ settings: { scrubMode: true }, services: { appReady: { onReady: (begin) => { ready = begin; return () => {} } } } })
  await settle()
  assert.deepEqual([squeakyTest.core.started, engine.asked('check')], [true, []])
  ready()
  await until(() => { assert.equal(engine.asked('check').length, 2) })
  await running.dispose()
  assert.equal(squeakyTest.core.stopped, true)
  assert.deepEqual(running.configured, { auto: false }, 'the page is Squeaky\'s own')
})

test('a DSH without projects has no Squeaky, and no trouble with it', () => {
  const { channels } = start({ services: { workspaceRegistry: undefined }, before: (dsh) => { dsh.services.workspaceRegistry = undefined } })
  assert.deepEqual([channels, squeakyTest.core], [{}, undefined])
})
