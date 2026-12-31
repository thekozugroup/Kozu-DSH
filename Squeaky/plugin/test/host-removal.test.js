import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { test } from 'node:test'
import { at, read, settle, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { Checks } = await import('../lib/checks.js')
const { hash, Projects } = await import('../lib/projects.js')
const { missingDisk, Removal } = await import('../lib/removal.js')
const { bootedAt } = await import('../lib/store.js')

const work = name => at('work', name)
const FILE = () => at('data', 'squeaky', 'removed.json')
/** A DSH with the projects `a` and `b`, whose folders are on the disk, and the threads a1, a2 and b1. */
function setup(fill) {
  const dsh = new Dsh()
  for (const name of ['b', 'a']) {
    write(work(`${name}/README.md`), name)
    if (fill === undefined) dsh.project(name, work(name))
  }
  if (fill === undefined) for (const id of ['a1', 'a2', 'b1']) dsh.thread(id, work(id[0]))
  else fill(dsh)
  const { engine } = dsh
  mkdirSync(at('trash'), { recursive: true })
  engine.answers.remove = ({ path }) => {
    const trash = at('trash', basename(path))
    renameSync(path, trash)
    return { trash, inode: String(statSync(trash).ino), freed: 5, trashed: 100, at: 77, report: report(path) }
  }
  engine.answers.restore = ({ from, to }) => { renameSync(from, to); return null }
  const folder = at('data', 'squeaky')
  const about = async path => ({ path })
  const projects = new Projects(dsh.ctx, folder)
  const checks = new Checks({ core: engine, folder, about })
  const make = () => new Removal(dsh.ctx, { core: engine, projects, checks, folder, about, log: (text) => { dsh.warnings.push(text) } })
  return { dsh, engine, projects, checks, removal: make(), make }
}
const item = name => ({ id: hash(work(name), 12), seen: 'seen' })
const codes = ({ failed }) => failed.map(({ code }) => code)
const ids = ({ done }) => done.map(({ id }) => id)
const titles = ({ done }) => done.map(({ title }) => title)

test('a project goes to the Trash with its threads archived, and comes back as it was', async () => {
  const { dsh, engine, removal } = setup()
  dsh.workspaceRegistry.archiveSession('a2')
  dsh.changes = []
  const { remove } = engine.answers
  engine.answers.remove = (params) => {
    assert.deepEqual(read(FILE()).map(({ done, title, uses }) => [done, title, uses[0].archived]), [[false, 'a', ['a1']]], 'each step is written down before it happens')
    assert.deepEqual(dsh.archived, ['a2', 'a1'])
    return remove(params)
  }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([outcome.failed, titles(outcome), outcome.bytes, outcome.freed, outcome.kept], [[], ['a'], 100, 5, []])
  assert.deepEqual(engine.asked('remove'), [{ path: work('a'), seen: 'seen', receipt: outcome.done[0].id }])
  assert.deepEqual([dsh.titles, dsh.archived, existsSync(work('a'))], [['b'], ['a2', 'a1'], false])
  assert.deepEqual(dsh.changes, ['archiveAll p-a', 'delete p-a'], 'DSH refuses while a thread works, so that comes first')

  const [entry] = await removal.shown()
  assert.deepEqual(entry, { id: outcome.done[0].id, title: 'a', path: work('a'), at: 77, bytes: 100, server: { host: 'github.com', project: 'alex/a', branch: 'main', address: 'https://github.com/alex/a.git' }, commit: 'c1', byHand: false, place: 'trash', disk: null })
  assert.deepEqual(codes(await removal.restore([entry.id])), [])
  assert.deepEqual([existsSync(work('a/README.md')), dsh.titles, dsh.archived], [true, ['a', 'b'], ['a2']], 'one that was archived before stays so')
  assert.deepEqual(dsh.workspaceRegistry.get('p-a').sessionIds, ['a1', 'a2'])
  assert.deepEqual([await removal.shown(), removal.busy.size], [[], 0])
})

test('nothing changes in DSH when the engine finds that the project has to stay', async () => {
  const { dsh, engine, checks, removal } = setup()
  engine.answers.remove = () => { throw refusal('not_backed_up', 'changed') }
  const outcome = await removal.remove([item('a'), item('b')])
  assert.deepEqual([outcome.done, codes(outcome)], [[], ['not_backed_up', 'not_backed_up']])
  assert.deepEqual([dsh.titles, dsh.archived, await removal.shown(), read(FILE())], [['a', 'b'], [], [], []])
  assert.equal(checks.problem(work('a')).code, 'not_backed_up', 'the list says why')
})

test('one that fails does not keep the others', async () => {
  const { dsh, engine, removal } = setup()
  const { remove } = engine.answers
  engine.answers.remove = (params) => { if (params.path === work('a')) throw refusal('busy', 'Xcode'); return remove(params) }
  const outcome = await removal.remove([item('a'), { id: 'unknown', seen: '' }, item('b')])
  assert.deepEqual([outcome.done.length, outcome.failed.map(({ title, code }) => [title, code])], [1, [['', 'missing'], ['a', 'busy']]])
  assert.deepEqual([dsh.titles, dsh.archived], [['a'], ['b1']])
})

test('a project whose thread works, or that a task needs, is not touched', async () => {
  const { dsh, engine, removal } = setup()
  dsh.active.add('a2')
  assert.deepEqual(codes(await removal.remove([item('a')])), ['working'])
  dsh.active.clear()
  for (const target of [{ sessionId: 'a1' }, { create: { workspaceId: 'p-a' } }, { create: { cwd: work('a/src') } }]) {
    dsh.tasks = [{ status: 'active', target }]
    assert.deepEqual(codes(await removal.remove([item('a')])), ['scheduled'])
  }
  assert.deepEqual([engine.asked('remove'), dsh.changes], [[], []])
  dsh.tasks = [{ status: 'ended', target: { sessionId: 'a1' } }, { status: 'active', target: { create: { cwd: work('b') } } }]
  assert.deepEqual(codes(await removal.remove([item('a')])), [])
})

test('a thread that starts to work in the last moment stops the removal', async () => {
  const { dsh, engine, removal } = setup()
  const { archiveAllSessions } = dsh.workspaceRegistry
  dsh.workspaceRegistry.archiveAllSessions = (id) => { dsh.active.add('a1'); return archiveAllSessions(id) }
  assert.deepEqual(codes(await removal.remove([item('a')])), ['working'])
  assert.deepEqual([engine.asked('remove'), dsh.archived, read(FILE())], [[], [], []])
})

test('a project with another folder keeps that one, and its threads there', async () => {
  const { dsh, removal } = setup((dsh) => {
    dsh.project('both', work('a'), work('b'))
    dsh.thread('a1', work('a'))
    dsh.thread('b1', work('b'))
    dsh.workspaceRegistry.get('p-both').sessionIds.push('b1')
  })
  const outcome = await removal.remove([item('a')])
  const folders = () => dsh.workspaceRegistry.environments.require('e-both').resources.map(({ path }) => path)
  assert.deepEqual([dsh.titles, folders(), dsh.archived], [['both'], [work('b')], ['a1']])
  await removal.restore(ids(outcome))
  assert.deepEqual([dsh.titles, folders(), dsh.archived], [['both'], [work('a'), work('b')], []], 'and in the order they had')
})

test('two at once: the second is told that the first is at it', async () => {
  const { removal } = setup()
  const [first, second] = await Promise.all([removal.remove([item('a')]), removal.remove([item('a')])])
  assert.deepEqual([codes(first), codes(second)], [[], ['busy']])
  await assert.rejects(removal.tidy('unknown', 'clear'), { code: 'missing' })
})

test('when only the person may take it out of the Trash, the rest follows by itself', async () => {
  const { dsh, engine, removal } = setup()
  const removed = ids(await removal.remove([item('a'), item('b')]))
  const { restore } = engine.answers
  engine.answers.restore = (params) => { if (params.to === work('a')) throw refusal('refused', 'Operation not permitted'); return restore(params) }
  const outcome = await removal.restore(removed)
  assert.deepEqual([titles(outcome), outcome.failed.map(({ title, code }) => [title, code])], [['b'], [['a', 'refused']]])
  assert.deepEqual((await removal.shown()).map(({ title, byHand, place }) => [title, byHand, place]), [['a', true, 'trash']])
  await removal.returned()
  assert.deepEqual(dsh.titles, ['b'], 'it is still in the Trash')
  renameSync(at('trash', 'a'), work('a'))
  await removal.returned()
  assert.deepEqual([dsh.titles, dsh.archived, await removal.shown()], [['a', 'b'], [], []])
})

test('a folder that appears in the old place is not taken for the project unless somebody asked for it back', async () => {
  const { dsh, removal } = setup()
  const done = ids(await removal.remove([item('a')]))
  mkdirSync(work('a'))
  await removal.returned()
  assert.deepEqual(dsh.titles, ['b'])
  assert.deepEqual(codes(await removal.restore(done)), ['exists'], 'and the one in the Trash does not replace it')
  rmSync(at('trash', 'a'), { recursive: true })
  assert.deepEqual(codes(await removal.restore(done)), [], 'somebody moved it back in Finder')
  assert.deepEqual(dsh.titles, ['a', 'b'])
})

test('the list says when the Trash was emptied', async () => {
  const { removal } = setup()
  const [id] = ids(await removal.remove([item('a')]))
  rmSync(at('trash', 'a'), { recursive: true })
  assert.deepEqual((await removal.shown()).map(({ place }) => place), ['gone'])
  await removal.dismiss(id)
  assert.deepEqual([await removal.shown(), codes(await removal.restore([id]))], [[], ['missing']])
})

test('another folder that has the name in the Trash by now is not brought back instead', async () => {
  const { dsh, engine, removal } = setup()
  const done = ids(await removal.remove([item('a')]))
  // Made before the other one goes, which could get its number otherwise.
  mkdirSync(at('trash', 'new'))
  rmSync(at('trash', 'a'), { recursive: true })
  renameSync(at('trash', 'new'), at('trash', 'a'))
  assert.deepEqual((await removal.shown()).map(({ place }) => place), ['gone'])
  mkdirSync(work('a'))
  assert.deepEqual([codes(await removal.restore(done)), dsh.titles, existsSync(at('trash', 'a'))], [[], ['a', 'b'], true], 'the project was put back by hand')
  await removal.restore(ids(await removal.remove([item('b')])))
  assert.deepEqual(engine.asked('restore').map(({ from, inode }) => [from, typeof inode]), [[at('trash', 'b'), 'string']], 'the engine compares it once more')
})

test('a Host that ended halfway is finished or undone at the next start', async () => {
  const { dsh, engine, make } = setup((dsh) => {
    for (const name of ['c', 'b', 'a']) {
      write(work(`${name}/README.md`), name)
      dsh.project(name, work(name))
      dsh.thread(`${name}1`, work(name))
    }
  })
  // It ends at the worst moments: after the folder is gone, and before.
  const never = new Promise(() => {})
  const { remove } = engine.answers
  engine.answers.remove = (params) => { if (params.path === work('b')) remove(params); return never }
  for (const name of ['b', 'c', 'a']) { void make().remove([item(name)]); await settle() }
  assert.deepEqual([dsh.titles, dsh.archived, read(FILE()).map(({ done }) => done)], [['a', 'b', 'c'], ['b1', 'c1', 'a1'], [false, false, false]])
  const entries = read(FILE())
  write(FILE(), entries.map(entry => ({ ...entry, by: process.ppid })))
  await make().recover()
  assert.deepEqual([dsh.titles, dsh.archived], [['a', 'b', 'c'], ['b1', 'c1', 'a1']], 'another DSH that still runs may be at it')

  // One is from before the computer was started again, and another program has the number of its DSH now.
  write(FILE(), entries.map(entry => entry.title === 'a' ? { ...entry, by: process.ppid, at: bootedAt() - 1000 } : { ...entry, by: 2 ** 22 + 1 }))
  engine.answers.outcome = ({ receipt }) => receipt === entries.find(({ title }) => title === 'b').id ? { trash: at('trash', 'b'), inode: '1', trashed: 50, at: 88, report: report(work('b')) } : null
  const next = make()
  const recovered = next.recover()
  // The engine of the last DSH was not done with this one.
  await settle()
  remove({ path: work('c') })
  await recovered
  assert.deepEqual([dsh.titles, dsh.archived], [['a'], ['b1', 'c1']], 'the one that is still there has its threads back')
  const shown = await next.shown()
  assert.deepEqual(shown.map(({ title, bytes, commit }) => [title, bytes, commit]).sort(), [['b', 50, 'c1'], ['c', 0, null]])
  assert.equal(shown.find(({ title }) => title === 'c').place, 'hidden', 'nobody knows where it is, but somebody can put it back')
  assert.deepEqual(dsh.warnings, [])
})

test('an engine that ended before it could answer is asked once it is back', async () => {
  const { dsh, engine, removal } = setup()
  const { remove } = engine.answers
  let result, tries = 0
  engine.answers.remove = (params) => { result = remove(params); throw refusal('core_unavailable') }
  engine.answers.outcome = () => { if (tries++ === 0) throw refusal('core_unavailable'); return result }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), titles(outcome), outcome.bytes, dsh.titles], [[], ['a'], 100, ['b']])
  assert.deepEqual(engine.asked('outcome'), [{ receipt: outcome.done[0].id }, { receipt: outcome.done[0].id }])
  assert.deepEqual((await removal.shown()).map(({ place }) => place), ['trash'])
})

test('when DSH is closed in the middle, the next start finishes', async () => {
  const { dsh, engine, removal, make } = setup()
  const { remove } = engine.answers
  let result
  engine.answers.remove = (params) => { result = remove(params); engine.stopped = true; throw refusal('core_unavailable') }
  assert.deepEqual(codes(await removal.remove([item('a')])), ['core_unavailable'])
  assert.deepEqual([read(FILE()).map(({ done }) => done), dsh.titles], [[false], ['a', 'b']])
  engine.stopped = false
  engine.answers.outcome = () => result
  await make().recover()
  assert.deepEqual([read(FILE()).map(({ done, trash }) => [done, trash]), dsh.titles], [[[true, at('trash', 'a')]], ['b']])
})

test('a thread that was started meanwhile goes and comes with its project', async () => {
  const { dsh, engine, removal } = setup()
  const { remove } = engine.answers
  engine.answers.remove = (params) => { dsh.thread('a3', work('a')); return remove(params) }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), dsh.titles, dsh.archived], [[], ['b'], ['a1', 'a2', 'a3']])
  await removal.restore(ids(outcome))
  assert.deepEqual([dsh.workspaceRegistry.get('p-a').sessionIds.toSorted(), dsh.archived], [['a1', 'a2', 'a3'], []])
})

test('a project that DSH could not forget is forgotten at the next start', async () => {
  const { dsh, removal, make } = setup()
  const { delete: forget } = dsh.workspaceRegistry
  dsh.workspaceRegistry.delete = async () => { throw new Error('not now') }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), dsh.titles, dsh.warnings.length], [[], ['a', 'b'], 1])
  dsh.workspaceRegistry.delete = forget
  await make().recover()
  assert.deepEqual(dsh.titles, ['b'])
  // Somebody got it from the server again. That is another project.
  mkdirSync(work('a'))
  dsh.project('a', work('a'))
  await make().recover()
  assert.deepEqual(dsh.titles, ['a', 'b'])
})

test('nothing is touched when it cannot be written down first', async () => {
  const { dsh, engine, removal } = setup()
  squeakyTest.full = true
  assert.deepEqual(codes(await removal.remove([item('a')])), ['disk_full'])
  assert.deepEqual([engine.asked('remove'), dsh.changes], [[], []])
  squeakyTest.full = false
  // One that is in the Trash already is there, whether that can be noted or not.
  const { remove } = engine.answers
  engine.answers.remove = (params) => { squeakyTest.full = true; return remove(params) }
  assert.deepEqual([codes(await removal.remove([item('a')])), dsh.titles, dsh.warnings.length], [[], ['b'], 1])
})

test('the latest fifty are remembered', async () => {
  const { removal } = setup()
  write(FILE(), Array.from({ length: 50 }, (_, index) => ({ id: `${index}`, done: true, title: `${index}`, path: work(`${index}`), at: index, uses: [], trash: null, inode: null, bytes: 0, server: null, commit: null })))
  await removal.remove([item('a')])
  const all = (await removal.shown()).map(({ title }) => title)
  assert.deepEqual([all.length, all[0], all.at(-1)], [50, 'a', '48'])
})

test('a disk that is not connected is no empty Trash', async () => {
  const { removal } = setup()
  assert.deepEqual(await Promise.all(['/Volumes/Squeaky nowhere/a', '/media/alex/Squeaky nowhere/a', work('a')].map(missingDisk)), ['Squeaky nowhere', 'Squeaky nowhere', null])
  const entry = { done: true, title: 'x', at: 1, uses: [], inode: null, bytes: 0, server: null, commit: null }
  write(FILE(), [
    { ...entry, id: 'away', path: '/Volumes/Squeaky nowhere/a', trash: '/Volumes/Squeaky nowhere/.Trashes/a' },
    // Stands for a Trash that macOS does not let us see.
    { ...entry, id: 'closed', path: work('x'), trash: `/${'x'.repeat(300)}` },
  ])
  assert.deepEqual((await removal.shown()).map(({ place, disk }) => [place, disk]), [['away', 'Squeaky nowhere'], ['trash', null]])
})

test('nothing comes back while Squeaky is at work there', async () => {
  const { removal } = setup()
  const removed = ids(await removal.remove([item('a')]))
  removal.busy.set(work('a'), 'clearing')
  assert.deepEqual(codes(await removal.restore(removed)), ['busy'])
})

test('the threads of a project in the Trash are needed, until it was emptied', async () => {
  const { removal } = setup()
  await removal.remove([item('a')])
  assert.deepEqual((await removal.threads()).toSorted(), ['a1', 'a2'])
  rmSync(at('trash', 'a'), { recursive: true })
  assert.deepEqual(await removal.threads(), [])
})

test('what comes back does not go again with the next cleanup', async () => {
  const { dsh, projects, removal } = setup()
  for (const id of ['a1', 'a2']) await dsh.workspaceRegistry.archiveSession(id)
  await projects.known()
  const old = Date.now() - 86_400_000
  write(at('data', 'squeaky', 'archived.json'), { threads: { a1: old, a2: old }, folders: {} })
  const removed = ids(await removal.remove([item('a')]))
  await removal.restore(removed)
  const { folders } = await projects.known()
  assert.deepEqual([dsh.archived, folders.find(({ title }) => title === 'a').archivedAt > old], [['a1', 'a2'], true])
})

test('caches and throwaway files are cleared one project at a time, and it is looked at again', async () => {
  const { engine, checks, removal } = setup()
  const { id } = item('a')
  const { clear } = engine.answers
  checks.found(report(work('a')))
  let end
  engine.answers.clear = () => new Promise((resolve) => { end = () => { resolve(clear) } })
  const clearing = removal.tidy(id, 'clear')
  await settle()
  await assert.rejects(removal.tidy(id, 'discard', ['x']), { code: 'busy' })
  end()
  assert.equal((await clearing).bytes, 9)
  engine.answers.clear = clear
  await removal.tidy(id, 'discard', ['tmp_x.py'])
  await settle()
  assert.deepEqual([engine.asked('clear'), engine.asked('discard')], [[{ path: work('a') }], [{ path: work('a'), names: ['tmp_x.py'] }]])
  assert.deepEqual(engine.asked('check').map(({ quick }) => quick), [false, true])
  await removal.tidy(item('b').id, 'clear')
  await settle()
  assert.deepEqual([engine.asked('clear').length, engine.asked('check').length], [2, 2], 'nobody asked yet whether this one is backed up')
})
