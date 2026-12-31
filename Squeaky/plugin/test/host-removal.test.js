import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { test } from 'node:test'
import { at, read, settle, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { Checks } = await import('../lib/checks.js')
const { hash, Projects } = await import('../lib/projects.js')
const { Removal } = await import('../lib/removal.js')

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

test('a project goes to the Trash with its threads archived, and comes back as it was', async () => {
  const { dsh, engine, removal } = setup()
  dsh.workspaceRegistry.archiveSession('a2')
  dsh.changes = []
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), outcome.done.length, outcome.bytes], [[], 1, 105])
  assert.deepEqual(engine.asked('remove'), [{ path: work('a'), seen: 'seen' }])
  assert.deepEqual([dsh.titles, dsh.archived, existsSync(work('a'))], [['b'], ['a2', 'a1'], false])
  assert.deepEqual(dsh.changes, ['archiveAll p-a', 'delete p-a'], 'DSH refuses while a thread works, so that comes first')

  const [entry] = await removal.shown()
  assert.deepEqual(entry, { id: outcome.done[0], title: 'a', path: work('a'), at: 77, bytes: 100, server: { host: 'github.com', project: 'github.com/alex/a', branch: 'main' }, commit: 'c1', byHand: false, place: 'trash' })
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
  const { done } = await removal.remove([item('a')])
  const folders = () => dsh.workspaceRegistry.environments.require('e-both').resources.map(({ path }) => path)
  assert.deepEqual([dsh.titles, folders(), dsh.archived], [['both'], [work('b')], ['a1']])
  await removal.restore(done)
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
  const { done } = await removal.remove([item('a'), item('b')])
  const { restore } = engine.answers
  engine.answers.restore = (params) => { if (params.to === work('a')) throw refusal('refused', 'Operation not permitted'); return restore(params) }
  const outcome = await removal.restore(done)
  assert.deepEqual([outcome.done, outcome.failed.map(({ title, code }) => [title, code])], [[done[1]], [['a', 'refused']]])
  assert.deepEqual((await removal.shown()).map(({ title, byHand, place }) => [title, byHand, place]), [['a', true, 'trash']])
  await removal.returned()
  assert.deepEqual(dsh.titles, ['b'], 'it is still in the Trash')
  renameSync(at('trash', 'a'), work('a'))
  await removal.returned()
  assert.deepEqual([dsh.titles, dsh.archived, await removal.shown()], [['a', 'b'], [], []])
})

test('a folder that appears in the old place is not taken for the project unless somebody asked for it back', async () => {
  const { dsh, removal } = setup()
  const { done } = await removal.remove([item('a')])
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
  const { done: [id] } = await removal.remove([item('a')])
  rmSync(at('trash', 'a'), { recursive: true })
  assert.deepEqual((await removal.shown()).map(({ place }) => place), ['gone'])
  await removal.dismiss(id)
  assert.deepEqual([await removal.shown(), codes(await removal.restore([id]))], [[], ['missing']])
})

test('another folder that has the name in the Trash by now is not brought back instead', async () => {
  const { dsh, engine, removal } = setup()
  const { done } = await removal.remove([item('a')])
  // Made before the other one goes, which could get its number otherwise.
  mkdirSync(at('trash', 'new'))
  rmSync(at('trash', 'a'), { recursive: true })
  renameSync(at('trash', 'new'), at('trash', 'a'))
  assert.deepEqual((await removal.shown()).map(({ place }) => place), ['gone'])
  mkdirSync(work('a'))
  assert.deepEqual([codes(await removal.restore(done)), dsh.titles, existsSync(at('trash', 'a'))], [[], ['a', 'b'], true], 'the project was put back by hand')
  await removal.restore((await removal.remove([item('b')])).done)
  assert.deepEqual(engine.asked('restore').map(({ from, inode }) => [from, typeof inode]), [[at('trash', 'b'), 'string']], 'the engine compares it once more')
})

test('a Host that ended halfway is finished or undone at the next start', async () => {
  const { dsh, engine, removal, make } = setup()
  // It ends at the worst moments: after the folder is gone, and before.
  const never = new Promise(() => {})
  const { remove } = engine.answers
  engine.answers.remove = (params) => { if (params.path === work('b')) remove(params); return never }
  void removal.remove([item('b')])
  void make().remove([item('a')])
  await settle()
  assert.deepEqual([dsh.titles, dsh.archived.sort(), read(FILE()).map(({ done }) => done)], [['a', 'b'], ['a1', 'a2', 'b1'], [false, false]])

  const entries = read(FILE())
  write(FILE(), entries.map(entry => ({ ...entry, by: process.ppid })))
  await make().recover()
  assert.deepEqual(dsh.titles, ['a', 'b'], 'another DSH that still runs may be at it')

  write(FILE(), entries.map(entry => ({ ...entry, by: 2 ** 22 + 1 })))
  const next = make()
  await next.recover()
  assert.deepEqual([dsh.titles, dsh.archived], [['a'], ['b1']], 'the one that is still there has its threads back')
  assert.deepEqual((await next.shown()).map(({ title, place }) => [title, place]), [['b', 'hidden']], 'and the other can be put back by hand')
})

test('caches and throwaway files are cleared one project at a time, and it is looked at again', async () => {
  const { engine, removal } = setup()
  const { id } = item('a')
  const { clear } = engine.answers
  let end
  engine.answers.clear = () => new Promise((resolve) => { end = () => { resolve(clear) } })
  const clearing = removal.tidy(id, 'clear')
  await settle()
  await assert.rejects(removal.tidy(id, 'discard', ['x']), { code: 'busy' })
  end()
  assert.equal((await clearing).bytes, 9)
  await removal.tidy(id, 'discard', ['tmp_x.py'])
  await settle()
  assert.deepEqual([engine.asked('clear'), engine.asked('discard')], [[{ path: work('a') }], [{ path: work('a'), names: ['tmp_x.py'] }]])
  assert.deepEqual(engine.asked('check').map(({ quick }) => quick), [false, true])
})
