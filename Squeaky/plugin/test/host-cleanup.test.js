import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { at, read, settle, until, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { Checks } = await import('../lib/checks.js')
const { Cleanup } = await import('../lib/cleanup.js')
const { Projects } = await import('../lib/projects.js')
const { Removal } = await import('../lib/removal.js')
const { family } = await import('../lib/threads.js')

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = 1000 * DAY
const FILE = () => at('data', 'squeaky', 'cleanup.json')
const work = name => at('work', name)

/**
 * A DSH where everything is long ago. `reports` says what the engine finds in each project, or why it cannot look.
 * @param {object} options - `ages`: when each archived thread was archived, in days.
 */
function setup(t, { settings = {}, ages = {}, reports = {}, used = {}, stored, sweep = async () => ({ count: 1, bytes: 4 }) } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW })
  const { now } = Date
  let ahead = 0
  t.mock.method(Date, 'now', () => now() + ahead)
  const dsh = new Dsh()
  const names = [...new Set([...Object.keys(ages), ...Object.keys(used)].map(id => id.split('-')[0]))]
  for (const name of names) {
    mkdirSync(work(name), { recursive: true })
    dsh.project(name, work(name))
  }
  for (const [id, days] of Object.entries(ages)) dsh.thread(id, work(id.split('-')[0]), { archived: days !== null })
  for (const [name, days] of Object.entries(used)) dsh.thread(`${name}-used`, work(name), { usedAt: NOW - days * DAY })
  write(at('data', 'squeaky', 'archived.json'), { threads: Object.fromEntries(Object.entries(ages).filter(([, days]) => days !== null).map(([id, days]) => [id, NOW - days * DAY])) })
  if (stored !== undefined) write(FILE(), stored)
  const { engine } = dsh
  engine.answers.check = ({ path }) => {
    const found = reports[path.split('/').at(-1)]
    if (found instanceof Error) throw found
    return report(path, { changedAt: NOW - 100 * DAY, checkedAt: Date.now(), ...found })
  }
  engine.answers.leftovers = { count: 2, bytes: 30 }
  dsh.settings = { cleanup: 'off', threadsAfter: 30, projectsAfter: 30, cachesAfter: 30, ...settings }
  const folder = at('data', 'squeaky')
  mkdirSync(folder, { recursive: true })
  const about = async path => ({ path })
  const log = (text) => { dsh.warnings.push(text) }
  const projects = new Projects(dsh.ctx, folder)
  const checks = new Checks({ core: engine, folder, about })
  const removal = new Removal(dsh.ctx, { core: engine, projects, checks, folder, about, log })
  const swept = []
  const make = () => {
    const cleanup = new Cleanup(dsh.ctx, { core: engine, projects, checks, removal, scratch: () => ({ sweep: async (threads) => { swept.push([...threads].length); return sweep() } }), settings: () => dsh.settings, folder, log })
    t.after(() => { cleanup.stop() })
    return cleanup
  }
  t.after(async () => { await checks.close() })
  return {
    dsh, engine, projects, checks, removal, swept, make, cleanup: make(),
    later: async (ms) => { t.mock.timers.tick(ms); await settle() },
    /** Set the clock to another time. Timers do not mind. */
    turn: (ms) => { ahead += ms },
    /** One that runs every day, and was due a day ago. */
    due: { often: 'daily', next: NOW - DAY, last: null, held: [], tries: 0, seen: NOW - HOUR, quiet: 0 },
  }
}
const cache = bytes => ({ path: 'node_modules', folder: true, bytes, ignored: true })
const titles = list => list.map(({ title }) => title)
const OFFLINE = { state: 'unknown', reasons: [{ kind: 'offline', count: 1, names: ['github.com'] }], hosts: [], asked: false }
/** Waits until the cleanup that was due is over, whatever came of it. */
const ran = () => until(() => { assert.ok(read(FILE()).next > Date.now()) })

test('only what is old enough goes, and the rest is named', async (t) => {
  const item = (path, more) => ({ path, folder: false, bytes: 1, ignored: true, ...more })
  const { dsh, engine, checks, cleanup } = setup(t, {
    ages: { 'old-1': 40, 'old-2': 31, 'young-1': 40, 'young-2': 29, 'half-1': 90, 'half-2': null, 'loses-1': 50, 'keys-1': 50, 'fixed-1': 50, 'gone-1': 50, 'odd-1': 50, 'tagged-1': 50, 'copied-1': 50, 'notes-1': 50, 'tools-1': 50, 'edited-1': 50, 'broken-1': 50 },
    reports: {
      // It goes as a whole, so nobody has to clear its caches first.
      old: { caches: [cache(5_000_000)] }, broken: refusal('unreadable'),
      loses: { state: 'notBackedUp' }, keys: { private: [item('.env'), item('a.pem'), item('b.pem')], onlyHere: [item('data')], onlyHereCount: 5 },
      fixed: { stays: 'home' }, gone: { state: 'missing' }, odd: { state: 'unknown' }, tagged: { tags: ['v1'] }, copied: { syncedBy: 'iCloud Drive' },
      notes: { onlyHereCount: 1, onlyHere: [item('notes.txt')] }, tools: { snapshots: { count: 3, bytes: 0, names: ['refs/tool/1', 'refs/tool/2', 'refs/tool/3'] } }, edited: { changedAt: NOW - DAY },
    },
  })
  // This one could be looked at yesterday.
  checks.found(report(work('broken'), { changedAt: NOW - 100 * DAY }))
  checks.found(report(work('half'), { changedAt: NOW - 29.5 * DAY }))
  const { ticket, ...shown } = await cleanup.preview()
  assert.deepEqual([titles(shown.projects), shown.caches], [['old'], []])
  assert.deepEqual(Object.fromEntries(shown.waiting.map(({ title, path, ...why }) => [title, why])), {
    loses: { why: 'notBackedUp' }, keys: { why: 'private', count: 8, names: ['.env', 'a.pem', 'b.pem'] }, fixed: { why: 'stays' }, odd: { why: 'unknown' }, broken: { why: 'unknown' },
    tagged: { why: 'private', count: 1, names: ['v1'] }, copied: { why: 'synced', service: 'iCloud Drive' },
    notes: { why: 'private', count: 1, names: ['notes.txt'] }, tools: { why: 'private', count: 3, names: ['refs/tool/1', 'refs/tool/2', 'refs/tool/3'] },
  }, 'one that somebody still changes without DSH is not listed at all')
  // The oldest first. Those of a project that goes come back with it, and those of one that could not be checked wait for it.
  assert.deepEqual(shown.threads.map(({ title, project }) => [title, project]), [
    ['half-1', 'half'], ...['loses', 'keys', 'fixed', 'gone', 'tagged', 'copied', 'notes', 'tools', 'edited'].map(name => [`${name}-1`, name]), ['young-1', 'young'],
  ])
  assert.deepEqual([shown.leftovers, shown.later, shown.first], [{ count: 2, bytes: 30 }, 0, NOW + DAY], 'the next one is due tomorrow')
  assert.deepEqual([dsh.changes, engine.asked('check').some(params => !('answers' in params) && !params.local)], [[], false], 'a look changes nothing, and does not wait for servers')
  assert.deepEqual(engine.asked('leftovers'), [{ root: tmpdir(), clear: false }])

  const last = await cleanup.use(ticket)
  assert.deepEqual([titles(last.projects), last.threads.length, last.bytes, last.failed, last.leftovers], [['old'], 11, 5 + 34, [], { count: 3, bytes: 34 }])
  assert.deepEqual([dsh.titles.includes('old'), dsh.archived.toSorted()], [false, ['broken-1', 'odd-1', 'old-1', 'old-2', 'young-2']])
  assert.deepEqual(engine.asked('leftovers').at(-1), { root: tmpdir(), clear: true })
  await assert.rejects(cleanup.use(ticket), { code: 'expired' })
})

test('caches go when nobody used the project, with DSH or without', async (t) => {
  const { engine, cleanup } = setup(t, {
    used: { rests: 40, busy: 5, edited: 40, small: 40, stuck: 40, bare: 40, broken: 40 },
    reports: {
      rests: { caches: [cache(5_000_000)] }, busy: { caches: [cache(5_000_000)] }, stuck: { caches: [cache(5_000_000)] }, broken: refusal('unreadable'),
      // One without a single file of its own.
      bare: { caches: [cache(5_000_000)], changedAt: null },
      edited: { caches: [cache(5_000_000)], changedAt: NOW - DAY }, small: { caches: [cache(900_000)] },
    },
  })
  const { ticket, caches } = await cleanup.preview()
  assert.deepEqual(caches.toSorted((a, b) => a.title < b.title ? -1 : 1), ['bare', 'rests', 'stuck'].map(title => ({ title, path: work(title), bytes: 5_000_000 })))
  assert.ok(engine.asked('check').every(({ local }) => local === true), 'no server is asked for this')
  const { clear } = engine.answers
  engine.answers.clear = ({ path }) => path === work('stuck') ? { bytes: 0, gone: [], kept: [] } : clear
  const last = await cleanup.use(ticket)
  assert.deepEqual([last.caches.map(({ title, bytes }) => [title, bytes]).toSorted(), last.failed], [[['bare', 9], ['rests', 9]], []], 'where nothing went, there is nothing to tell')
  assert.deepEqual(engine.asked('clear').map(({ path }) => path).toSorted(), ['bare', 'rests', 'stuck'].map(work))
})

test('zero days means never', async (t) => {
  const { dsh, cleanup } = setup(t, { settings: { threadsAfter: 0, projectsAfter: 0, cachesAfter: 0 }, ages: { 'old-1': 400 }, used: { rests: 400 }, reports: { rests: { caches: [cache(5_000_000)] } } })
  // One without automation.
  delete dsh.services.schedule
  const { threads, projects, caches, first } = await cleanup.preview()
  assert.deepEqual([threads, projects, caches, first], [[], [], [], null])
})

test('no more than two hundred threads and twenty projects go at once, the oldest first', async (t) => {
  const ages = Object.fromEntries([...Array.from({ length: 22 }, (_, index) => [`p${index}-1`, 60 + index]), ...Array.from({ length: 205 }, (_, index) => [`many-${index}`, 40]), ['many-open', null]])
  const { cleanup } = setup(t, { ages })
  const { threads, projects, waiting } = await cleanup.preview()
  assert.deepEqual([threads.length, projects.length, projects[0].title, projects.at(-1).title, waiting], [200, 20, 'p21', 'p2', []])
})

test('threads that something still needs stay, and helpers are no threads', async (t) => {
  const { dsh, removal, cleanup } = setup(t, { ages: { 'a-1': 40, 'a-2': 40, 'a-3': 40, 'a-open': null }, settings: { projectsAfter: 0 } })
  dsh.thread('helper', work('a'), { archived: true, origin: 'subagent', parentSessionId: 'a-3' })
  dsh.thread('loose', at('nowhere'), { archived: true })
  write(at('data', 'squeaky', 'archived.json'), { threads: { 'a-1': 0, 'a-2': 0, 'a-3': 0, helper: NOW - 29 * DAY, loose: 1 } })
  dsh.tasks = [{ status: 'active', target: { sessionId: 'a-1' } }, { status: 'ended', target: { sessionId: 'a-3' } }, { status: 'active', target: { create: { workspaceId: 'p-a' } } }]
  removal.threads = async () => ['a-2']
  const { ticket, threads, first } = await cleanup.preview()
  assert.deepEqual([threads, first], [[{ title: 'a-3', project: 'a' }, { title: 'loose', project: null }], null])
  assert.deepEqual((await cleanup.use(ticket)).threads, threads)
})

test('what somebody took back meanwhile stays', async (t) => {
  const { dsh, engine, cleanup } = setup(t, { ages: { 'a-1': 40, 'b-1': 40, 'c-1': 40, 'd-1': 40, 'd-2': null } })
  const { ticket } = await cleanup.preview()
  await dsh.workspaceRegistry.unarchiveSession('a-1')
  await dsh.workspaceRegistry.unarchiveSession('d-1')
  // This one only in another DSH.
  write(at('storages', 'workspace.json'), { global: { archivedSessionIds: ['b-1'] } })
  const { projects, threads } = await cleanup.use(ticket)
  assert.deepEqual([titles(projects), threads, dsh.titles], [['b'], [], ['d', 'c', 'a']])
  assert.deepEqual(engine.asked('remove').map(({ path }) => path), [work('b')])
})

test('threads of a project that somebody moved to the Trash meanwhile stay with it', async (t) => {
  const { dsh, engine, projects, removal, cleanup } = setup(t, { ages: { 'a-1': 42, 'a-open': null, 'b-1': 41, 'b-open': null, 'c-1': 40, 'c-open': null }, settings: { projectsAfter: 0 } })
  engine.answers.remove = ({ path }) => { renameSync(path, `${path}-trash`); return { trash: `${path}-trash`, inode: null, freed: 0, trashed: 1, at: NOW, report: report(path) } }
  const { ticket, threads } = await cleanup.preview()
  assert.deepEqual(titles(threads), ['a-1', 'b-1', 'c-1'])
  const { folders } = await projects.known()
  const remove = async (name) => { assert.deepEqual((await removal.remove([{ id: folders.find(({ title }) => title === name).id, seen: 'x' }])).failed, []) }
  await remove('a')
  // The other one in the moment in which its thread would be deleted.
  const { waterfall } = dsh.ctx
  dsh.ctx.waterfall = async (name, params, next) => {
    if (params.sessionId === 'c-1') {
      dsh.ctx.waterfall = waterfall
      await remove('c')
    }
    return waterfall(name, params, next)
  }
  assert.deepEqual(titles((await cleanup.use(ticket)).threads), ['b-1'])
  assert.deepEqual(dsh.archived, ['a-1', 'c-1', 'a-open', 'c-open'])
})

test('a thread that somebody brings back during the cleanup stays', async (t) => {
  const { dsh, cleanup } = setup(t, { ages: { 'a-1': 50, 'a-2': 40, 'a-open': null } })
  const { ticket } = await cleanup.preview()
  const { deleteSession, unarchiveSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = async (id) => { await unarchiveSession('a-2'); return deleteSession(id) }
  assert.deepEqual(titles((await cleanup.use(ticket)).threads), ['a-1'])
  assert.deepEqual(dsh.changes, ['unarchive a-2', 'deleteThread a-1'])
})

test('a preview is good for a quarter of an hour', async (t) => {
  const { cleanup, later } = setup(t, { ages: { 'a-1': 40 } })
  const { ticket } = await cleanup.preview()
  await later(16 * MINUTE)
  await assert.rejects(cleanup.use(ticket), { code: 'expired' })
  await assert.rejects(cleanup.use('made up'), { code: 'expired' })
})

test('nothing runs by itself until somebody turns it on, and then after a whole period', async (t) => {
  const { dsh, swept, cleanup, later, turn } = setup(t, { ages: { 'a-1': 400 } })
  /** On a computer that sleeps most of the time. */
  const days = async (count) => { for (let half = 0; half < 2 * count; half++) { turn(12 * HOUR - 5 * MINUTE); await later(5 * MINUTE) } }
  cleanup.start()
  await later(MINUTE)
  await days(3)
  assert.deepEqual([dsh.changes, (await cleanup.state()).next, dsh.listed, existsSync(FILE())], [[], null, 0, false])
  dsh.settings.cleanup = 'weekly'
  const { next } = await cleanup.state()
  assert.equal(next, Date.now() + 7 * DAY)
  await days(6)
  assert.deepEqual(dsh.changes, [])
  await days(1)
  await later(5 * MINUTE)
  const state = await until(async () => { const state = await cleanup.state(); assert.ok(state.last && !state.running); return state })
  // A project from the Trash comes back with its threads, so they are kept with it.
  assert.deepEqual([dsh.changes, dsh.archived], [['delete p-a'], ['a-1']])
  assert.deepEqual([titles(state.last.projects), state.next, swept], [['a'], state.last.at + 7 * DAY, [1]])
  dsh.settings.cleanup = 'off'
  assert.equal((await cleanup.state()).next, null)
})

test('one that was due while DSH was closed runs a minute after the start', async (t) => {
  const { dsh, due, cleanup, make, later } = setup(t, { settings: { cleanup: 'daily', projectsAfter: 0 }, ages: { 'a-1': 40 } })
  write(FILE(), due)
  const ended = make()
  ended.start()
  ended.stop()
  await later(MINUTE)
  await later(5 * MINUTE)
  assert.equal(dsh.listed, 0, 'and not at all once DSH has ended')
  cleanup.start()
  await later(MINUTE - 1000)
  assert.deepEqual(dsh.changes, [])
  await later(1000)
  await ran()
  assert.deepEqual(dsh.archived, [])
})

test('a clock that is wrong for a while deletes nothing', async (t) => {
  const { dsh, due, cleanup, later, turn } = setup(t, { settings: { cleanup: 'daily', projectsAfter: 0 }, ages: { 'a-1': 2 } })
  write(FILE(), { ...due, next: NOW + HOUR })
  // The computer was off, and thinks that it is years later. Half an hour after, it is corrected.
  turn(3000 * DAY)
  cleanup.start()
  await later(MINUTE)
  for (let step = 0; step < 6; step++) await later(5 * MINUTE)
  turn(2 * HOUR - 3000 * DAY)
  for (let step = 0; step < 2; step++) await later(5 * MINUTE)
  assert.deepEqual([dsh.archived, dsh.warnings], [['a-1'], []])
  assert.ok((await cleanup.state()).next <= NOW + 2 * DAY, 'and the next one is not years away')
  for (let step = 0; step < 14; step++) await later(5 * MINUTE)
  assert.deepEqual([dsh.archived, (await cleanup.state()).last?.threads], [['a-1'], []], 'an hour later it goes on as usual')
})

test('after weeks without DSH it goes on, an hour after the start', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'weekly', projectsAfter: 0 }, ages: { 'a-1': 40 } })
  write(FILE(), { ...due, often: 'weekly', seen: NOW - 20 * DAY })
  cleanup.start()
  await later(MINUTE)
  await later(5 * MINUTE)
  assert.deepEqual([dsh.archived, read(FILE()).seen], [['a-1'], NOW + MINUTE], 'the clock could be wrong')
  for (let step = 0; step < 12; step++) await later(5 * MINUTE)
  await ran()
  assert.deepEqual([dsh.archived, dsh.warnings], [[], []])
})

test('while nothing is due, it neither reads nor writes much', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 40 } })
  const next = NOW + DAY
  write(FILE(), { ...due, next, seen: NOW })
  cleanup.start()
  await later(MINUTE)
  for (let step = 0; step < 6; step++) await later(5 * MINUTE)
  assert.deepEqual([dsh.listed, read(FILE()).seen], [0, NOW])
  for (let step = 0; step < 7; step++) await later(5 * MINUTE)
  assert.deepEqual([dsh.listed, read(FILE()).seen > NOW, read(FILE()).next], [0, true, next])
})

test('a cleanup that fails as a whole is told in the log, and tried again', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily', projectsAfter: 0 }, ages: { 'a-1': 40 } })
  write(FILE(), due)
  const { list } = dsh.sessionController
  dsh.sessionController.list = async () => { throw new Error('no list') }
  cleanup.start()
  await later(MINUTE)
  await until(() => { assert.deepEqual([dsh.warnings, cleanup.running], [['cleanup failed: no list'], false]) })
  dsh.sessionController.list = list
  await later(5 * MINUTE)
  await ran()
  assert.deepEqual([dsh.archived, dsh.warnings.length], [[], 1])
})

test('another DSH that was a moment faster has done it', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 40 } })
  write(FILE(), { ...due, held: ['unknown'] })
  const { list } = dsh.sessionController
  // While this one still reads the threads for something else.
  dsh.sessionController.list = async () => { write(FILE(), { ...read(FILE()), next: NOW + DAY }); return list() }
  cleanup.start()
  await later(MINUTE)
  await until(() => { assert.deepEqual([read(FILE()).held, cleanup.running], [[], false]) })
  await settle()
  assert.deepEqual([dsh.changes, dsh.warnings, read(FILE()).last], [[], [], null])
})

test('with two DSH on one computer, only one cleans up', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 40 } })
  write(FILE(), due)
  const { ticket } = await cleanup.preview()
  // Another program that runs holds it.
  const lock = write(at('data', 'squeaky', 'cleanup-pass.lock'), `${process.ppid}\n`)
  cleanup.start()
  await later(MINUTE)
  assert.deepEqual([dsh.changes, dsh.warnings], [[], []])
  await assert.rejects(cleanup.use(ticket), { code: 'other_dsh' })
  rmSync(lock)
  // The other one has done it by now.
  write(FILE(), { ...due, next: Date.now() + DAY })
  await later(5 * MINUTE)
  assert.deepEqual([dsh.changes, dsh.warnings], [[], []])
})

test('a cleanup that somebody starts by hand in the same moment comes first', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 40, 'a-open': null } })
  write(FILE(), { ...due, held: ['unknown'] })
  const { ticket } = await cleanup.preview()
  const { get } = cleanup.stored
  let byHand
  let count = 0
  cleanup.stored.get = async () => {
    const state = await get.call(cleanup.stored)
    // The regular one has seen that nothing is going on, and looks for threads that were put off.
    if (++count === 2) byHand = cleanup.use(ticket)
    return state
  }
  cleanup.start()
  await later(MINUTE)
  assert.deepEqual(titles((await byHand).threads), ['a-1'])
  assert.deepEqual([dsh.changes, dsh.warnings], [['deleteThread a-1'], []])
})

test('a thread that DSH holds goes after the next start, if it is still old enough', async (t) => {
  const { dsh, cleanup, make, later } = setup(t, { ages: { 'a-1': 40, 'a-2': 40, 'b-1': 40, 'a-open': null }, settings: { projectsAfter: 0 } })
  dsh.open.set('a-1', {})
  dsh.agents.set('a-2', {})
  const { ticket } = await cleanup.preview()
  const last = await cleanup.use(ticket)
  assert.deepEqual([titles(last.threads), last.later, dsh.archived], [['b-1'], 2, ['a-1', 'a-2']])
  assert.deepEqual(read(FILE()).held, ['a-1', 'a-2'])
  dsh.open.clear()
  dsh.agents.clear()
  await dsh.workspaceRegistry.unarchiveSession('a-2')
  await dsh.workspaceRegistry.archiveSession('a-2')
  // It is off, but somebody asked for this.
  make().start()
  await later(MINUTE)
  await until(() => { assert.deepEqual([dsh.archived, read(FILE()).held], [['a-2'], []]) })
  assert.deepEqual([titles(read(FILE()).last.threads), read(FILE()).last.later], [['b-1', 'a-1'], 0])
})

test('a thread that DSH holds is not asked for again and again', async (t) => {
  const { dsh, cleanup, make, later } = setup(t, { ages: { 'a-1': 40, 'a-open': null }, settings: { projectsAfter: 0 } })
  write(FILE(), { often: 'off', next: null, last: null, held: ['a-1'], tries: 0, seen: NOW - 20 * DAY, quiet: 0 })
  dsh.open.set('a-1', {})
  cleanup.start()
  await later(MINUTE)
  assert.deepEqual([read(FILE()).next, dsh.listed], [null, 0], 'after so long the clock could be wrong')
  for (let step = 0; step < 13; step++) await later(5 * MINUTE)
  await until(() => { assert.equal(cleanup.running, false) })
  const { listed } = dsh
  assert.ok(listed > 0)
  dsh.open.clear()
  for (let step = 0; step < 3; step++) await later(5 * MINUTE)
  assert.deepEqual([dsh.listed, dsh.archived, read(FILE()).held], [listed, ['a-1'], ['a-1']])
  cleanup.stop()
  make().start()
  await later(MINUTE)
  await until(() => { assert.deepEqual([dsh.archived, read(FILE()).held, read(FILE()).last], [[], [], null]) })
  assert.deepEqual(dsh.warnings, [])
})

test('once it is turned off, no further project goes', async (t) => {
  const { dsh, engine, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'a-1': 41, 'b-1': 40 }, used: { c: 40 }, reports: { c: { caches: [cache(5_000_000)] } } })
  write(FILE(), due)
  const { remove } = engine.answers
  engine.answers.remove = (params) => { dsh.settings.cleanup = 'off'; return remove(params) }
  cleanup.start()
  await later(MINUTE)
  await until(() => { assert.notEqual(read(FILE()).last, null) })
  const { last } = read(FILE())
  assert.deepEqual([dsh.titles.toSorted(), titles(last.projects), last.caches, last.leftovers], [['b', 'c'], ['a'], [], { count: 0, bytes: 0 }])
  assert.deepEqual([engine.asked('clear'), engine.asked('leftovers').some(({ clear }) => clear)], [[], false])
})

test('once it is turned off, nothing goes by itself, also not what was put off', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily', projectsAfter: 0 }, ages: { 'a-1': 40, 'a-2': 39, 'a-open': null } })
  const { gate, open } = (() => { const { promise, resolve } = Promise.withResolvers(); return { gate: promise, open: resolve } })()
  write(FILE(), { ...due, held: [] })
  // DSH is deleting the first one when somebody turns it off.
  const { deleteSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = async (id) => { await gate; return deleteSession(id) }
  cleanup.start()
  await later(MINUTE)
  dsh.settings.cleanup = 'off'
  open()
  await until(() => { assert.notEqual(read(FILE()).last, null) })
  const { last, held, next } = read(FILE())
  assert.deepEqual([dsh.archived, titles(last.threads), last.later, held, next], [['a-2'], ['a-1'], 0, [], null], 'what was done is still told')
  // One that DSH held on to is not deleted at the next start either.
  write(FILE(), { ...read(FILE()), often: 'daily', next: NOW, held: ['a-2'], last: { ...last, later: 1 } })
  const state = await cleanup.state()
  assert.deepEqual([state.last.later, read(FILE()).held], [0, []])
})

test('when DSH is closed, it stops, and goes on at the next start', async (t) => {
  const { dsh, engine, due, swept, cleanup, make, later } = setup(t, { settings: { cleanup: 'daily', projectsAfter: 0 }, ages: { 'a-1': 40, 'a-2': 39, 'a-open': null }, used: { c: 40 }, reports: { c: { caches: [cache(5_000_000)] } } })
  write(FILE(), due)
  const { promise: gate, resolve: open } = Promise.withResolvers()
  const { deleteSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = async (id) => { await gate; return deleteSession(id) }
  cleanup.start()
  await later(MINUTE)
  await later(5 * MINUTE)
  assert.deepEqual([cleanup.running, dsh.warnings], [true, []])
  const { ticket } = await cleanup.preview()
  await assert.rejects(cleanup.use(ticket), { code: 'busy' })
  const closed = cleanup.close()
  open()
  await closed
  assert.deepEqual([dsh.archived, swept, engine.asked('clear')], [['a-2'], [], []])
  const { next, held, last } = read(FILE())
  assert.deepEqual([next, held, last.later, last.leftovers], [due.next, ['a-2'], 1, { count: 0, bytes: 0 }])
  const { listed } = dsh
  for (let step = 0; step < 3; step++) await later(5 * MINUTE)
  assert.equal(dsh.listed, listed, 'and it has ended')
  make().start()
  await later(MINUTE)
  await ran()
  assert.deepEqual([dsh.archived, engine.asked('clear').length], [[], 1])
})

test('without a network it waits for one, but not for ever', async (t) => {
  const offline = { 'far-1': 40, 'near-1': 40 }
  const { dsh, engine, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: offline, reports: { far: OFFLINE, near: OFFLINE }, used: { c: 40 } })
  write(FILE(), due)
  cleanup.start()
  await later(MINUTE)
  await ran()
  const state = read(FILE())
  assert.deepEqual([state.next - Date.now() <= HOUR, state.tries, state.last, dsh.changes], [true, 1, null, []])
  assert.ok(engine.asked('check').every(params => !('answers' in params) && !params.local), 'the servers are asked, and nothing is measured for it')
  write(FILE(), { ...state, next: Date.now(), tries: 24 })
  await later(5 * MINUTE)
  await until(() => { assert.notEqual(read(FILE()).last, null) })
  const { last, tries } = read(FILE())
  // It cannot be known whether the projects could go, and their threads would go with them.
  assert.deepEqual([last.waiting.map(({ title, why }) => [title, why]).toSorted(), last.threads, tries], [[['far', 'offline'], ['near', 'offline']], [], 0])
})

test('one server that does not answer does not hold up the rest', async (t) => {
  const { dsh, due, cleanup, later } = setup(t, { settings: { cleanup: 'daily' }, ages: { 'far-1': 40, 'near-1': 40, 'broken-1': 40 }, reports: { far: OFFLINE, broken: refusal('unreadable') } })
  write(FILE(), due)
  cleanup.start()
  await later(MINUTE)
  await ran()
  assert.deepEqual([dsh.titles, read(FILE()).last.waiting.map(({ title }) => title).toSorted()], [['broken', 'far'], ['broken', 'far']])
})

test('one thing that fails does not stop the rest', async (t) => {
  const { dsh, engine, cleanup } = setup(t, {
    ages: { 'a-1': 42, 'b-1': 41, 'd-1': 40, 'd-2': 40, 'd-open': null }, used: { c: 40 }, reports: { c: { caches: [cache(5_000_000)] } }, sweep: async () => { throw new Error('no helper') },
  })
  engine.answers.remove = () => { throw refusal('no_trash', 'no Trash here') }
  engine.answers.clear = () => { throw refusal('busy', 'Xcode') }
  const { deleteSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = async (id) => { if (id === 'd-1') throw new Error('odd'); return deleteSession(id) }
  const { ticket } = await cleanup.preview()
  const last = await cleanup.use(ticket)
  assert.deepEqual([last.projects, last.waiting.map(({ title, why, problem }) => [title, why, problem.code])], [[], [['a', 'failed', 'no_trash'], ['b', 'failed', 'no_trash']]])
  assert.deepEqual([titles(last.threads), last.failed.map(({ title, code }) => [title, code])], [['d-2'], [['d-1', 'internal'], ['c', 'busy']]])
  assert.deepEqual([dsh.titles.toSorted(), cleanup.running, dsh.warnings.length, last.leftovers], [['a', 'b', 'c', 'd'], false, 2, { count: 2, bytes: 30 }])
})

test('caches that stay are told, also those that are not in the project', async (t) => {
  const { engine, cleanup } = setup(t, { ages: { 'a-1': 42 }, used: { c: 40 }, reports: { c: { caches: [cache(5_000_000)] } } })
  const { remove } = engine.answers
  engine.answers.remove = params => ({ ...remove(params), kept: [{ path: '/built/a-xyz', code: 'busy', message: 'Xcode' }] })
  engine.answers.clear = { bytes: 7, gone: ['dist'], kept: [{ path: 'node_modules', code: 'busy', message: 'node' }, { path: 'target', code: 'busy', message: 'cargo' }] }
  const last = await cleanup.use((await cleanup.preview()).ticket)
  assert.deepEqual([titles(last.projects), last.caches.map(({ title, bytes }) => [title, bytes])], [['a'], [['c', 7]]])
  assert.deepEqual(last.failed, [{ title: '/built/a-xyz', code: 'busy', message: 'Xcode' }, { title: 'c', code: 'busy', message: 'node' }])
})

test('a thread that is in use, or not archived on the disk, is not deleted', async (t) => {
  const { dsh, cleanup } = setup(t, { ages: { 'a-1': 40, 'b-1': 40 }, settings: { projectsAfter: 0 } })
  dsh.active.add('a-1')
  const { ticket } = await cleanup.preview()
  write(at('storages', 'workspace.json'), { global: { archivedSessionIds: ['a-1'] } })
  const last = await cleanup.use(ticket)
  assert.deepEqual([last.threads, last.later, last.failed, dsh.changes], [[], 0, [], []])
})

test('a thread whose helper DSH still holds goes later, and one that comes back in the last moment stays', async (t) => {
  const { dsh, cleanup } = setup(t, { ages: { 'a-1': 42, 'a-2': 41, 'a-3': 40, 'a-open': null }, settings: { projectsAfter: 0 } })
  dsh.thread('helper', work('a'), { origin: 'subagent', parentSessionId: 'a-1' })
  dsh.open.set('helper', {})
  const { waterfall } = dsh.ctx
  dsh.ctx.waterfall = async (name, params, next) => {
    if (params.sessionId === 'a-2') await dsh.workspaceRegistry.unarchiveSession('a-2')
    return waterfall(name, params, next)
  }
  const last = await cleanup.use((await cleanup.preview()).ticket)
  assert.deepEqual([titles(last.threads), last.later, dsh.changes, dsh.archived], [['a-3'], 1, ['unarchive a-2', 'deleteThread a-3'], ['a-1']])
})

test('DSH has the last word on a thread, and the pages learn of one that is gone', async (t) => {
  const { dsh, cleanup } = setup(t, { ages: { 'a-1': 43, 'a-2': 42, 'a-3': 41, 'a-4': 40, 'a-open': null }, settings: { projectsAfter: 0 } })
  const told = []
  dsh.ctx.on('api-session/removed', (id) => { told.push(id) })
  const named = name => Object.assign(new Error(name), { name })
  const { deleteSession, unarchiveSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = async (id) => {
    // Another DSH has it open. This one knows nothing of it any more. And DSH cannot do this at all.
    if (id === 'a-2') throw named('SessionAlreadyOwnedError')
    if (id === 'a-3') throw named('WorkspaceUnknownSessionError')
    if (id === 'a-4') throw named('WorkspaceSessionDeleteUnsupportedError')
    return deleteSession(id)
  }
  dsh.workspaceRegistry.unarchiveSession = unarchiveSession
  const { ticket } = await cleanup.preview()
  const last = await cleanup.use(ticket)
  assert.deepEqual([titles(last.threads), last.later, last.failed, told], [['a-1', 'a-3'], 1, [], ['a-1']])
  assert.deepEqual(dsh.archived, ['a-2', 'a-4'])
})

test('a full disk stops nothing that is under way, and is told', async (t) => {
  const { dsh, cleanup } = setup(t, { ages: { 'a-1': 40, 'a-open': null } })
  const { ticket } = await cleanup.preview()
  const { deleteSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.deleteSession = async (id) => { squeakyTest.full = true; return deleteSession(id) }
  assert.deepEqual(titles((await cleanup.use(ticket)).threads), ['a-1'])
  assert.deepEqual([dsh.warnings.length, cleanup.running], [1, false])
  dsh.settings.cleanup = 'daily'
  assert.deepEqual((await cleanup.state()).next, NOW + DAY, 'the page still opens')
  const again = await cleanup.preview()
  await assert.rejects(cleanup.use(again.ticket), error => /ENOSPC/.test(error.message))
  assert.equal(cleanup.running, false)
})

test('what somebody else wrote into the file does not break the page', async (t) => {
  const { cleanup } = setup(t)
  const last = { at: 1, threads: [], projects: [], caches: [], waiting: [], failed: [], leftovers: { count: 0, bytes: 0 } }
  write(FILE(), { often: 'off', next: null, last })
  assert.deepEqual((await cleanup.state()).last, last)
  for (const odd of [5, {}, { ...last, threads: 3, failed: 0 }, { ...last, at: 'now' }, { ...last, leftovers: 1 }]) {
    write(FILE(), { often: 'off', next: null, last: odd, held: 'a' })
    assert.deepEqual(await cleanup.state(), { running: false, next: null, last: null })
  }
})

test('what belongs to a thread goes with it, and a copy of it does not', () => {
  const threads = [
    { id: 'c', parent: 'b', origin: 'subagent' }, { id: 'b', parent: 'a', origin: 'side' }, { id: 'a' },
    { id: 'd', parent: 'a', origin: 'fork' }, { id: 'e', parent: 'd', origin: 'subagent' },
  ]
  assert.deepEqual([...family('a', threads)].sort(), ['a', 'b', 'c'])
})
