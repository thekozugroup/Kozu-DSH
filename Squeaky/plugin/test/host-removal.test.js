import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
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
  await dsh.workspaceRegistry.archiveSession('a2')
  dsh.changes = []
  const { remove, restore } = engine.answers
  engine.answers.remove = async (params) => {
    assert.deepEqual(read(FILE()).map(({ done, title, uses }) => [done, title, uses[0].archived]), [[false, 'a', ['a1']]], 'each step is written down before it happens')
    assert.deepEqual([dsh.archived, await removal.shown(), removal.busy.get(work('a'))], [['a2', 'a1'], [], 'removing'])
    return remove(params)
  }
  engine.answers.restore = (params) => { assert.equal(removal.busy.get(work('a')), 'removing'); return restore(params) }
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
  const others = [{ create: { cwd: work('b') } }, { create: { workspaceId: 'p-b' } }, { sessionId: 'b1' }]
  dsh.tasks = [{ status: 'ended', target: { sessionId: 'a1' } }, ...others.map(target => ({ status: 'active', target }))]
  assert.deepEqual(codes(await removal.remove([item('a')])), [])
  delete dsh.services.schedule
  assert.deepEqual(codes(await removal.remove([item('b')])), [], 'this DSH has no automation')
})

test('a project without its folder stays in the list', async () => {
  const { dsh, engine, removal } = setup()
  rmSync(work('a'), { recursive: true })
  assert.deepEqual([codes(await removal.remove([item('a')])), engine.asked('remove'), dsh.changes, dsh.titles], [['missing'], [], [], ['a', 'b']])
})

test('all threads of a project go with it, also one that was at work in another folder', async () => {
  const { dsh, engine, removal } = setup((dsh) => {
    dsh.project('a', work('a'))
    dsh.thread('a1', work('a'))
    dsh.thread('away', work('b'))
    dsh.workspaceRegistry.get('p-a').sessionIds.push('away')
  })
  const { remove } = engine.answers
  engine.answers.remove = (params) => { assert.deepEqual(read(FILE())[0].uses[0].archived, ['a1', 'away']); return remove(params) }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), dsh.archived], [[], ['a1', 'away']])
  await removal.restore(ids(outcome))
  assert.deepEqual([dsh.archived, dsh.workspaceRegistry.get('p-a').sessionIds.toSorted()], [[], ['a1', 'away']])
})

test('a thread that starts to work in the last moment stops the removal', async () => {
  const { dsh, engine, removal } = setup()
  const { archiveAllSessions } = dsh.workspaceRegistry
  dsh.workspaceRegistry.archiveAllSessions = (id) => { dsh.active.add('a1'); return archiveAllSessions(id) }
  assert.deepEqual(codes(await removal.remove([item('a')])), ['working'])
  assert.deepEqual([engine.asked('remove'), dsh.archived, read(FILE())], [[], [], []])
  dsh.active.clear()
  dsh.workspaceRegistry.archiveAllSessions = async () => { throw new Error('odd') }
  assert.deepEqual((await removal.remove([item('a')])).failed.map(({ code, message }) => [code, message]), [['internal', 'odd']], 'any other reason is told as it is')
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

  // One of the threads starts to work in the last moment.
  const { archiveSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.archiveSession = (id) => { dsh.active.add(id); return archiveSession(id) }
  assert.deepEqual(codes(await removal.remove([item('a')])), ['working'])
  assert.deepEqual([existsSync(work('a')), folders(), dsh.archived, read(FILE())], [true, [work('a'), work('b')], [], []])
})

test('two at once: one of them is told that the other is at it', async () => {
  const { engine, removal } = setup()
  const both = await Promise.all([removal.remove([item('a')]), removal.remove([item('a')])])
  assert.deepEqual([both.flatMap(codes), both.flatMap(titles), engine.asked('remove').length], [['busy'], ['a'], 1])
  await assert.rejects(removal.tidy('unknown', 'clear'), { code: 'missing' })
})

test('two at once: what comes back only comes once', async () => {
  const { dsh, engine, removal } = setup()
  const done = ids(await removal.remove([item('a')]))
  const both = await Promise.all([removal.restore(done), removal.restore(done)])
  assert.deepEqual([both.flatMap(codes), both.flatMap(titles), engine.asked('restore').length], [['busy'], ['a'], 1])
  assert.deepEqual([dsh.titles, dsh.archived], [['a', 'b'], []])
})

test('one thread that is not there any more does not keep the others away', async () => {
  const { dsh, removal } = setup()
  const outcome = await removal.remove([item('a')])
  const { unarchiveSession } = dsh.workspaceRegistry
  dsh.workspaceRegistry.unarchiveSession = async (id) => { if (id === 'a1') throw new Error('unknown'); return unarchiveSession(id) }
  assert.deepEqual(codes(await removal.restore(ids(outcome))), [])
  assert.deepEqual([dsh.titles, dsh.archived, dsh.warnings], [['a', 'b'], ['a1'], ['cannot bring a thread back: unknown']])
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
  // As a copy, which is another folder for the computer.
  cpSync(at('trash', 'a'), work('a'), { recursive: true })
  rmSync(at('trash', 'a'), { recursive: true })
  await removal.returned()
  assert.deepEqual([dsh.titles, dsh.archived, await removal.shown()], [['a', 'b'], [], []])
})

test('somebody who was told to take it out of the Trash and empties it is not told so any more', async () => {
  const { engine, removal } = setup()
  const removed = ids(await removal.remove([item('a')]))
  engine.answers.restore = () => { throw refusal('refused', 'Operation not permitted') }
  await removal.restore(removed)
  assert.deepEqual((await removal.shown()).map(({ byHand, place }) => [byHand, place]), [[true, 'trash']])
  rmSync(at('trash', 'a'), { recursive: true })
  assert.deepEqual((await removal.shown()).map(({ byHand, place }) => [byHand, place]), [[false, 'gone']])
})

test('one that somebody put back in Finder without a word is back', async () => {
  const { dsh, removal } = setup()
  await removal.remove([item('a')])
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
  assert.equal((await removal.shown())[0].byHand, false)
  rmSync(at('trash', 'a'), { recursive: true })
  await removal.returned()
  assert.deepEqual([dsh.titles, (await removal.shown()).map(({ place }) => place)], [['b'], ['trash']], 'it can be another one, so somebody has to say so')
  assert.deepEqual(codes(await removal.restore(done)), [], 'somebody got it back in another way')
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
  const lost = shown.find(({ title }) => title === 'c')
  assert.deepEqual([lost.place, lost.server], ['hidden', null], 'nobody knows where it is, but somebody can put it back')
  assert.deepEqual(dsh.warnings, [])

  mkdirSync(work('c'))
  await next.returned()
  assert.deepEqual(dsh.titles, ['a'], 'this can be any folder')
  rmSync(work('c'), { recursive: true })
  const asked = engine.asked('restore').length
  assert.deepEqual([codes(await next.restore([lost.id])), engine.asked('restore').length], [['refused'], asked])
  renameSync(at('trash', 'c'), work('c'))
  await next.returned()
  assert.deepEqual([dsh.titles, dsh.archived], [['c', 'a'], ['b1']])
})

test('what became of a project whose disk is not connected is left open', async () => {
  const path = '/Volumes/Squeaky nowhere/a'
  const { dsh, make } = setup((dsh) => {
    dsh.project('a', path)
    dsh.thread('a1', path, { archived: true })
  })
  const entry = { id: '1', title: 'a', path, at: 1, uses: [{ id: 'p-a', title: 'a', folders: [path], threads: ['a1'], archived: ['a1'] }], trash: null, inode: null, bytes: 0, server: null, commit: null, by: 2 ** 22 + 1 }
  for (const done of [false, true]) {
    write(FILE(), [{ ...entry, done }])
    await make().recover()
    assert.deepEqual([read(FILE()).map(({ done }) => done), dsh.titles, dsh.archived, dsh.changes], [[done], ['a'], ['a1'], []])
  }
})

test('the next start does not touch a project that something happens with right now', async () => {
  const { dsh, engine, make } = setup()
  engine.answers.remove = () => new Promise(() => {})
  void make().remove([item('a')])
  await settle()
  const next = make()
  next.busy.set(work('a'), 'clearing')
  await next.recover()
  assert.deepEqual([read(FILE()).length, dsh.archived], [1, ['a1', 'a2']])
  next.busy.clear()
  await next.recover()
  assert.deepEqual([read(FILE()).length, dsh.archived], [0, []])
})

test('an engine that ended before it could answer is asked once it is back', async () => {
  const { dsh, engine, removal } = setup()
  const { remove } = engine.answers
  let result, back
  engine.answers.remove = (params) => { result = remove(params); back = performance.now() + 100; throw refusal('core_unavailable') }
  engine.answers.outcome = () => { if (performance.now() < back) throw refusal('core_unavailable'); return result }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), titles(outcome), outcome.bytes, dsh.titles], [[], ['a'], 100, ['b']])
  assert.deepEqual([...new Set(engine.asked('outcome').map(({ receipt }) => receipt))], ids(outcome))
  assert.deepEqual((await removal.shown()).map(({ place }) => place), ['trash'])
})

test('nobody waits for ever for an engine that does not come back', async () => {
  const { dsh, engine, removal } = setup()
  const { remove } = engine.answers
  engine.answers.remove = (params) => { remove(params); throw refusal('core_unavailable') }
  engine.answers.outcome = () => { throw refusal('core_unavailable') }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), titles(outcome), outcome.bytes, outcome.freed, outcome.kept, dsh.titles], [[], ['a'], 0, 0, [], ['b']])
  assert.deepEqual([engine.asked('outcome').length, (await removal.shown()).map(({ place }) => place)], [30, ['hidden']])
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

test('what somebody changes while the first of several projects goes counts for the others', async () => {
  const { dsh, engine, removal } = setup()
  mkdirSync(work('c'))
  dsh.project('c', work('c'))
  const { workspaceRegistry: registry } = dsh
  const { remove } = engine.answers
  engine.answers.remove = async (params) => {
    if (params.path === work('a')) {
      await registry.environments.setResources('e-b', [{ kind: 'dir', path: work('b') }, { kind: 'dir', path: work('b2') }])
      dsh.thread('b3', work('b2'))
      dsh.thread('b4', work('b'))
      await registry.delete('p-c')
    }
    return remove(params)
  }
  const outcome = await removal.remove([item('a'), item('b'), item('c')])
  assert.deepEqual([titles(outcome), outcome.failed.map(({ title, code }) => [title, code])], [['a', 'b'], [['c', 'missing']]])
  assert.deepEqual([dsh.titles, dsh.archived], [['b'], ['a1', 'a2', 'b1', 'b4']], 'it has another folder now, and a thread that works there')
  assert.deepEqual([registry.environments.require('e-b').resources, removal.busy.size], [[{ kind: 'dir', path: work('b2') }], 0])
})

test('without the engine no thread is archived', async () => {
  const { dsh, engine, removal } = setup()
  engine.answers.about = () => { throw refusal('core_unavailable') }
  assert.deepEqual(codes(await removal.remove([item('a'), item('b')])), ['core_unavailable', 'core_unavailable'])
  assert.deepEqual([dsh.changes, engine.asked('remove'), existsSync(FILE())], [[], [], false])
})

test('a project that DSH could not forget is forgotten at the next start', async () => {
  const { dsh, removal, make } = setup((dsh) => {
    dsh.project('both', work('b'), work('a'))
    dsh.project('a', work('a'))
    dsh.thread('a1', work('a'))
  })
  const { delete: forget, environments } = dsh.workspaceRegistry
  const { setResources } = environments
  const folders = () => environments.require('e-both').resources.map(({ path }) => path)
  dsh.workspaceRegistry.delete = environments.setResources = async () => { throw new Error('not now') }
  const outcome = await removal.remove([item('a')])
  assert.deepEqual([codes(outcome), dsh.titles, dsh.warnings.length], [[], ['a', 'both'], 2])
  dsh.workspaceRegistry.delete = forget
  await make().recover()
  assert.deepEqual([dsh.titles, folders()], [['both'], [work('b'), work('a')]])
  environments.setResources = setResources
  const again = make()
  renameSync(at('trash', 'a'), work('a'))
  await again.returned()
  assert.deepEqual([dsh.titles, folders()], [['a', 'both'], [work('b'), work('a')]], 'one that comes back before that is not in there twice')
  dsh.workspaceRegistry.delete = environments.setResources = async () => { throw new Error('not now') }
  assert.deepEqual(codes(await again.remove([item('a')])), [])
  dsh.workspaceRegistry.delete = forget
  environments.setResources = setResources
  // Somebody uses one of the two for something else by now.
  await setResources('e-a', [{ kind: 'dir', path: work('c') }])
  await make().recover()
  assert.deepEqual([dsh.titles, folders(), dsh.warnings.length], [['a', 'both'], [work('b')], 5])
  await dsh.workspaceRegistry.delete('p-a')
  // Somebody got it from the server again. That is another project.
  mkdirSync(work('a'))
  dsh.project('a', work('a'))
  await make().recover()
  assert.deepEqual(dsh.titles, ['a', 'both'])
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
  // A Mac has at least the disk that it was started from.
  const disks = process.platform === 'darwin' ? readdirSync('/Volumes') : []
  assert.deepEqual(await Promise.all(disks.map(name => missingDisk(`/Volumes/${name}/a`))), disks.map(() => null))
  const entry = { done: true, title: 'x', at: 1, uses: [], inode: null, bytes: 0, server: null, commit: null }
  write(FILE(), [
    { ...entry, id: 'away', path: '/Volumes/Squeaky nowhere/a', trash: '/Volumes/Squeaky nowhere/.Trashes/a' },
    // Stands for a Trash that macOS does not let us see.
    { ...entry, id: 'closed', path: work('x'), trash: `/${'x'.repeat(300)}` },
    { ...entry, id: 'replaced', path: work('x'), trash: write(at('file'), 'x') + '/x' },
  ])
  assert.deepEqual((await removal.shown()).map(({ place, disk }) => [place, disk]), [['away', 'Squeaky nowhere'], ['trash', null], ['gone', null]])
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

test('nothing is cleared while a thread works', async () => {
  const { dsh, engine, removal } = setup()
  dsh.active.add('a1')
  for (const method of ['clear', 'discard']) await assert.rejects(removal.tidy(item('a').id, method), { code: 'working' })
  assert.deepEqual([engine.asked('clear'), engine.asked('discard'), removal.busy.size], [[], [], 0])
})

test('caches and throwaway files are cleared one project at a time, and it is looked at again', async () => {
  const { engine, checks, removal } = setup()
  const { id } = item('a')
  const { clear } = engine.answers
  checks.found(report(work('a')))
  checks.note(work('a'), refusal('busy', 'node'))
  let end
  engine.answers.clear = () => new Promise((resolve) => { end = () => { resolve(clear) } })
  const clearing = removal.tidy(id, 'clear')
  await settle()
  await assert.rejects(removal.tidy(id, 'discard', ['x']), { code: 'busy' })
  end()
  assert.equal((await clearing).bytes, 9)
  assert.equal(checks.problem(work('a')), undefined, 'what went wrong before does not count any more')
  engine.answers.clear = clear
  await removal.tidy(id, 'discard', ['tmp_x.py'])
  await settle()
  assert.deepEqual([engine.asked('clear'), engine.asked('discard')], [[{ path: work('a') }], [{ path: work('a'), names: ['tmp_x.py'] }]])
  assert.deepEqual(engine.asked('check').map(({ quick }) => quick), [false, true])
  await removal.tidy(item('b').id, 'clear')
  await settle()
  assert.deepEqual([engine.asked('clear').length, engine.asked('check').length], [2, 2], 'nobody asked yet whether this one is backed up')
})
