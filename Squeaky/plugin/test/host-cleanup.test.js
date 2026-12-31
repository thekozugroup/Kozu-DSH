import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { test } from 'node:test'
import { at, read, settle, until, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { Checks } = await import('../lib/checks.js')
const { Cleanup } = await import('../lib/cleanup.js')
const { Projects } = await import('../lib/projects.js')
const { Removal } = await import('../lib/removal.js')
const { family } = await import('../lib/threads.js')

const MINUTE = 60_000
const DAY = 86_400_000
const NOW = 1000 * DAY
const FILE = () => at('data', 'squeaky', 'cleanup.json')

/**
 * A DSH where everything is long ago. `reports` says what the engine finds in each project.
 * @param {object} options - `ages`: when each archived thread was archived, in days.
 */
function setup(t, { settings = {}, ages = {}, reports = {}, used = {}, stored } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW })
  const dsh = new Dsh()
  const names = [...new Set([...Object.keys(ages), ...Object.keys(used)].map(id => id.split('-')[0]))]
  for (const name of names) dsh.project(name, `/work/${name}`)
  for (const [id, days] of Object.entries(ages)) dsh.thread(id, `/work/${id.split('-')[0]}`, { archived: days !== null })
  for (const [name, days] of Object.entries(used)) dsh.thread(`${name}-used`, `/work/${name}`, { usedAt: NOW - days * DAY })
  write(at('data', 'squeaky', 'archived.json'), Object.fromEntries(Object.entries(ages).filter(([, days]) => days !== null).map(([id, days]) => [id, NOW - days * DAY])))
  if (stored !== undefined) write(FILE(), stored)
  const { engine } = dsh
  engine.answers.check = ({ path }) => report(path, { changedAt: NOW - 100 * DAY, checkedAt: Date.now(), ...reports[path.split('/').at(-1)] })
  engine.answers.leftovers = { count: 2, bytes: 30 }
  dsh.settings = { cleanup: 'off', threadsAfter: 30, projectsAfter: 30, cachesAfter: 30, ...settings }
  const folder = at('data', 'squeaky')
  mkdirSync(folder, { recursive: true })
  const about = async path => ({ path })
  const log = (text) => { dsh.warnings.push(text) }
  const projects = new Projects(dsh.ctx, folder)
  const checks = new Checks({ core: engine, folder, about })
  const removal = new Removal(dsh.ctx, { core: engine, projects, checks, folder, about, log })
  const cleanup = new Cleanup(dsh.ctx, { core: engine, projects, checks, removal, scratch: () => ({ sweep: async () => ({ count: 1, bytes: 4 }) }), settings: () => dsh.settings, folder, log })
  t.after(async () => { cleanup.stop(); await checks.close() })
  return { dsh, engine, projects, checks, removal, cleanup, later: async (ms) => { t.mock.timers.tick(ms); await settle() } }
}
const cache = bytes => ({ path: 'node_modules', folder: true, bytes, ignored: true })

test('only what is old enough goes, and the rest is named', async (t) => {
  const { dsh, cleanup } = setup(t, {
    ages: { 'old-1': 40, 'old-2': 31, 'young-1': 40, 'young-2': 29, 'half-1': 90, 'half-2': null, 'loses-1': 50, 'keys-1': 50, 'fixed-1': 50, 'gone-1': 50, 'odd-1': 50, 'tagged-1': 50 },
    reports: {
      loses: { state: 'notBackedUp' }, keys: { private: [{ path: '.env', folder: false, bytes: 1, ignored: true }] },
      fixed: { stays: 'home' }, gone: { state: 'missing' }, odd: { state: 'unknown' }, tagged: { tags: ['v1'] },
    },
  })
  const { ticket, ...shown } = await cleanup.preview()
  assert.deepEqual(shown.projects.map(({ title }) => title), ['old'])
  assert.deepEqual(Object.fromEntries(shown.waiting.map(({ title, why }) => [title, why])), { loses: 'notBackedUp', keys: 'private', fixed: 'stays', odd: 'unknown', tagged: 'private' })
  assert.deepEqual([shown.threads, shown.leftovers], [10, { count: 2, bytes: 30 }], 'a thread goes when it is old, whatever its project does')
  assert.deepEqual(dsh.changes, [], 'a look changes nothing')

  const last = await cleanup.use(ticket)
  assert.deepEqual([last.projects.length, last.threads, last.bytes], [1, 10, 105 + 34])
  assert.deepEqual([dsh.titles.includes('old'), dsh.archived], [false, ['young-2']])
  await assert.rejects(cleanup.use(ticket), { code: 'expired' })
})

test('caches go when nobody used the project, with DSH or without', async (t) => {
  const { engine, cleanup } = setup(t, {
    used: { rests: 40, busy: 5, edited: 40, small: 40 },
    reports: {
      rests: { caches: [cache(5_000_000)] }, busy: { caches: [cache(5_000_000)] },
      edited: { caches: [cache(5_000_000)], changedAt: NOW - DAY }, small: { caches: [cache(900_000)] },
    },
  })
  const { ticket, caches } = await cleanup.preview()
  assert.deepEqual(caches, [{ title: 'rests', path: '/work/rests', bytes: 5_000_000 }])
  assert.deepEqual((await cleanup.use(ticket)).caches, [{ title: 'rests', path: '/work/rests', bytes: 9 }])
  assert.deepEqual(engine.asked('clear'), [{ path: '/work/rests' }])
})

test('zero days means never', async (t) => {
  const { cleanup } = setup(t, { settings: { threadsAfter: 0, projectsAfter: 0, cachesAfter: 0 }, ages: { 'old-1': 400 }, used: { rests: 400 }, reports: { rests: { caches: [cache(5_000_000)] } } })
  const { threads, projects, caches } = await cleanup.preview()
  assert.deepEqual([threads, projects, caches], [0, [], []])
})

test('what somebody took back meanwhile stays', async (t) => {
  const { dsh, engine, cleanup } = setup(t, { ages: { 'a-1': 40, 'b-1': 40 } })
  const { ticket } = await cleanup.preview()
  await dsh.workspaceRegistry.unarchiveSession('a-1')
  const { projects, threads } = await cleanup.use(ticket)
  assert.deepEqual([projects.map(({ title }) => title), threads, dsh.titles], [['b'], 1, ['a']])
  assert.deepEqual(engine.asked('remove').map(({ path }) => path), ['/work/b'])
})

test('a preview is good for a quarter of an hour', async (t) => {
  const { cleanup, later } = setup(t, { ages: { 'a-1': 40 } })
  const { ticket } = await cleanup.preview()
  await later(16 * MINUTE)
  await assert.rejects(cleanup.use(ticket), { code: 'expired' })
  await assert.rejects(cleanup.use('made up'), { code: 'expired' })
})

test('nothing runs by itself until somebody turns it on, and then after a whole period', async (t) => {
  const { dsh, cleanup, later } = setup(t, { ages: { 'a-1': 400 } })
  cleanup.start()
  await later(MINUTE)
  await later(10 * DAY)
  assert.deepEqual([dsh.changes, (await cleanup.state()).next], [[], null])
  dsh.settings.cleanup = 'weekly'
  const { next } = await cleanup.state()
  assert.equal(next, Date.now() + 7 * DAY)
  await later(6 * DAY)
  assert.deepEqual(dsh.changes, [])
  await later(DAY + 5 * MINUTE)
  const state = await until(async () => { const state = await cleanup.state(); assert.ok(state.last); return state })
  assert.deepEqual(dsh.changes, ['archiveAll p-a', 'delete p-a', 'deleteThread a-1'])
  assert.deepEqual([state.running, state.last.threads, state.next], [false, 1, state.last.at + 7 * DAY])
  dsh.settings.cleanup = 'off'
  assert.equal((await cleanup.state()).next, null)
})

test('one that was due while DSH was closed runs a minute after the start', async (t) => {
  const { dsh, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 40 }, stored: { often: 'daily', next: NOW - 3 * DAY, last: null, held: [] } })
  cleanup.start()
  await later(MINUTE - 1000)
  assert.deepEqual(dsh.changes, [])
  await later(1000)
  await until(() => { assert.ok(read(FILE()).next > Date.now()) })
  assert.deepEqual(dsh.archived, [])
})

test('with two DSH on one computer, only one cleans up', async (t) => {
  const { dsh, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 40 }, stored: { often: 'daily', next: NOW - DAY, last: null, held: [] } })
  const { ticket } = await cleanup.preview()
  squeakyTest.locks.add(at('data', 'squeaky', 'cleanup-pass'))
  cleanup.start()
  await later(MINUTE)
  assert.deepEqual([dsh.changes, dsh.warnings], [[], []])
  await assert.rejects(cleanup.use(ticket), { code: 'other_dsh' })
})

test('a thread that DSH holds goes after the next start', async (t) => {
  const { dsh, cleanup, later } = setup(t, { ages: { 'a-1': 40, 'b-1': 40 }, used: { a: 1 } })
  dsh.open.set('a-1', {})
  const { ticket } = await cleanup.preview()
  const last = await cleanup.use(ticket)
  assert.deepEqual([last.threads, last.later, dsh.archived], [1, 1, ['a-1']])
  assert.deepEqual(read(FILE()).held, ['a-1'])
  dsh.open.clear()
  cleanup.start()
  await later(MINUTE)
  await until(() => { assert.deepEqual([dsh.archived, read(FILE()).held], [[], []]) })
})

test('one thing that fails does not stop the rest', async (t) => {
  const { dsh, engine, cleanup } = setup(t, { ages: { 'a-1': 40, 'b-1': 40 }, used: { c: 40 }, reports: { c: { caches: [cache(5_000_000)] } } })
  engine.answers.remove = () => { throw refusal('no_trash') }
  engine.answers.clear = () => { throw refusal('busy', 'Xcode') }
  const { deleteSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = (id) => { if (id === 'a-1') throw new Error('disk full'); return deleteSession(id) }
  const { ticket } = await cleanup.preview()
  const last = await cleanup.use(ticket)
  assert.deepEqual([last.projects, last.waiting.map(({ why }) => why), last.threads, last.failed], [[], ['unknown', 'unknown'], 1, 2])
  assert.deepEqual([dsh.titles.toSorted(), cleanup.running], [['a', 'b', 'c'], false])
})

test('a thread that is in use, or not archived on the disk, is not deleted', async (t) => {
  const { dsh, cleanup } = setup(t, { ages: { 'a-1': 40, 'b-1': 40 }, settings: { projectsAfter: 0 } })
  dsh.active.add('a-1')
  const { ticket } = await cleanup.preview()
  write(at('storages', 'workspace.json'), { global: { archivedSessionIds: ['a-1'] } })
  const last = await cleanup.use(ticket)
  assert.deepEqual([last.threads, last.later, last.failed, dsh.changes], [0, 0, 0, []])
})

test('what belongs to a thread goes with it, and a copy of it does not', () => {
  const threads = [
    { id: 'c', parent: 'b', origin: 'subagent' }, { id: 'b', parent: 'a', origin: 'side' }, { id: 'a' },
    { id: 'd', parent: 'a', origin: 'fork' }, { id: 'e', parent: 'd', origin: 'subagent' },
  ]
  assert.deepEqual([...family('a', threads)].sort(), ['a', 'b', 'c'])
})
