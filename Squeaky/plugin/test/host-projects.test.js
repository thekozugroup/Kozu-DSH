import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { test } from 'node:test'
import { at, read, write } from './setup.js'
import { Dsh } from './fakes.js'
const { holds, Projects } = await import('../lib/projects.js')

const DAY = 86_400_000
const setup = (fill) => {
  const dsh = new Dsh()
  fill(dsh)
  const projects = new Projects(dsh.ctx, at('data', 'squeaky'))
  return { dsh, projects, folders: async () => Object.fromEntries((await projects.known()).folders.map(folder => [folder.path, folder])) }
}

test('a folder holds what is in it, and not its neighbour', () => {
  assert.deepEqual([['/a', '/a'], ['/a', '/a/b'], ['/a', '/ab'], ['/', '/a'], ['/a/b', '/a']].map(([outer, inner]) => holds(outer, inner)), [true, true, false, true, false])
})

test('threads belong to the innermost folder they work in', async () => {
  const { folders } = setup((dsh) => {
    dsh.project('site', '/work/site')
    dsh.project('docs', '/work/site/docs')
    dsh.thread('t1', '/work/site', { usedAt: 5000 })
    dsh.thread('t2', '/work/site/docs')
    dsh.thread('t3', '/work/site/src', { usedAt: 9000 })
    dsh.thread('moved', '/work/site', { projections: { values: { title: 'Moved', workingDirectory: '/work/site/docs/new' } } })
    dsh.thread('blank', '/work/site', { blank: true })
    dsh.thread('helper', '/work/site', { origin: 'subagent', parentSessionId: 't1' })
    dsh.thread('aside', '/work/site', { origin: 'side', parentSessionId: 't1' })
    dsh.thread('other', '/elsewhere')
  })
  const { '/work/site': site, '/work/site/docs': docs } = await folders()
  assert.deepEqual([site.threads.map(({ id }) => id), site.usedAt], [['t1', 't3'], 9000])
  assert.deepEqual(docs.threads.map(({ id, title }) => [id, title]), [['t2', 't2'], ['moved', 'Moved']])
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
  })
  const known = await folders()
  assert.equal(typeof known['/work/done'].archivedAt, 'number')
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
    dsh.project('near', '/work/near')
  })
  const { folders, elsewhere } = await projects.known()
  assert.deepEqual([folders.map(({ title }) => title), elsewhere], [['near'], 1])
})

test('the date of archiving is kept, and starts anew when a thread was back in between', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  const file = at('data', 'squeaky', 'archived.json')
  write(file, { old: 60 * DAY, forgotten: 5 })
  const { dsh, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.thread('old', '/work/a', { archived: true })
    dsh.thread('unseen', '/work/a', { archived: true })
  })
  const dates = async () => { await folders(); return read(file) }
  assert.deepEqual(await dates(), { old: 60 * DAY, unseen: 100 * DAY }, 'one that was archived before Squeaky saw it counts from now on')
  t.mock.timers.tick(DAY)
  assert.deepEqual(await dates(), { old: 60 * DAY, unseen: 100 * DAY })
  await dsh.workspaceRegistry.unarchiveSession('old')
  assert.deepEqual(await dates(), { unseen: 100 * DAY })
  await dsh.workspaceRegistry.archiveSession('old')
  assert.deepEqual(await dates(), { old: 101 * DAY, unseen: 100 * DAY })
})

test('a thread that somebody asked back counts from now on', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 * DAY })
  write(at('data', 'squeaky', 'archived.json'), { a: 1, b: 1 })
  const { projects, folders } = setup((dsh) => {
    dsh.project('a', '/work/a')
    dsh.thread('a', '/work/a', { archived: true })
    dsh.thread('b', '/work/a', { archived: true })
  })
  assert.equal((await folders())['/work/a'].archivedAt, 1)
  projects.renew(['a', 'gone'])
  assert.equal((await folders())['/work/a'].archivedAt, 100 * DAY)
  assert.deepEqual(read(at('data', 'squeaky', 'archived.json')), { a: 100 * DAY, b: 1 })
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
