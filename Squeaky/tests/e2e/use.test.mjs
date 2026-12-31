/** A day of normal use in a real DeepSeek Harness. The tests build on each other. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { Lab, until } from './lab.mjs'

const DAY = 86_400_000
const MAC = process.platform === 'darwin'

/** @type {Lab} */
let lab
/** What is made along the way. */
const made = {}
before(async () => {
  lab = await Lab.open({ scrubMode: true, scripts: true })
  await lab.sample('solar-tracker', { files: { 'package.json': '{}\n' } })
  await lab.write('solar-tracker', { '.env': 'KEY=1\n', 'node_modules/sun/package.json': '{}\n', 'node_modules/sun/index.js': 200_000 })
  await lab.sample('recipe-box', { files: { 'package.json': '{}\n' } })
  await lab.write('recipe-box', { 'README.md': '# Recipes\n', 'src/soup.js': '1\n', 'tmp_squeaky_lab.py': 'print(1)\n', '.next/BUILD_ID': '1', '.next/cache/page': 100_000 })
  await lab.sample('landing-page', { pushed: false })
  await lab.write('scans', { 'letter.pdf': 1000 })
  await lab.start()
  for (const name of ['solar-tracker', 'recipe-box', 'landing-page', 'scans']) made[name] = await lab.thread(name, `Work on ${name}`)
})
after(() => lab?.close())

const at = (...parts) => join(lab.projects, ...parts)
const refuses = code => (error) => { assert.equal(error.code, code, error.message); return true }

test('the list tells what is on the server and what is only here', async () => {
  const { projects, ...view } = await lab.view()
  assert.deepEqual(projects.map(({ title, report }) => [title, report.state]).sort(), [
    ['landing-page', 'notBackedUp'], ['recipe-box', 'notBackedUp'], ['scans', 'noGit'], ['solar-tracker', 'backedUp'],
  ])
  assert.deepEqual({ mac: view.mac, git: view.git, stopped: view.stopped, removed: view.removed }, { mac: MAC, git: true, stopped: null, removed: [] })
  const { report, threads } = projects.find(({ title }) => title === 'solar-tracker')
  assert.deepEqual(threads, [made['solar-tracker'].id])
  assert.deepEqual([report.server.host, report.server.project, report.server.match, report.push.id], ['github.com', 'alex/solar-tracker', 'same', report.commit.id])
  assert.deepEqual([report.private.map(({ path }) => path), report.onlyHereCount, report.caches.map(({ path }) => path)], [['.env'], 0, ['node_modules']])
  const reasons = title => Object.fromEntries(projects.find(project => project.title === title).report.reasons.map(({ kind, count }) => [kind, count]))
  assert.deepEqual(reasons('recipe-box'), { changed: 1, untracked: 2 })
  assert.deepEqual(reasons('landing-page'), { noServer: 1 })
})

test('pushing the rest is noticed after the next turn', async () => {
  await lab.publish('landing-page')
  await made['landing-page'].say('Is it there?')
  await until('the new state', async () => (await lab.project('landing-page')).report.state === 'backedUp')
})

test('a thread has a folder of its own for temporary files', async () => {
  const thread = made['solar-tracker']
  const [, folder] = /The command answered: (\S+)/.exec(await thread.say('RUN echo "$DSH_SQUEAKY_SCRATCH"'))
  assert.match(folder, /\/squeaky-[0-9a-f]{6}\/[0-9a-f]{12}$/)
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  assert.equal(await thread.say(`KNOWS ${basename(folder)}`), 'known')
  assert.match(await thread.say(`RUN echo notes > "${folder}/notes.txt" && echo written`), /written/)
  assert.equal(await readFile(join(folder, 'notes.txt'), 'utf8'), 'notes\n')
  made.folder = folder
  const [, other] = /The command answered: (\S+)/.exec(await made.scans.say('RUN echo "$DSH_SQUEAKY_SCRATCH"'))
  assert.notEqual(other, folder)
  assert.equal(dirname(other), dirname(folder))
})

test('that folder goes with the thread, and comes back with it', async () => {
  const thread = made['solar-tracker']
  await lab.archive(thread)
  assert.ok(existsSync(made.folder), 'somebody may have archived it by mistake')
  assert.deepEqual(await lab.ask('temporary.clear').then(({ count }) => count >= 1), true)
  assert.ok(!existsSync(made.folder))
  await lab.archive(thread, false)
  assert.match(await thread.say(`RUN echo again > "${made.folder}/notes.txt" && echo written`), /written/)
})

test('caches go for good, a test script goes to the Trash', async () => {
  const { id, report } = await lab.project('recipe-box')
  assert.deepEqual([report.caches.map(({ path }) => path), report.scratch.map(({ path }) => path)], [['.next'], ['tmp_squeaky_lab.py']])
  const cleared = await lab.ask('clear', { id })
  assert.deepEqual([cleared.gone, cleared.kept, cleared.bytes > 100_000], [['.next'], [], true])
  assert.deepEqual((await lab.ask('discard', { id, names: ['tmp_squeaky_lab.py', 'src/soup.js'] })), {
    bytes: 9, gone: ['tmp_squeaky_lab.py'], kept: [{ path: 'src/soup.js', code: 'changed', message: 'This file has changed meanwhile' }],
  })
  assert.deepEqual(readdirSync(at('recipe-box')).sort(), ['.git', '.gitignore', 'README.md', 'package.json', 'src'])
  assert.deepEqual((await lab.project('recipe-box')).report.caches, [])
})

test('a project stays when something in it is only here, or when nobody saw what goes', async () => {
  const recipes = await lab.project('recipe-box')
  const first = await lab.ask('remove', { items: [{ id: recipes.id, seen: recipes.report.seen }] })
  assert.deepEqual([first.done, first.failed.map(({ code }) => code)], [[], ['not_backed_up']])
  const solar = await lab.project('solar-tracker')
  await lab.write('solar-tracker', { 'server.pem': 'KEY' })
  const second = await lab.ask('remove', { items: [{ id: solar.id, seen: solar.report.seen }] })
  assert.deepEqual([second.done, second.failed.map(({ code }) => code)], [[], ['changed']])
  assert.ok(existsSync(at('recipe-box', 'src', 'soup.js')) && existsSync(at('solar-tracker', 'server.pem')))
  assert.deepEqual((await lab.sidebar()).archived, [], 'their threads are as before')
})

const remove = async (title) => {
  await lab.ask('check', {})
  const { id, report } = await lab.project(title)
  const outcome = await lab.ask('remove', { items: [{ id, seen: report.seen }] })
  assert.deepEqual(outcome.failed, [])
  assert.ok(!existsSync(at(title)))
  return outcome
}

test('a project goes to the Trash with its threads, and comes back', async () => {
  const before = await lab.sidebar()
  const { done: [{ id }], bytes, freed } = await remove('solar-tracker')
  assert.ok(freed > 200_000 && bytes > 0, `${freed} bytes of caches and ${bytes} others`)
  const gone = await lab.sidebar()
  assert.deepEqual([gone.projects.includes('solar-tracker'), gone.archived], [false, [made['solar-tracker'].id]])
  const [entry] = (await lab.view()).removed
  assert.deepEqual([entry.id, entry.title, entry.place, entry.byHand, entry.server.project], [id, 'solar-tracker', 'trash', false, 'alex/solar-tracker'])

  assert.deepEqual(await lab.ask('restore', { ids: [id] }), { done: [{ id, title: 'solar-tracker' }], failed: [], bytes: 0, freed: 0, kept: [] })
  assert.equal(await readFile(at('solar-tracker', '.env'), 'utf8'), 'KEY=1\n')
  assert.ok(!existsSync(at('solar-tracker', 'node_modules')))
  const back = await lab.sidebar()
  assert.deepEqual([back.projects.sort(), back.archived], [before.projects.sort(), []])
  const view = await lab.view()
  assert.deepEqual([view.removed, view.projects.find(({ title }) => title === 'solar-tracker').threads], [[], [made['solar-tracker'].id]])
  assert.match(await made['solar-tracker'].say('Still there?'), /Still there\?$/)
})

test('when only Finder may empty the Trash, the threads wait for the folder', { skip: !MAC && process.getuid() === 0 && 'nothing is refused to root' }, async () => {
  const { done: [{ id }] } = await remove('solar-tracker')
  const { trash } = (await lab.kept('removed.json')).find(entry => entry.id === id)
  const lock = on => MAC ? execFileSync('chflags', [on ? 'uchg' : 'nouchg', trash]) : chmod(dirname(trash), on ? 0o500 : 0o700)
  await lock(true)
  const { done, failed } = await lab.ask('restore', { ids: [id] })
  assert.deepEqual([done, failed.map(({ code }) => code)], [[], ['refused']])
  assert.equal((await lab.view()).removed[0].byHand, true)
  await lock(false)
  await rename(trash, at('solar-tracker'))
  await lab.ask('view', { looking: true })
  await until('the project', async () => (await lab.ask('view')).removed.length === 0)
  const { projects, archived } = await lab.sidebar()
  assert.deepEqual([projects.includes('solar-tracker'), archived], [true, []])
})

test('a server that cannot be reached is no proof', async () => {
  // Without news there is nothing to ask.
  await lab.write('solar-tracker', { 'src/more.js': '1\n' })
  await lab.commit('solar-tracker', 'More')
  await lab.run('solar-tracker', ['push', '-q'])
  await lab.git.leave()
  await lab.ask('check', {})
  const { report } = await lab.project('solar-tracker')
  assert.deepEqual([report.state, report.reasons.map(({ kind }) => kind)], ['unknown', ['offline']])
  await lab.git.back()
  lab.git.lock(true)
  await lab.ask('check', {})
  assert.deepEqual((await lab.project('solar-tracker')).report.reasons.map(({ kind }) => kind), ['refused'])
  lab.git.lock(false)
  await lab.ask('check', {})
  assert.equal((await lab.project('solar-tracker')).report.state, 'backedUp')
})

test('a cleanup shows what goes, and that is what goes', async () => {
  await rm(at('solar-tracker', '.env'))
  await rm(at('solar-tracker', 'server.pem'))
  await lab.archive(made['solar-tracker'])
  await lab.archive(made['recipe-box'])
  await until('their dates', async () => Object.keys((await lab.kept('archived.json')).threads).length === 2)
  await lab.stop()
  const log = join(lab.env.TMPDIR, 'dsh-native-command-old')
  await mkdir(log, { recursive: true })
  // Forty days later one more is archived.
  await lab.start(40 * DAY)
  await lab.archive(made.scans)

  const { ticket, ...shown } = await lab.ask('cleanup.preview')
  assert.deepEqual([shown.threads.map(({ title }) => title).sort(), shown.projects.map(({ title }) => title), shown.caches, shown.waiting], [
    ['Work on recipe-box'], ['solar-tracker'], [], [{ title: 'recipe-box', path: at('recipe-box'), why: 'notBackedUp' }],
  ])
  const done = await lab.ask('cleanup.use', { ticket })
  assert.deepEqual([done.threads, done.projects.map(({ title }) => title), done.later, done.failed], [shown.threads, ['solar-tracker'], 0, []])
  await assert.rejects(lab.ask('cleanup.use', { ticket }), refuses('expired'))
  assert.ok(!existsSync(at('solar-tracker')) && existsSync(at('recipe-box')) && existsSync(at('scans')))
  const { projects, archived } = await lab.sidebar()
  // The project in the Trash can come back with its thread.
  assert.deepEqual([projects.sort(), archived.sort()], [['landing-page', 'recipe-box', 'scans'], [made['solar-tracker'].id, made.scans.id].sort()])
  const { items } = await lab.dsh.call('session/list', { _request: {} })
  assert.deepEqual(items.map(({ sessionId }) => sessionId).sort(), ['landing-page', 'scans', 'solar-tracker'].map(name => made[name].id).sort())
  assert.deepEqual((await lab.view()).cleanup, { running: false, next: null, last: done })
})

test('a project of the last cleanup can come back', async () => {
  const [{ id }] = (await lab.view()).removed
  assert.deepEqual((await lab.ask('restore', { ids: [id] })).done, [{ id, title: 'solar-tracker' }])
  assert.ok(existsSync(at('solar-tracker', 'README.md')))
  const { projects, archived } = await lab.sidebar()
  assert.deepEqual([projects.includes('solar-tracker'), archived.sort()], [true, [made['solar-tracker'].id, made.scans.id].sort()], 'somebody had archived its thread before')
})

test('DeepSeek Harness said nothing about Squeaky', async () => {
  assert.doesNotMatch(await lab.web.log(), /squeaky/i)
})
