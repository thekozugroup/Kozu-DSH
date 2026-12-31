import assert from 'node:assert/strict'
import { mkdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { test } from 'node:test'
import { at, read, until, write } from './setup.js'
import { Dsh } from './fakes.js'
const { hash, holds, Projects } = await import('../lib/projects.js')

const DAY = 86_400_000
const setup = (fill = () => {}) => {
  const dsh = new Dsh()
  fill(dsh)
  const projects = new Projects(dsh.ctx, at('data', 'squeaky'))
  return { dsh, projects, folders: async () => Object.fromEntries((await projects.known()).folders.map(folder => [folder.path, folder])) }
}

test('a folder holds what is in it, and not its neighbour', () => {
  assert.deepEqual([['/a', '/a'], ['/a', '/a/b'], ['/a', '/ab'], ['/', '/a'], ['/a/b', '/a']].map(([outer, inner]) => holds(outer, inner)), [true, true, false, true, false])
})

test('a project and the folder of a thread have a short name that stays the same', () => {
  assert.deepEqual([hash('/work/a', 12), hash('/work/a', 6)], ['d7f974724669', 'd7f974'])
})

test('threads belong to the innermost folder they work in', async () => {
  const { folders } = setup((dsh) => {
    dsh.project('book', '/work/site/docs/book')
    dsh.project('site', '/work/site')
    dsh.project('docs', '/work/site/docs')
    dsh.thread('t1', '/work/site', { usedAt: 5000 })
    dsh.thread('t2', '/work/site/docs')
    dsh.thread('t3', '/work/site/src', { usedAt: 9000 })
    dsh.thread('t4', '/work/site/docs/book/one')
    dsh.thread('moved', '/work/site', { projections: { values: { title: 'Moved', workingDirectory: '/work/site/docs/new' } } })
    dsh.thread('blank', '/work/site', { blank: true })
    dsh.thread('helper', '/work/site', { origin: 'subagent', parentSessionId: 't1' })
    dsh.thread('aside', '/work/site', { origin: 'side', parentSessionId: 't1' })
    dsh.thread('other', '/elsewhere')
    dsh.thread('nowhere', undefined, { projections: undefined })
  })
  const { '/work/site': site, '/work/site/docs': docs, '/work/site/docs/book': book } = await folders()
  assert.deepEqual([site.threads.map(({ id }) => id), site.usedAt], [['t1', 't3'], 9000])
  assert.deepEqual(docs.threads.map(({ id, title }) => [id, title]), [['t2', 't2'], ['moved', 'Moved']])
  assert.deepEqual(book.threads.map(({ id }) => id), ['t4'])
})

test('a project is archived when all of its threads are, wherever they work', async () => {
  const { folders } = setup((dsh) => {
    for (const name of ['done', 'half', 'fresh', 'outside']) dsh.project(name, `/work/${name}`)
    dsh.thread('a', '/work/done', { archived: true })
    dsh.thread('b', '/work/half', { archived: true })
    dsh.thread('c', '/work/half')
    dsh.thread('d', '/work/outside', { archived: true })
    dsh.thread('e', '/tmp/tree')
    dsh.workspaceRegistry.get('p-outside').sessionIds.push('e')
    // DSH shows neither of these.
    dsh.thread('blank', '/work/done', { blank: true })
    dsh.thread('helper', '/work/done', { origin: 'subagent', parentSessionId: 'a' })
  })
  const known = await folders()
  assert.equal(typeof known['/work/done'].archivedAt, 'number')
  assert.equal(known['/work/fresh'].usedAt, 1000, 'nobody used it since it was made')
  assert.deepEqual(['half', 'fresh', 'outside'].map(name => known[`/work/${name}`].archivedAt), [null, null, null], 'one without threads is new, and not archived')
})

test('a folder of several projects, and a project with several folders', async () => {
  const { folders } = setup((dsh) => {
    dsh.project('default-workspace', '/work/a')
    dsh.project('both', '/work/a', '/work/b')
  })
  const { '/work/a': a, '/work/b': b } = await folders()
  assert.deepEqual([a.title, a.uses.map(({ title }) => title)], ['both', ['both', 'Default workspace']])
  assert.deepEqual([b.title, b.uses[0].folders], ['b', ['/work/a', '/work/b']])
})

test('a project on another computer is only counted', async () => {
  const placeholder = at('data', 'client-ui-exec-host', 'workspaces', 'x1')
  const { projects } = setup((dsh) => {
    mkdirSync(placeholder, { recursive: true })
    dsh.project('far', placeholder)
    dsh.project('half', '/work/half', placeholder)
    dsh.project('near', '/work/near')
  })
  const { folders, elsewhere } = await projects.known()
  assert.deepEqual([folders.map(({ title }) => title), elsewhere], [['near'], 2])
})

const FILE = () => at('data', 'squeaky', 'archived.json')
/** The date of each archived thread, as it is written down. */
const written = async (folders) => { await folders(); return read(FILE()).threads }

test('the date of archiving is kept, and starts anew when a thread was back in between', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  write(FILE(), { threads: { old: 60 * DAY, forgotten: 5 } })
  const { dsh, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.thread('old', '/work/a', { archived: true })
    dsh.thread('unseen', '/work/a', { archived: true })
  })
  assert.deepEqual(await written(folders), { old: 60 * DAY, unseen: 100 * DAY }, 'one that was archived before Squeaky saw it counts from now on')
  t.mock.timers.tick(DAY)
  assert.deepEqual(await written(folders), { old: 60 * DAY, unseen: 100 * DAY })
  await dsh.workspaceRegistry.unarchiveSession('old')
  assert.deepEqual(await written(folders), { unseen: 100 * DAY })
  await dsh.workspaceRegistry.archiveSession('old')
  assert.deepEqual(await written(folders), { old: 101 * DAY, unseen: 100 * DAY })
  t.mock.timers.tick(DAY)
  dsh.thread('new', '/work/a', { usedAt: 102 * DAY })
  assert.deepEqual(await written(folders), { old: 101 * DAY, unseen: 100 * DAY }, 'what happens in others does not matter')
})

test('a date is written down soon, also when nobody looks', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  const { dsh } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.thread('a', '/work/a')
  })
  await dsh.workspaceRegistry.archiveSession('a')
  t.mock.timers.tick(500)
  await until(() => { assert.deepEqual(read(FILE()).threads, { a: 100 * DAY }) })
})

test('a date that is written down stays, whatever happens in other threads', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  const { dsh, projects, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    for (const id of ['a', 'b', 'c']) dsh.thread(id, '/work/a')
  })
  await folders()
  // DSH says so in the middle of the writing.
  const { change } = projects.archived
  projects.archived.change = async (...params) => {
    projects.archived.change = change
    const result = await change.apply(projects.archived, params)
    t.mock.timers.setTime(101 * DAY)
    dsh.emit('workspace/session-archived', { sessionId: 'b' })
    return result
  }
  await Promise.all(['a', 'b'].map(id => dsh.workspaceRegistry.archiveSession(id)))
  await folders()
  assert.deepEqual(await written(folders), { a: 100 * DAY, b: 101 * DAY })
  t.mock.timers.setTime(130 * DAY)
  dsh.emit('api-session/activity', 'c', 130 * DAY)
  assert.deepEqual(await written(folders), { a: 100 * DAY, b: 101 * DAY })
  utimesSync(FILE(), 1, 1)
  await projects.known(true)
  assert.equal(statSync(FILE()).mtimeMs, 1000, 'nothing is written when nothing is new')
})

test('no date is older than the last use, whatever another DSH or a wrong clock did', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  write(FILE(), { threads: { again: 60 * DAY, later: 95 * DAY } })
  const { dsh, projects, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    // Another DSH brought it back, somebody wrote in it, and archived it again.
    dsh.thread('again', '/work/a', { archived: true, usedAt: 80 * DAY })
    dsh.thread('later', '/work/a', { archived: true })
    dsh.thread('open', '/work/a', { usedAt: 90 * DAY })
  })
  assert.deepEqual(await written(folders), { again: 80 * DAY, later: 95 * DAY })
  // Now the clock says that it is long before somebody last wrote something.
  t.mock.timers.setTime(10 * DAY)
  dsh.thread('unseen', '/work/a', { archived: true })
  await dsh.workspaceRegistry.archiveSession('open')
  await projects.known(true)
  assert.deepEqual(read(FILE()).threads, { again: 80 * DAY, later: 95 * DAY, unseen: 90 * DAY, open: 90 * DAY })
})

test('a thread that somebody asked back counts from now on', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  write(FILE(), { threads: { a: 1000, b: 1000 } })
  const { projects, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.thread('a', '/work/a', { archived: true })
    dsh.thread('b', '/work/a', { archived: true })
  })
  assert.equal((await folders())['/work/a'].archivedAt, 1000)
  projects.renew(['a', 'gone'])
  assert.equal((await folders())['/work/a'].archivedAt, 100 * DAY)
  assert.deepEqual(read(FILE()).threads, { a: 100 * DAY, b: 1000 })
})

test('a project whose archived threads were deleted is still archived', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  write(FILE(), { threads: { a: 60 * DAY, b: 50 * DAY } })
  const fill = (dsh) => {
    dsh.project('a', '/work/a')
    dsh.project('new', '/work/new')
  }
  const { dsh, folders } = setup((dsh) => {
    fill(dsh)
    for (const id of ['a', 'b']) dsh.thread(id, '/work/a', { archived: true })
  })
  const dates = async folders => Object.values(await folders()).map(({ title, archivedAt }) => [title, archivedAt])
  await folders()
  for (const id of ['a', 'b']) await dsh.workspaceRegistry.deleteSession(id)
  assert.deepEqual(await dates(folders), [['new', null], ['a', 60 * DAY]])
  const { dsh: again, folders: later } = setup(fill)
  assert.deepEqual(await dates(later), [['new', null], ['a', 60 * DAY]], 'also after the next start')
  again.thread('c', '/work/a')
  assert.deepEqual(await dates(later), [['new', null], ['a', null]], 'until somebody starts a thread in it')
  await again.workspaceRegistry.deleteSession('c')
  assert.deepEqual(await dates(later), [['new', null], ['a', null]])

  write(FILE(), { folders: { '/work/a': 60 * DAY } })
  const { folders: anew } = setup((dsh) => { fill(dsh); dsh.workspaceRegistry.list()[1].createdAt = new Date(70 * DAY).toISOString() })
  assert.deepEqual(await dates(anew), [['new', null], ['a', null]], 'and one that was added again since is a new one')
})

test('what DSH knows is read once, until something changes', async () => {
  const { dsh, projects } = setup((dsh) => { dsh.project('a', '/work/a') })
  assert.equal(projects.known(), projects.known())
  const before = projects.known()
  dsh.emit('domain/changed', { domain: 'something else' })
  assert.equal(projects.known(), before)
  dsh.emit('domain/changed', { domain: 'workspace' })
  assert.notEqual(projects.known(), before)
})

test('the list of threads follows DSH, and is only made anew after a while or before something goes', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  const { dsh, projects, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.thread('first', '/work/a')
  })
  const threads = async () => (await folders())['/work/a'].threads.map(({ id, usedAt }) => [id, usedAt])
  assert.deepEqual(await threads(), [['first', 1000]])
  dsh.thread('new', '/work/a', { blank: true })
  assert.deepEqual(await threads(), [['first', 1000]], 'nobody has written in the other one')
  dsh.emit('api-session/activity', 'new', 5000)
  dsh.emit('api-session/activity', 'first', 10)
  dsh.emit('api-session/activity', 'unknown', 10)
  assert.deepEqual(await threads(), [['first', 1000], ['new', 5000]])
  dsh.emit('api-session/removed', 'first')
  assert.deepEqual(await threads(), [['first', 1000], ['new', 5000]], 'it was only closed')
  dsh.thread('left', '/work/a', { blank: true })
  dsh.emit('api-session/removed', 'left')
  dsh.emit('api-session/activity', 'left', 9)
  dsh.emit('workspace/session-deleted', { sessionIds: ['new'] })
  assert.deepEqual([await threads(), dsh.listed], [[['first', 1000]], 1])

  // Something that DSH did not say.
  const { list } = dsh.sessionController
  dsh.sessionController.list = async () => { const { items } = await list(); return { items: items.map(item => ({ ...item, updatedAt: 7000 })) } }
  await folders()
  await projects.known(true)
  assert.deepEqual([dsh.listed, (await threads()).find(([id]) => id === 'first')], [2, ['first', 7000]])
  t.mock.timers.tick(900_000)
  await folders()
  assert.equal(dsh.listed, 2)
  t.mock.timers.tick(1)
  await folders()
  assert.equal(dsh.listed, 3)
})

test('a list that DSH could not make is asked for again', async () => {
  const { dsh, projects } = setup((dsh) => { dsh.project('a', '/work/a') })
  const { list } = dsh.sessionController
  dsh.sessionController.list = async () => { throw new Error('not now') }
  await assert.rejects(projects.known(), { message: 'not now' })
  dsh.sessionController.list = list
  assert.equal((await projects.known()).folders.length, 1)

  const { environments } = dsh.workspaceRegistry
  const { require: find } = environments
  environments.require = () => { throw new Error('not now either') }
  dsh.emit('domain/changed', { domain: 'workspace' })
  await assert.rejects(projects.known(), { message: 'not now either' })
  environments.require = find
  assert.equal((await projects.known()).folders.length, 1)
})

test('an open thread counts where it works now, not where it was when DSH listed it', async () => {
  const { dsh, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.project('b', '/work/b')
    dsh.thread('t', '/work/a')
  })
  const where = async () => Object.values(await folders()).flatMap(({ title, threads }) => threads.map(() => title))
  assert.deepEqual(await where(), ['a'])
  dsh.open.set('t', { at: '/work/b/src' })
  dsh.services.workingDirectory = { get: session => session.at }
  dsh.emit('api-session/status', 't', false)
  assert.deepEqual(await where(), ['b'])
})

test('without the file of DSH nothing is archived, and one that cannot be read is a failure', async () => {
  const { projects } = setup()
  assert.deepEqual(await projects.archivedOnDisk(), new Set())
  write(at('storages', 'workspace.json'), '{"global": {')
  await assert.rejects(projects.archivedOnDisk(), { name: 'SyntaxError' })
  write(at('storages', 'workspace.json'), { version: 9 })
  await assert.rejects(projects.archivedOnDisk(), { name: 'TypeError' })
  rmSync(at('storages', 'workspace.json'))
  mkdirSync(at('storages', 'workspace.json'))
  await assert.rejects(projects.archivedOnDisk(), { code: 'EISDIR' })
})

test('a project rests only if it does for another DSH too', async () => {
  const { dsh, projects } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.project('new', '/work/new')
    dsh.thread('a1', '/work/a', { archived: true })
    dsh.thread('a2', '/work/a')
  })
  const [a, fresh] = (await projects.known()).folders.toReversed().map(({ id }) => id)
  assert.equal(await projects.rests(a), false)
  await dsh.workspaceRegistry.archiveSession('a2')
  assert.deepEqual([await projects.rests(a), await projects.rests(fresh), await projects.rests('unknown')], [true, false, false])
  write(at('storages', 'workspace.json'), { global: { archivedSessionIds: ['a1'] } })
  assert.equal(await projects.rests(a), false, 'somebody brought a thread back there')
})
