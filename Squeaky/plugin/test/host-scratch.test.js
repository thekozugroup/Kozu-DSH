import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { at, read, settle, until, write } from './setup.js'
import { Dsh, refusal } from './fakes.js'
const { hash } = await import('../lib/projects.js')
const { created, scratchFolder, ThreadFolders } = await import('../lib/scratch.js')

const MINUTE = 60_000
const linux = process.platform === 'linux'
/** A DSH that runs threads. `on` and `mode` can be changed. */
function setup() {
  const base = at('scratch')
  const state = { on: true, mode: 'workspace-write', granted: [], left: [] }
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
  const make = () => new ThreadFolders(dsh.ctx, { core: engine, base, folder: at('data', 'squeaky'), on: () => state.on, leaving: async (id, made) => { state.left.push([id, made]) }, log: (text) => { dsh.warnings.push(text) } })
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
    wrote: (thread, path) => { dsh.emit('tools/result', { agent: { session: thread }, name: 'write' }, { value: { operation: 'create', path } }) },
    notes: () => read(at('data', 'squeaky', 'files.json')),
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
  const { dsh, state, session, start, told } = setup()
  const thread = session('t1')
  await start(thread)
  state.mode = 'read-only'
  assert.equal(told(thread), '')
  state.mode = 'workspace-write'
  dsh.services.workingDirectory = { host: () => 'server', get: () => undefined }
  assert.equal(told(thread), '')
})

test('switched off, no thread gets a folder', async () => {
  const { engine, state, session, start, call, variables, told, wrote, notes } = setup()
  state.on = false
  const thread = session('t1')
  await start(thread)
  await call(thread)
  wrote(thread, write(at('work', 'a.py'), ''))
  await settle()
  assert.deepEqual([engine.calls, variables(thread), told(thread)], [[], {}, ''])
  assert.throws(notes, { code: 'ENOENT' })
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

test('ten minutes after a thread is archived, its files go', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine, folders, state, session, folder, start, variables, wrote, notes } = setup()
  const thread = session('t1')
  await start(thread)
  const temporary = realpathSync(tmpdir())
  const stray = write(join(temporary, `squeaky-test-${process.pid}.txt`), 'abc')
  const script = write(at('work', 'try_it.py'), '')
  try {
    // The one in its folder comes first, so once the others are noted it would be too.
    for (const path of [write(join(folder('t1'), 'inside.txt'), ''), stray, script]) wrote(thread, path)
    // Everything of this test is in the system's folder for temporary files, but a project there is a project.
    await until(() => { assert.deepEqual([notes().t1.strays.map(({ path, bytes }) => [path, bytes]), notes().t1.made], [[[stray, 3]], [script]]) })
  } finally {
    rmSync(stray)
  }
  const { strays } = notes().t1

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
  assert.deepEqual([state.left, state.granted, variables(thread)], [[['t1', [script]]], [], {}])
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

test('a file reached through a link is noted where it is', async () => {
  const { session, start, wrote, notes } = setup()
  const thread = session('t1')
  await start(thread)
  write(at('work', 'real', 'a.py'), '')
  symlinkSync(at('work', 'real'), at('work', 'link'))
  wrote(thread, at('work', 'link', 'a.py'))
  await until(() => { assert.deepEqual(notes().t1.made, [at('work', 'real', 'a.py')]) })
})

test('at the start, folders of threads that are gone are removed, and others wait', async () => {
  const { dsh, engine, folders, base } = setup()
  const now = Date.now()
  const held = (id, changedAt) => ({ name: hash(id, 12), changedAt, bytes: 5, files: 1 })
  engine.answers['scratch.list'] = [held('used', 0), held('archived', 0), held('just archived', 0), held('unknown', now - 25 * 60 * MINUTE), held('new', now)]
  const threads = [{ id: 'used', archivedAt: null }, { id: 'archived', archivedAt: now - 11 * MINUTE }, { id: 'just archived', archivedAt: now - MINUTE }]
  assert.deepEqual(await folders.sweep(threads), { count: 2, bytes: 20 })
  assert.deepEqual(engine.asked('scratch.close'), [{ names: ['archived', 'unknown'].map(id => hash(id, 12)) }])
  assert.deepEqual(await folders.usage(), { threads: 5, bytes: 25 })
  assert.ok(base.startsWith(realpathSync(tmpdir())))

  dsh.agents.set('used', { status: 'running' })
  await folders.sweep(threads, true)
  assert.deepEqual(engine.asked('scratch.close')[1].names, ['archived', 'just archived', 'unknown'].map(id => hash(id, 12)), 'on request also of threads that rest')
})

test('the place for the folders is short, and another one for each DSH', () => {
  const folder = scratchFolder()
  assert.match(folder, /\/squeaky-[0-9a-f]{6}$/)
  assert.equal(scratchFolder(), folder)
  squeakyTest.home += '-other'
  assert.notEqual(scratchFolder(), folder)
})
