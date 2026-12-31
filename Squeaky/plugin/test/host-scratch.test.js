import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { at, pause, read, settle, until, write } from './setup.js'
import { Dsh, refusal } from './fakes.js'
const { hash } = await import('../lib/projects.js')
const { created, scratchFolder, ThreadFolders } = await import('../lib/scratch.js')

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const linux = process.platform === 'linux'
/** A DSH that runs threads. `on`, `clears` and `mode` can be changed. */
function setup() {
  const base = at('scratch')
  const state = { on: true, clears: true, mode: 'workspace-write', granted: [], made: [] }
  const services = {
    base,
    shellEnv: { register: (entry) => { state.variables = entry } },
    systemPrompt: { getContextOrder: () => 10, context: (entry) => { state.prompt = entry } },
    sandboxPolicy: {
      resolve: () => ({ mode: state.mode }),
      registerWritableRoot: (session, folder) => {
        const grant = [session.header.id, folder]
        state.granted.push(grant)
        return () => { state.granted = state.granted.filter(other => other !== grant) }
      },
    },
  }
  const dsh = new Dsh(services)
  const { engine } = dsh
  engine.answers['scratch.open'] = ({ names }) => names.map((name) => { mkdirSync(join(base, name), { recursive: true }); return join(base, name) })
  engine.answers.strays = ({ files }) => ({ paths: files.map(({ path }) => path), bytes: 3 })
  const make = () => new ThreadFolders(dsh.ctx, {
    core: engine, base, folder: at('data', 'squeaky'), on: () => state.on, clears: () => state.clears, archived: async () => new Set(dsh.archived),
    // As the engine does: not everything looks like a throwaway file.
    discard: async (made) => { state.made.push(made); return made.map(path => basename(path)).filter(name => name.startsWith('try_')) },
    log: (text) => { dsh.warnings.push(text) },
  })
  const folders = make()
  const session = (id, more) => {
    const session = { header: { id, cwd: at('work'), ...more } }
    dsh.open.set(id, session)
    return session
  }
  return {
    dsh, engine, folders, state, base, make, session,
    folder: id => join(base, hash(id, 12)),
    start: async (thread) => { await Promise.all(dsh.emit('agent/created', { agent: { session: thread } })) },
    call: (thread, more) => Promise.all(dsh.emit('tools/pre-execute', { agent: { session: thread }, ...more }, async () => 'ran')),
    variables: thread => state.variables.resolve({ agent: { session: thread } }),
    told: thread => state.prompt.text({ agent: { session: thread } }),
    wrote: (thread, path, more) => { dsh.emit('tools/result', { agent: { session: thread }, name: 'write', ...more }, { value: { operation: 'create', path } }) },
    notes: () => read(at('data', 'squeaky', 'files.json')),
    archive: id => dsh.workspaceRegistry.archiveSession(id),
  }
}

test('each thread has a folder, and is told where it is', async () => {
  const { engine, state, session, folder, start, variables, told } = setup()
  const thread = session('t1')
  assert.deepEqual([variables(thread), told(thread)], [{}, ''], 'nothing is said about a folder that is not there')
  await start(thread)
  assert.deepEqual(variables(thread), { DSH_SQUEAKY_SCRATCH: folder('t1') })
  assert.ok(told(thread).includes(JSON.stringify(folder('t1'))))
  assert.deepEqual(engine.asked('scratch.open'), [{ names: [hash('t1', 12)] }])
  assert.deepEqual(state.granted, linux ? [['t1', folder('t1')]] : [])
})

test('helpers of a thread share its folder, and so does a side conversation', async () => {
  const { folders, session, folder, start, variables } = setup()
  session('t1')
  const helper = session('t2', { origin: 'subagent', parentSession: 't1' })
  const deeper = session('t3', { origin: 'subagent', parentSession: 't2' })
  const copy = session('t4', { origin: 'fork', parentSession: 't1' })
  assert.deepEqual([helper, deeper, copy].map(thread => folders.rootOf(thread)), ['t1', 't1', 't4'])
  assert.equal(folders.rootOf(session('t5', { origin: 'side', parentSession: 'closed' })), 'closed')
  await start(deeper)
  assert.deepEqual(variables(deeper), { DSH_SQUEAKY_SCRATCH: folder('t1') })
})

test('a thread that may not write, or works elsewhere, is told nothing', async () => {
  const { dsh, engine, state, session, start, call, told, wrote, notes } = setup()
  const thread = session('t1')
  // A single command can run on another computer, too.
  await call(thread, { host: 'server' })
  wrote(thread, write(at('work', 'a.py'), ''), { host: 'server' })
  await settle()
  assert.deepEqual(engine.calls, [])
  assert.throws(notes, { code: 'ENOENT' })
  assert.deepEqual(state.variables.resolve({ agent: { session: thread }, host: 'server' }), {})
  await start(thread)
  state.mode = 'read-only'
  assert.equal(told(thread), '')
  state.mode = 'workspace-write'
  dsh.services.workingDirectory = { host: () => 'server', get: () => undefined }
  assert.equal(told(thread), '')
})

test('switched off, no thread gets a folder, and what it makes is still noted', async () => {
  const { engine, state, session, start, call, variables, told, wrote, notes } = setup()
  state.on = false
  const thread = session('t1')
  await start(thread)
  await call(thread)
  wrote(thread, write(at('work', 'a.py'), ''))
  await until(() => { assert.deepEqual(notes().t1.made, [at('work', 'a.py')]) })
  assert.deepEqual([engine.calls, variables(thread), told(thread)], [[], {}, ''])
})

test('a folder that somebody emptied is there again before the next command', async () => {
  const { engine, session, folder, start, call } = setup()
  const thread = session('t1')
  await start(thread)
  assert.deepEqual(await call(thread), ['ran'])
  assert.equal(engine.asked('scratch.open').length, 1)
  rmSync(folder('t1'), { recursive: true })
  await call(thread)
  assert.equal(engine.asked('scratch.open').length, 2)
})

test('an engine that does not run keeps no thread from its work', async () => {
  const { dsh, engine, session, start, call, variables } = setup()
  engine.answers['scratch.open'] = () => { throw refusal('core_unavailable', 'it is not running') }
  const thread = session('t1')
  await start(thread)
  assert.deepEqual([await call(thread), variables(thread), dsh.warnings.length], [['ran'], {}, 1])
})

test('an engine that does not answer holds up a thread for a second, and only once', async () => {
  const { engine, session, folder, start, call, variables } = setup()
  const { promise, resolve } = Promise.withResolvers()
  const { 'scratch.open': open } = engine.answers
  engine.answers['scratch.open'] = async (params) => { await promise; return open(params) }
  const thread = session('t1')
  const took = async (work) => { const start = performance.now(); await work(); return performance.now() - start }
  assert.ok(Math.abs(await took(() => start(thread)) - 1000) < 200)
  assert.ok(await took(() => call(thread)) < 200, 'nobody waits for the same again')
  assert.deepEqual([engine.asked('scratch.open').length, variables(thread)], [1, {}])
  resolve()
  await settle()
  await call(thread)
  assert.deepEqual([engine.asked('scratch.open').length, variables(thread)], [1, { DSH_SQUEAKY_SCRATCH: folder('t1') }])
})

test('ten minutes after a thread is archived, its files go', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine, folders, state, session, folder, start, variables, wrote, notes, archive } = setup()
  const thread = session('t1')
  await start(thread)
  const temporary = realpathSync(tmpdir())
  const stray = write(join(temporary, `squeaky-test-${process.pid}.txt`), 'abc')
  const script = write(at('work', 'try_it.py'), ''), work = write(at('work', 'main.py'), '')
  try {
    // The one in its folder comes first, so once the others are noted it would be too. The last one is neither in a project nor temporary.
    for (const path of [write(join(folder('t1'), 'inside.txt'), ''), fileURLToPath(new URL('fakes.js', import.meta.url)), stray, script, work]) wrote(thread, path)
    // Everything of this test is in the system's folder for temporary files, but a project there is a project.
    await until(() => { assert.deepEqual([notes().t1.strays.map(({ path, bytes }) => [path, bytes]), notes().t1.made.toSorted()], [[[stray, 3]], [work, script]]) })
  } finally {
    rmSync(stray)
  }
  const { strays } = notes().t1

  await archive('t1')
  folders.leave('t1')
  t.mock.timers.tick(9 * MINUTE)
  folders.stay('t1')
  t.mock.timers.tick(9 * MINUTE)
  assert.deepEqual(engine.asked('scratch.close'), [], 'somebody brought it back in time')
  folders.leave('t1')
  t.mock.timers.tick(10 * MINUTE)
  await until(() => { assert.deepEqual(notes(), {}) })
  assert.deepEqual(engine.asked('scratch.close'), [{ names: [hash('t1', 12)] }])
  assert.deepEqual(engine.asked('strays').map(({ files }) => files), [strays])
  assert.deepEqual([state.made.map(made => made.toSorted()), state.granted, variables(thread)], [[[work, script]], [], {}])
  assert.deepEqual((await folders.lately()).names, [basename(stray), 'try_it.py'], 'and somebody can see what went to the Trash')
})

test('a thread that is back in another DSH keeps its files, and one that is gone loses them', async () => {
  const { dsh, engine, folders, session, folder, start, wrote, notes, archive } = setup()
  for (const id of ['back', 'gone']) {
    await start(session(id))
    wrote(session(id), write(at('work', `${id}.py`), ''))
    await until(() => { assert.ok(notes()[id]) })
  }
  await archive('back')
  await dsh.workspaceRegistry.unarchiveSession('back')
  folders.leave('back', { wait: 0 })
  folders.leave('gone', { wait: 0, deleted: true })
  await until(() => { assert.deepEqual(Object.keys(notes()), ['back']) })
  assert.deepEqual(engine.asked('scratch.close'), [{ names: [basename(folder('gone'))] }])
})

test('files that a thread made elsewhere stay, unless somebody wants them to go', async () => {
  const { engine, folders, state, session, wrote, notes } = setup()
  state.clears = false
  wrote(session('t1'), write(at('work', 'try_it.py'), ''))
  await until(() => { assert.ok(notes().t1) })
  folders.leave('t1', { wait: 0, deleted: true })
  await until(() => { assert.deepEqual(notes(), {}) })
  assert.deepEqual([state.made, engine.asked('strays'), await folders.lately()], [[], [], null])
})

test('what went to the Trash is told for a month', async () => {
  const { folders } = setup()
  const now = Date.now()
  write(at('data', 'squeaky', 'moved.json'), [{ at: now - DAY, name: 'try_1.py' }, { at: now - 2 * DAY, name: 'try_2.py' }, { at: now - 31 * DAY, name: 'try_3.py' }])
  assert.deepEqual(await folders.lately(), { at: now - DAY, names: ['try_1.py', 'try_2.py'] })
})

test('only new files of the file tools are noted', () => {
  const value = value => ({ value })
  assert.deepEqual(created('write', value({ operation: 'create', path: '/a' })), ['/a'])
  assert.deepEqual(created('write', value({ operation: 'update', path: '/a' })), [])
  assert.deepEqual(created('write', { isError: true, ...value({ operation: 'create', path: '/a' }) }), [])
  assert.deepEqual(created('bash', value({ operation: 'create', path: '/a' })), [])
  assert.deepEqual(created('apply_patch', value({ operations: [
    { kind: 'add', status: 'completed', changes: [{ path: '/new', before: null }, { path: '/replaced', before: 'x' }] },
    { kind: 'add', status: 'failed', changes: [{ path: '/failed', before: null }] },
    { kind: 'update', status: 'completed', changes: [{ path: '/old', before: 'x' }] },
  ] })), ['/new'])
  assert.deepEqual([created('write', undefined), created('apply_patch', value({}))], [[], []])
})

test('every file is noted once, as it was in the end', async () => {
  const { session, wrote, notes } = setup()
  const thread = session('t1', { cwd: at('project') })
  const noted = () => notes().t1.strays.map(({ path, bytes }) => [basename(path), bytes])
  const [a, b] = [at('a.txt'), at('b.txt')]
  for (const [path, text, all] of [[a, 'one', [['a.txt', 3]]], [b, 'two', [['a.txt', 3], ['b.txt', 3]]], [a, 'three', [['b.txt', 3], ['a.txt', 5]]]]) {
    wrote(thread, write(path, text))
    await until(() => { assert.deepEqual(noted(), all) })
  }
})

test('a file reached through a link is noted where it is', async () => {
  const { session, start, wrote, notes } = setup()
  const thread = session('t1')
  await start(thread)
  write(at('work', 'real', 'a.py'), '')
  symlinkSync(at('work', 'real'), at('work', 'link'))
  wrote(thread, at('work', 'link', 'a.py'))
  await until(() => { assert.deepEqual(notes().t1.made, [at('work', 'real', 'a.py')]) })
})

test('notes stay small, and a damaged file is no trouble', async () => {
  const { folders, session, wrote, notes } = setup()
  const FILE = at('data', 'squeaky', 'files.json')
  write(FILE, { odd: 5, other: { strays: 'x' } })
  assert.deepEqual(await folders.sweep([]), { count: 0, bytes: 0 })
  write(FILE, Object.fromEntries([...Array.from({ length: 200 }, (_, index) => [`t${index}`, { at: Date.now(), strays: [], made: ['/x'] }]), ['full', { at: 0, strays: [], made: Array.from({ length: 200 }, (_, index) => `/${index}`) }]]))
  wrote(session('full'), write(at('work', 'a.py'), ''))
  await until(() => { assert.equal(notes().full.made.at(-1), at('work', 'a.py')) })
  assert.deepEqual([notes().full.made.length, notes().full.made[0], Object.keys(notes()).length, notes().t0], [200, '/1', 200, undefined])
})

test('at the start, folders of threads that are gone are removed, and others wait', async () => {
  const { dsh, engine, folders, base, archive } = setup()
  const now = Date.now()
  const held = (id, changedAt, files = 1) => ({ name: hash(id, 12), changedAt, bytes: 5, files })
  engine.answers['scratch.list'] = [held('used', 0), held('archived', 0), held('just archived', 0), held('back', 0), held('unknown', now - 25 * 60 * MINUTE), held('new', now), held('empty', now, 0)]
  const threads = [{ id: 'used', archivedAt: null }, { id: 'archived', archivedAt: now - 11 * MINUTE }, { id: 'just archived', archivedAt: now - MINUTE }, { id: 'back', archivedAt: 0 }]
  await archive('archived')
  await archive('just archived')
  assert.deepEqual(await folders.sweep(threads), { count: 2, bytes: 20 }, 'another DSH may have brought one back')
  assert.deepEqual(engine.asked('scratch.close'), [{ names: ['archived', 'unknown'].map(id => hash(id, 12)) }])
  assert.deepEqual([folders.usage.last, await folders.usage.get()], [undefined, { threads: 6, bytes: 30 }])
  assert.ok(base.startsWith(realpathSync(tmpdir())))

  dsh.agents.set('used', { status: 'running', session: { header: { id: 'used' } } })
  await folders.sweep(threads, true)
  assert.deepEqual(engine.asked('scratch.close')[1].names, ['archived', 'just archived', 'back', 'unknown'].map(id => hash(id, 12)), 'on request also of threads that rest')
  folders.close()
})

test('on request, a thread that something still runs for keeps its files', async () => {
  const { dsh, engine, folders, session } = setup()
  const now = Date.now()
  const ids = ['rests', 'helped', 'background', 'elsewhere', 'open']
  for (const id of ['rests', 'helped', 'background', 'open']) session(id)
  dsh.agents.set('helper', { status: 'running', session: session('helper', { origin: 'subagent', parentSession: 'helped' }) })
  dsh.agents.set('rests', { status: 'idle', session: session('rests') })
  dsh.active.add('background')
  // One of them was at work a moment ago, and is not open here.
  const changed = { elsewhere: now, open: now }
  engine.answers['scratch.list'] = ids.map(id => ({ name: hash(id, 12), changedAt: changed[id] ?? 0, bytes: 5, files: 1 }))
  await folders.sweep(ids.map(id => ({ id, archivedAt: null })), true)
  assert.deepEqual(engine.asked('scratch.close'), [{ names: ['rests', 'open'].map(id => hash(id, 12)) }])
})

test('files of a thread that was archived just before DSH was closed go when their time has come', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  const { engine, folders, session, folder, start, archive, make } = setup()
  await start(session('t1'))
  await archive('t1')
  folders.leave('t1')
  folders.close()
  folders.leave('t1')
  t.mock.timers.tick(3 * MINUTE)
  const next = make()
  const threads = [{ id: 't1', archivedAt: 100 * DAY }]
  await next.sweep(threads)
  await next.sweep(threads)
  t.mock.timers.tick(7 * MINUTE - 1)
  await settle()
  assert.deepEqual(engine.asked('scratch.close'), [])
  t.mock.timers.tick(1)
  await until(() => { assert.deepEqual(engine.asked('scratch.close'), [{ names: [basename(folder('t1'))] }]) })
  // A clock that was wrong when it was archived.
  await next.sweep([{ id: 't1', archivedAt: 200 * DAY }])
  t.mock.timers.tick(10 * MINUTE)
  await until(() => { assert.equal(engine.asked('scratch.close').length, 2) })
  next.close()
})

test('after its end it does nothing any more', async () => {
  const { engine, folders, session, state, start, call, wrote, notes } = setup()
  await start(session('t1'))
  folders.close()
  assert.deepEqual(state.granted, [])
  await start(session('t2'))
  await call(session('t2'))
  wrote(session('t2'), write(at('work', 'a.py'), ''))
  folders.leave('t1', { wait: 0, deleted: true })
  await pause(100)
  assert.deepEqual(engine.calls.map(([method]) => method), ['scratch.open'])
  assert.throws(notes, { code: 'ENOENT' })
})

test('the place for the folders is short, and another one for each DSH', () => {
  const folder = scratchFolder()
  assert.match(folder, /\/squeaky-[0-9a-f]{6}$/)
  assert.equal(scratchFolder(), folder)
  squeakyTest.home += '-other'
  assert.notEqual(scratchFolder(), folder)
})
