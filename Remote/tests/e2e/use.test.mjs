/**
 * A day of normal use: DSH's API on a Parent, this plugin, the link,
 * `dsh-remote` and a second DSH on a device. The tests build on each other.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { asked, Day, ICON, KEY, refuses } from './day.mjs'
import { until } from './lab.mjs'
import { Thread } from './thread.mjs'

/** One pixel. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
/** What is made along the way. */
const made = {}

/** @type {Day} */
let day
before(async () => { day = await Day.begin() })
after(() => day?.end())

test('a code pairs one computer, once', async () => {
  const code = await day.studio.code()
  const { device } = await day.laptop.dsh.remote('pair', { code })
  day.id = device
  await until('the device', async () => (await day.laptop.device('Studio'))?.online)
  await assert.rejects(day.laptop.dsh.remote('pair', { code }), refuses('dshRemote/pairing-refused'))
  await assert.rejects(day.laptop.dsh.remote('pair', { code: 'nonsense' }), refuses('dshRemote/pairing-code'))
  assert.equal((await day.laptop.device('Studio')).dshVersion, (await day.laptop.state()).dshVersion)
})

test('a project gets a folder of its own on the device', async () => {
  day.solar = await day.project(day.id, 'Solar Tracker')
  assert.deepEqual(await readdir(day.studio.projects), ['Solar-Tracker'])
  assert.deepEqual((await day.workspaces()).items.map(item => item.title), ['Solar Tracker'])
  assert.deepEqual((await day.laptop.device('Studio')).workspaceIds, [day.solar])
  await assert.rejects(day.project(day.id, 'solar tracker'), refuses('dshRemote/project-exists'))
  assert.equal((await day.laptop.dsh.remote('createProject', { device: day.id, name: 'solar tracker', reopen: true })).workspaceId, day.solar)
  // DSH's own dialogs get a stand-in for the folder, see lib/client.js.
  const picked = await day.laptop.dsh.call('workspace/create', { request: { path: `dsh-remote:${day.solar}` } })
  assert.deepEqual([picked.workspace.workspaceId, picked.created], [day.solar, false])
  await assert.rejects(day.laptop.dsh.call('workspace/create', { request: { path: 'dsh-remote:gone' } }), refuses('dshRemote/failed'))
  assert.match(await day.studio.run('projects'), /Solar-Tracker\s+\(Solar Tracker\)/)
})

test('a thread runs there, with the model of the Parent and without its key', async () => {
  day.thread = await Thread.create(day.laptop.dsh, day.solar)
  assert.match(await day.thread.say('Hello there'), /^mock-large heard: Hello there/)
  const folder = join(day.studio.projects, 'Solar-Tracker')
  const reply = await day.thread.say('RUN pwd; env | grep -c RELAY; echo made > notes.txt')
  assert.match(reply, new RegExp(`The command answered: [\\s\\S]*${folder}\\n0`))
  assert.equal(readFileSync(join(folder, 'notes.txt'), 'utf8'), 'made\n')
  const seen = await day.model.seen()
  assert.ok(seen.length > 0 && seen.every(request => request.authorized))
  for (const file of ['supplies.json', 'overlay.yml']) assert.ok(!readFileSync(join(day.studio.state, 'child', file), 'utf8').includes(KEY), file)
})

test('a thread that grew long still reaches its provider', async () => {
  const thread = await Thread.create(day.laptop.dsh, day.solar)
  const long = 'A real thread carries this much after a few turns. '.repeat(20_000)
  assert.match(await thread.say(`${long}Did it arrive?`), /Did it arrive\?$/)
  thread.close()
})

test('a thread there knows what the person tells every agent here', async () => {
  await until('the instructions', () => readFileSync(join(day.studio.state, 'child', 'dsh', 'AGENTS.md'), 'utf8').includes(day.laptop.cat))
  const thread = await Thread.create(day.laptop.dsh, day.solar)
  assert.equal(await thread.say(`KNOWS ${day.laptop.cat}`), 'known')
  assert.equal(await thread.say('KNOWS Rover'), 'unknown')
  thread.close()
})

test('a thread writes to its project and to shared downloads, nowhere else', async () => {
  assert.match(await day.thread.say('RUN mkdir -p "$npm_config_cache" && touch "$npm_config_cache/x" && echo stored'), /stored/)
  await day.thread.say(`RUN touch "${day.studio.projects}/stray" || echo refused`)
  assert.ok(!existsSync(join(day.studio.projects, 'stray')))
})

test('an approval is asked and answered on the Parent', async () => {
  const events = day.laptop.dsh.stream('$events')
  const { value: ready } = await events.next()
  const turn = await day.thread.prompt('ASK echo approved')
  const approval = await asked(events)
  assert.equal(approval.agentId, day.thread.id)
  await day.laptop.dsh.call('$events/result', { clientId: ready.clientId, eventId: approval.eventId, outcome: { kind: 'result', value: 'allowed-once' } })
  assert.match(await turn.reply(), /approved/)

  const choice = await day.thread.prompt('CHOOSE red green')
  const question = await asked(events)
  assert.deepEqual([question.event, question.agentId, question.request?.questions ?? question.args?.[0]?.questions].map((value, index) => index < 2 ? value : value[0].id),
    ['user-questions/request', day.thread.id, 'which'])
  await day.laptop.dsh.call('$events/result', {
    clientId: ready.clientId, eventId: question.eventId, outcome: { kind: 'result', value: { answers: [{ id: 'which', selected: ['green'] }] } },
  })
  assert.match(await choice.reply(), /green/)
  await events.return()
})

test('the model is chosen on the Parent, and stays chosen', async () => {
  await day.laptop.dsh.call('session/selectModel', { request: { sessionId: day.thread.id, provider: 'mock', model: 'mock-small' } })
  assert.match(await day.thread.say('Which one?'), /^mock-small heard/)
  await until('the new default', async () => (await day.laptop.dsh.call('models/catalog')).default.model === 'mock-small')
  const next = await Thread.create(day.laptop.dsh, day.solar)
  assert.match(await next.say('And now?'), /^mock-small heard/)
  next.close()
  await assert.rejects(day.laptop.dsh.call('session/selectModel', { request: { sessionId: day.thread.id, provider: 'mock', model: 'gone' } }),
    (error) => { assert.match(error.text, /^Studio cannot use this model/); return true })
})

test('DeepSeek works as a provider of its own kind', async () => {
  const choose = (provider, model) => day.laptop.dsh.call('session/selectModel', { request: { sessionId: day.thread.id, provider, model } })
  await choose('deepseek-official', 'deepseek-next')
  assert.match(await day.thread.say('Hello whale'), /^deepseek-next heard: Hello whale/)
  assert.deepEqual((await day.model.seen()).at(-1), { path: '/anthropic/v1/messages', authorized: true, model: 'deepseek-next' })
  const provider = { shared: true, hosted: false, local: true, lends: false }
  assert.deepEqual((await day.laptop.state()).providers, [{ id: 'deepseek-official', name: 'DeepSeek API', ...provider }, { id: 'mock', name: 'Mock', ...provider }])
  await choose('mock', 'mock-small')
})

test('threads of this computer and the device are one list', async () => {
  const path = join(day.laptop.folder, 'local-notes')
  await mkdir(path)
  made.local = (await day.laptop.dsh.call('workspace/create', { request: { path } })).workspace.workspaceId
  made.here = await Thread.create(day.laptop.dsh, made.local)
  assert.match(await made.here.say('RUN pwd'), new RegExp(path))
  const listed = (await day.sessions()).map(item => item.sessionId)
  assert.ok(listed.includes(made.here.id) && listed.includes(day.thread.id))
  assert.deepEqual((await day.workspaces()).items.map(item => item.title).sort(), ['Solar Tracker', 'local-notes'])
  const { projections } = (await day.laptop.dsh.first('session/control')).value
  assert.ok(projections[made.here.id] && projections[day.thread.id])
  assert.ok(!(await day.laptop.device('Studio')).sessionIds.includes(made.here.id))
})

test('order, pins and archive span both', async () => {
  const order = async () => (await day.workspaces()).items.map(item => item.workspaceId)
  const [first, second] = await order()
  assert.deepEqual((await day.laptop.dsh.call('workspace/insertBefore', { request: { workspaceId: second, beforeWorkspaceId: first } })).workspaceIds, [second, first])
  assert.deepEqual(await order(), [second, first])
  await day.laptop.dsh.call('workspace/pinSession', { request: { sessionId: made.here.id } })
  const { pinnedSessionIds } = await day.laptop.dsh.call('workspace/pinSession', { request: { sessionId: day.thread.id } })
  assert.deepEqual([...pinnedSessionIds].sort(), [made.here.id, day.thread.id].sort())
  assert.deepEqual((await day.laptop.dsh.call('workspace/unpinSession', { request: { sessionId: day.thread.id } })).pinnedSessionIds, [made.here.id])
  const { archivedSessionIds } = await day.laptop.dsh.call('workspace/archiveSession', { request: { sessionId: day.thread.id } })
  assert.deepEqual(archivedSessionIds, [day.thread.id])
  assert.deepEqual((await day.workspaces()).archivedSessionIds, [day.thread.id])
  await day.laptop.dsh.call('workspace/unarchiveSession', { request: { sessionId: day.thread.id } })
})

test('a title, a fork and a search work as they do here', async () => {
  await day.laptop.dsh.call('session/rename', { request: { sessionId: day.thread.id, title: 'Panel angles' } })
  await until('the title', async () => (await day.sessions()).find(item => item.sessionId === day.thread.id)?.projections?.values.title === 'Panel angles')
  const { sessionId } = await day.laptop.dsh.call('session/fork', { request: { sessionId: day.thread.id } })
  const fork = new Thread(day.laptop.dsh, sessionId)
  assert.match(await fork.say('Still there?'), /heard: Still there/)
  fork.close()
  assert.ok((await day.laptop.device('Studio')).sessionIds.includes(sessionId))
  await until('a hit on both', async () => {
    const hits = []
    for await (const frame of day.laptop.dsh.stream('session/searchStream', { request: { query: 'pwd' } })) {
      if (frame.type === 'done') return frame.available && hits.includes(day.thread.id) && hits.includes(made.here.id)
      hits.push(...frame.items.map(item => item.sessionId))
    }
  })
})

test('files come from the device', async () => {
  const folder = join(day.studio.projects, 'Solar-Tracker')
  await writeFile(join(folder, 'dot.png'), Buffer.from(PNG, 'base64'))
  const image = await day.laptop.dsh.fetch(`/api/file?path=${encodeURIComponent(join(folder, 'dot.png'))}`)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), PNG)
  const missing = await day.laptop.dsh.fetch(`/api/file?path=${encodeURIComponent(join(folder, 'none.png'))}`)
  assert.equal(missing.status, 404)

  // What the plugin asks a device before it fetches a picture outside every project.
  const there = day.studio.dsh()
  const ask = async path => (await there.fetch(`/api/file?path=${encodeURIComponent(path)}`, { method: 'HEAD', redirect: 'manual' })).status
  assert.deepEqual([await ask(join(folder, 'dot.png')), await ask(join(folder, 'none.png'))], [302, 404])
  await writeFile(join(day.studio.folder, 'scratch.png'), Buffer.from(PNG, 'base64'))
  const scratch = await day.laptop.dsh.fetch(`/api/file?path=${encodeURIComponent(join(day.studio.folder, 'scratch.png'))}`)
  assert.equal(Buffer.from(await scratch.arrayBuffer()).toString('base64'), PNG)

  const listing = await day.laptop.dsh.call('workspaceFiles/list', { workspaceFileScopeId: day.thread.id, location: { path: folder } })
  assert.ok(JSON.stringify(listing).includes('notes.txt'))
  const exported = await day.laptop.dsh.fetch(`/api/session.export?sessionId=${day.thread.id}`)
  assert.equal(Buffer.from(await exported.arrayBuffer()).subarray(0, 2).toString(), 'PK')

  const text = await (await day.laptop.dsh.fetch(`/api/session.markdown?sessionId=${day.thread.id}`)).text()
  assert.match(text, /Hello there/)

  // Larger than every buffer on the way.
  const big = Buffer.alloc(12_000_000, 'dsh-remote ')
  const upload = await day.laptop.dsh.fetch(`/api/session/uploadFileBinary?sessionId=${day.thread.id}&name=big.txt`, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: big,
  })
  const { ok, value } = await upload.json()
  assert.ok(ok && value.file.bytes === big.length)
  const turn = await day.thread.prompt('attached', [{ type: 'text', text: 'Read this file' }, { type: 'file', receiptId: value.receiptId }])
  assert.match(await turn.reply(), /heard/)
})

test('what is on the device never opens here', async () => {
  const folder = join(day.studio.projects, 'Solar-Tracker')
  const events = day.laptop.dsh.stream('$events')
  await events.next()
  const open = body => day.laptop.dsh.fetch('/open-in-app/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const refused = await open({ app: 'finder', path: folder })
  assert.deepEqual([refused.status, (await refused.json()).code], [409, 'elsewhere'])
  for (;;) {
    const { value } = await events.next()
    if (value.type === 'emit' && value.event === 'dshRemote/elsewhere') {
      assert.deepEqual(value.args, [{ device: day.id }])
      break
    }
  }
  await events.return()
  await assert.rejects(day.laptop.dsh.call('desktopFiles/open', { request: { path: join(folder, 'notes.txt'), action: 'reveal' } }), refuses('dshRemote/elsewhere'))
  // What is here still reaches DSH, body and all: it knows no such app.
  const known = await open({ app: 'no-such-app', path: day.laptop.folder })
  assert.ok(known.status >= 400 && known.status !== 409)
  assert.match(JSON.stringify(await known.json()), /no-such-app/)
})

test('a window can tell whether its events come through this plugin', async () => {
  const events = day.laptop.dsh.stream('$events')
  await events.next()
  await day.laptop.dsh.remote('echo')
  for await (const item of events) if (item.type === 'emit' && item.event === 'dshRemote/echo') break
})

test('something DSH does not know fails, and only that', async () => {
  await assert.rejects(day.laptop.dsh.call('session/noSuchThing', { request: { sessionId: day.thread.id } }))
  assert.match(await day.thread.say('Still fine?'), /heard: Still fine/)
})

test('a terminal opens on the device', async () => {
  const terminal = `lab-${Date.now()}`
  await day.laptop.dsh.call('terminal/create', { agentId: day.thread.id, request: { id: terminal, cols: 100, rows: 30 } })
  const stream = day.laptop.dsh.stream('terminal/attach', { agentId: day.thread.id, id: terminal })
  const first = (await stream.next()).value
  assert.equal(first.type, 'snapshot')
  await stream.send({ type: 'write', sequence: 1, data: 'echo "$((40 + 2)) in $PWD"\r' })
  let screen = first.screen
  for await (const frame of stream) {
    if (frame.type === 'output') screen += frame.data
    if (/42 in .*Solar-Tracker/.test(screen.replace(/\r?\n/g, ''))) break
  }
  await day.laptop.dsh.call('terminal/close', { agentId: day.thread.id, id: terminal })
})

test('schedules of the device are in the list', async () => {
  const create = (sessionId, title) => day.laptop.dsh.call('schedule/create', { request: {
    title, prompt: 'Look again', timing: { kind: 'every', every_seconds: 86_400 }, target: { kind: 'session', sessionId },
  } })
  await create(made.here.id, 'here')
  const there = await create(day.thread.id, 'there')
  const page = await day.laptop.dsh.call('schedule/list', { request: { limit: 1, offset: 1 } })
  assert.deepEqual([page.total, page.shown, page.items.map(item => item.title)], [2, 1, ['there']])
  assert.deepEqual((await day.laptop.dsh.call('schedule/catalog')).map(item => item.title).sort(), ['here', 'there'])
  assert.equal((await day.laptop.dsh.call('schedule/view', { request: { id: there.id } })).title, 'there')
})

test('name and icon are kept by the device', async () => {
  await day.laptop.dsh.remote('setIcon', { device: day.id, icon: ICON })
  await day.laptop.dsh.remote('rename', { device: day.id, name: 'Path  finder' })
  await until('the new name', async () => (await day.laptop.device('Path finder'))?.icon?.name === ICON)
  const config = JSON.parse(readFileSync(join(day.studio.state, 'child', 'config.json'), 'utf8'))
  assert.deepEqual([config.name, config.icon.name], ['Path finder', ICON])
  await assert.rejects(day.laptop.dsh.remote('rename', { device: day.id, name: '' }), refuses('dshRemote/device-name'))
})
