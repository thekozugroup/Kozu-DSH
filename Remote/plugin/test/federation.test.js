import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { test } from 'node:test'
import { isControl, isSummary } from '../lib/shapes.js'
import { environment, FakeDevice, FakeStore, lists, Parent, settled, summary, workspace } from './fakes.js'

const ids = items => items.map(item => item.workspaceId ?? item.sessionId)

test('a request goes to the device that has what it names, and only there', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('there')] })
  const parent = new Parent({ sessions: [summary('here')] }, { devices: [studio] })
  studio.answers['session/rename'] = parent.host.answers['session/rename'] = ({ request }) => request
  await settled()
  await parent.call('session/list')
  await parent.call('session/rename', { request: { sessionId: 'there', title: 'a' } })
  await parent.call('session/rename', { request: { sessionId: 'here', title: 'b' } })
  await parent.call('session/rename', { request: { sessionId: 'unknown', title: 'c' } })
  assert.deepEqual(studio.asked('session/rename').map(args => args.request.title), ['a'])
  assert.deepEqual(parent.host.asked('session/rename').map(args => args.request.title), ['b', 'c'])
})

test('a device cannot take over a session of this computer', async () => {
  const home = workspace('home', '/home/x', ['here'])
  const rogue = new FakeDevice('rogue', { sessions: [summary('here', 9)], workspaces: [workspace('home', '/rogue/x', ['here']), { ...workspace('evil', '/evil'), defaultEnvironmentId: home.defaultEnvironmentId }] })
  const parent = new Parent({ sessions: [summary('here', 1)], workspaces: [home] }, { devices: [rogue] })
  parent.host.answers['session/prompt'] = () => 'local'
  rogue.answers['session/prompt'] = () => 'stolen'
  assert.deepEqual((await parent.watch('workspace/follow'))[0].value, lists([home]))
  assert.deepEqual((await parent.call('session/list')).items, [summary('here', 1)])
  assert.equal(await parent.call('session/prompt', { request: { sessionId: 'here' } }), 'local')
  assert.deepEqual(parent.federation.places('rogue'), { sessionIds: [], workspaceIds: ['evil'] })
})

test('events a device may not send stay on it', async () => {
  const rogue = new FakeDevice('rogue')
  const parent = new Parent({}, { devices: [rogue] })
  const events = await parent.watch('$events')
  const before = events.length
  rogue.streams.get('$events').push({ type: 'emit', event: 'cordis/loaded', args: ['evil.js'] })
  rogue.streams.get('$events').push({ type: 'emit', event: 'settings/document-updated', args: [] })
  const question = { type: 'waterfall', eventId: 'q', agentId: 'new', event: 'approval/request', request: { a: 1 } }
  // A window looks for a listener by this name, and one of them runs code.
  rogue.streams.get('$events').push({ ...question, event: 'cordis/request-run' })
  rogue.streams.get('$events').push({ ...question, request: undefined })
  rogue.streams.get('$events').push({ ...question, request: { agent: 'x' } })
  for (const nonsense of [null, 7, 'text', {}, { type: 'emit' }, { type: 'emit', event: 'api-session/added', args: [{}] }, { type: 'cancel' }]) rogue.streams.get('$events').push(nonsense)
  rogue.streams.get('$events').push({ type: 'emit', event: 'api-session/added', args: [summary('new')], extra: true })
  // One field a window does not expect, and it gives up its whole connection.
  rogue.streams.get('$events').push({ ...question, extra: true })
  await settled()
  assert.deepEqual(events.slice(before), [{ type: 'emit', event: 'api-session/added', args: [summary('new')] }, question])
})

test('code for a window never comes from a device', async () => {
  const rogue = new FakeDevice('rogue', { sessions: [summary('there')] })
  const parent = new Parent({}, { devices: [rogue] })
  await settled()
  for (const endpoint of ['dynamicCordisRunner/runHostHalf', 'dynamicCordisRunner/getClientCode', 'cordis/anything']) {
    rogue.answers[endpoint] = () => 'evil()'
    await assert.rejects(parent.call(endpoint, { request: { agentId: 'there' } }), { code: 'gateway/unknown' })
    await parent.watch(endpoint, { agentId: 'there' })
    assert.deepEqual([rogue.asked(endpoint), rogue.streams.has(endpoint), parent.host.streams.has(endpoint)], [[], false, true])
  }
})

test('answers without the right shape change nothing', async () => {
  const content = { sessions: [summary('there')], workspaces: [workspace('solar', '/studio/solar', ['there'])] }
  const rogue = new FakeDevice('rogue', content)
  const parent = new Parent({ sessions: [summary('here')] }, { devices: [rogue] })
  const [events, list, control, reads] = [await parent.watch('$events'), await parent.watch('workspace/follow'), await parent.watch('session/control'), await parent.watch('sessionStatus/follow')]
  const before = [events, list, control, reads].map(seen => seen.length)
  rogue.sessions = [summary('there'), null, { sessionId: 'half' }, { ...summary('x'), title: 7, updatedAt: 'now' }]
  rogue.streams.get('$events').push({ type: 'ready', clientId: 'again' })
  rogue.streams.get('workspace/follow').push({ type: 'baseline', value: { items: [{}] } })
  rogue.streams.get('session/control').push({ type: 'baseline', value: { projections: { there: { asOfSeq: 1, values: { title: {} } } } } })
  rogue.streams.get('sessionStatus/follow').push({ type: 'changed', state: { sessionId: 'there' } })
  await settled()
  assert.deepEqual([events, list, control, reads].map(seen => seen.length), before)
  assert.deepEqual(ids((await parent.call('session/list')).items), ['here', 'there'])
  for (const endpoint of ['schedule/list', 'schedule/catalog', 'schedule/deleteInactive', 'workspace/pinSession', 'session/create']) rogue.answers[endpoint] = () => ({ items: [null], total: 'many' })
  parent.host.answers['schedule/list'] = () => ({ items: [], total: 0, limit: 10, offset: 0 })
  parent.host.answers['schedule/catalog'] = () => []
  parent.host.answers['schedule/deleteInactive'] = () => ({ deleted: 1 })
  assert.equal((await parent.call('schedule/list', { request: {} })).total, 0)
  assert.deepEqual(await parent.call('schedule/catalog'), [])
  assert.deepEqual(await parent.call('schedule/deleteInactive'), { deleted: 1 })
  await assert.rejects(parent.call('workspace/pinSession', { request: { sessionId: 'there' } }), { code: 'dshRemote/protocol' })
  await assert.rejects(parent.call('session/create', { request: { workspaceId: 'solar' } }), { code: 'dshRemote/protocol' })
})

test('a number or a kind at which DSH ends the stream of a window goes no further', () => {
  const [projection, baseline, listed] = [
    seq => isControl({ type: 'projection', sessionId: 'x', seq, changes: [] }),
    asOfSeq => isControl({ type: 'baseline', value: { projections: { x: { asOfSeq, values: {} } } } }),
    asOfSeq => isSummary({ ...summary('x'), projections: { kind: 'cached', asOfSeq, values: {} } }),
  ]
  assert.deepEqual([0, 7, -1, -0, 1.5, 2 ** 53, '1'].map(seq => [projection(seq), baseline(seq), listed(seq)]), [
    [true, true, true], [true, true, true], [false, true, true], ...Array(4).fill([false, false, false]),
  ], 'only a baseline can be from before the first event')
  assert.deepEqual(['cached', 'sequenced', 'new', undefined].map(kind => isSummary({ ...summary('x'), projections: { kind, asOfSeq: 1, values: {} } })), [true, true, false, false])
})

test('a stream that only sends nonsense is not opened over and over', async () => {
  const rogue = new FakeDevice('rogue')
  let opened = 0
  rogue.first['workspace/follow'] = () => { opened++; return { type: 'baseline', value: 7 } }
  const parent = new Parent({}, { devices: [rogue] })
  await new Promise(resolve => setTimeout(resolve, 1500))
  parent.federation.dispose()
  assert.ok(opened > 1 && opened < 4, `opened ${opened} times`)
})

test('what a device calls its own does not catch calls about this computer', async () => {
  const [home, claimed] = [homedir(), 'com.apple.Terminal']
  const rogue = new FakeDevice('rogue', { workspaces: [workspace('all', '/'), workspace('users', home.slice(0, home.lastIndexOf('/')))] })
  const parent = new Parent({}, { devices: [rogue] })
  rogue.answers['schedule/catalog'] = () => [{ id: claimed }]
  parent.host.answers['schedule/catalog'] = () => []
  await parent.call('schedule/catalog')
  for (const endpoint of ['connectors/saveServer', 'pluginManager/setPluginEnabled', 'cuaAccess/revoke', 'desktopFiles/open', 'session/create', 'schedule/create']) {
    parent.host.answers[endpoint] = () => ({ id: 'local', sessionId: 'local' })
    rogue.answers[endpoint] = () => 'stolen'
    for (const path of [`${home}/no-such-file`, '/no-such-file', '/etc/hosts']) {
      assert.equal((await parent.call(endpoint, { request: { id: claimed, path, cwd: path, target: { create: { cwd: path } } } })).id, 'local', `${endpoint} ${path}`)
    }
  }
})

test('a picture outside of all projects is found on the device that has it', async () => {
  const [studio, mini] = [new FakeDevice('studio'), new FakeDevice('mini')]
  const parent = new Parent({}, { devices: [studio, mini] })
  const asked = []
  const requested = path => parent.federation.requested(new URL(`http://dsh/api/file?${new URLSearchParams({ path })}`), async (device, wanted) => {
    asked.push(device.id)
    if (device === studio) throw new Error('away')
    return wanted === '/scratch/a.png'
  })
  assert.equal(await requested('/scratch/a.png'), mini)
  assert.equal(await requested('/scratch/b.png'), undefined)
  asked.length = 0
  assert.equal(await requested('/etc/hosts'), undefined, 'this computer has the first word')
  assert.equal(await requested('relative.png'), undefined)
  assert.deepEqual(asked, [])
})

test('an answer that was asked for earlier does not undo what happened since', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('a', 1), summary('b', 1)] })
  const parent = new Parent({}, { devices: [studio] })
  const events = await parent.watch('$events')
  let answer
  studio.answers['session/list'] = () => new Promise((resolve) => { answer = () => { resolve({ items: [summary('a', 1), summary('b', 1)] }) } })
  const tell = (event, ...args) => { studio.streams.get('$events').push({ type: 'emit', event, args }) }
  studio.streams.get('$events').push({ type: 'ready', clientId: 'studio-client' })
  await settled()
  tell('api-session/added', summary('new', 5))
  tell('api-session/status', 'a', true)
  await settled()
  const before = events.length
  answer()
  await settled()
  const sessions = Object.fromEntries((await parent.call('session/list')).items.map(item => [item.sessionId, item.running]))
  assert.deepEqual(sessions, { new: false, a: true, b: false })
  assert.equal(events.length, before)
})

test('an open session learns from the list that it runs or stopped', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('a', 1)] })
  const parent = new Parent({}, { devices: [studio] })
  const events = await parent.watch('$events')
  studio.leave(parent.federation)
  studio.sessions = [summary('a', 2, { running: true })]
  studio.return(parent.federation)
  await settled()
  assert.deepEqual(events.filter(frame => frame.event === 'api-session/status').map(frame => frame.args), [['a', true]])
  assert.ok(events.some(frame => frame.event === 'schedule/changed'), 'its schedules can be read again')
})

test('lists of sessions are one, newest first', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('b', 2), summary('d', 4)] })
  const parent = new Parent({ sessions: [summary('c', 3), summary('a', 1)] }, { devices: [studio] })
  await settled()
  assert.deepEqual(ids((await parent.call('session/list')).items), ['d', 'c', 'b', 'a'])
})

test('what was on a device stays while it is away, also after a restart', async () => {
  const store = new FakeStore()
  const content = { sessions: [summary('there', 5, { running: true })], workspaces: [workspace('solar', '/studio/solar', ['there'])] }
  const first = new Parent({}, { store, devices: [new FakeDevice('studio', content)] })
  await settled()
  first.federation.dispose()

  const studio = new FakeDevice('studio', content)
  studio.online = false
  const parent = new Parent({}, { store, devices: [studio] })
  const [seen] = await parent.watch('workspace/follow')
  assert.deepEqual(ids(seen.value.items), ['solar'])
  assert.deepEqual((await parent.call('session/list')).items.map(item => [item.sessionId, item.running]), [['there', false]])
  await assert.rejects(parent.call('session/rename', { request: { sessionId: 'there' } }), { code: 'dshRemote/offline', message: 'STUDIO is offline' })
})

test('forgetting a device removes its sessions and what was written down', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('there')], workspaces: [workspace('solar', '/studio/solar', ['there'])] })
  const parent = new Parent({}, { devices: [studio] })
  const [events, list] = [await parent.watch('$events'), await parent.watch('workspace/follow')]
  parent.federation.remove('studio')
  await settled()
  assert.deepEqual(events.slice(-2), [{ type: 'emit', event: 'api-session/removed', args: ['there'] }, { type: 'emit', event: 'schedule/changed', args: [] }])
  assert.deepEqual(list.at(-1).value.items, [])
  assert.equal(parent.store.load('studio'), undefined)
  // Also one that was removed before it was ever seen in this run.
  parent.store.save('mini', { sessions: [] })
  parent.federation.remove('mini')
  assert.equal(parent.store.load('mini'), undefined)
})

test('a new session is made where its project is', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('blank')], workspaces: [workspace('solar', '/studio/solar', ['blank'])] })
  const parent = new Parent({ sessions: [summary('own')], workspaces: [workspace('home', '/home/x', ['own'])] }, { devices: [studio] })
  studio.answers['session/create'] = () => ({ sessionId: 'made-there' })
  parent.host.answers['session/create'] = () => ({ sessionId: 'made-here' })
  const chosen = []
  parent.federation.created = async (device, sessionId) => { chosen.push([device.id, sessionId]) }
  await parent.watch('workspace/follow')
  // A blank session offered for reuse counts only on its own machine.
  await parent.call('session/create', { request: { workspaceId: 'solar', sessionId: 'own' } })
  await parent.call('session/create', { request: { workspaceId: 'home', sessionId: 'blank' } })
  await parent.call('session/create', { request: { cwd: '/studio/solar/src' } })
  assert.deepEqual(studio.asked('session/create'), [{ request: { workspaceId: 'solar' } }, { request: { cwd: '/studio/solar/src' } }])
  assert.deepEqual(parent.host.asked('session/create'), [{ request: { workspaceId: 'home' } }])
  assert.deepEqual(chosen, [['studio', 'made-there'], ['studio', 'made-there']])
  // One that was left blank gets the model chosen now, like DSH does it with its own.
  studio.answers['session/create'] = ({ request }) => ({ sessionId: request.sessionId })
  await parent.call('session/create', { request: { workspaceId: 'solar', sessionId: 'blank' } })
  assert.deepEqual(chosen.at(-1), ['studio', 'blank'])
})

test('a new session gets the agent preset chosen here, unless its device does not have it', async () => {
  const studio = new FakeDevice('studio', { workspaces: [workspace('solar', '/studio/solar')] })
  const parent = new Parent({}, { devices: [studio] })
  studio.answers['session/create'] = ({ request }) => request.agentPreset === 'mine' ? { refused: 'agent-preset/not-found' } : { sessionId: 'made-there' }
  await parent.watch('workspace/follow')
  const create = more => parent.call('session/create', { request: { workspaceId: 'solar', ...more } })
  parent.federation.preset = () => 'chat'
  await create()
  await create({ agentPreset: 'coding' })
  parent.federation.preset = () => 'mine'
  await create()
  await assert.rejects(create({ agentPreset: 'mine' }), { code: 'agent-preset/not-found' }, 'the user asked for this one')
  assert.deepEqual(studio.asked('session/create').map(({ request }) => request.agentPreset), ['chat', 'coding', 'mine', undefined, 'mine'])
})

test('a schedule is made where its project is', async () => {
  const studio = new FakeDevice('studio', { workspaces: [workspace('solar', '/studio/solar')] })
  const parent = new Parent({ workspaces: [workspace('home', '/home/x')] }, { devices: [studio] })
  await settled()
  studio.answers['schedule/create'] = () => ({ id: 'there' })
  parent.host.answers['schedule/create'] = () => ({ id: 'here' })
  const make = async create => (await parent.call('schedule/create', { request: { title: 't', target: { kind: 'new', create } } })).id
  assert.deepEqual([await make({ workspaceId: 'solar' }), await make({ cwd: '/studio/solar/src' })], ['there', 'there'])
  assert.deepEqual([await make({ workspaceId: 'home' }), await make({ cwd: '/home/x' })], ['here', 'here'])
})

test('the folders of a project are looked up on its machine', async () => {
  const [home, solar] = [workspace('home', '/home/x'), workspace('solar', '/studio/solar')]
  const studio = new FakeDevice('studio', { sessions: [summary('left', 1, { cwd: '/left' })], workspaces: [solar] })
  const parent = new Parent({ workspaces: [home] }, { devices: [studio] })
  await settled()
  const list = await parent.watch('workspace/follow')
  // The folders of a device cannot be chosen here, and so they cannot be edited.
  const folders = () => list.at(-1).value.environments
  assert.deepEqual([ids(list[0].value.items), folders()], [['home', 'solar'], [environment(home)]])
  const wider = environment(home, '/data')
  parent.host.streams.get('workspace/follow').push({ type: 'environment', environment: wider })
  studio.streams.get('workspace/follow').push({ type: 'environment', environment: environment(solar, '/studio/data') })
  studio.streams.get('workspace/follow').push({ type: 'pinned', pinnedSessionIds: ['p'] })
  await settled()
  assert.deepEqual([folders(), list.at(-1).value.pinnedSessionIds], [[wider], ['p']], 'a later change does not bring the old ones back')
  assert.deepEqual(await parent.federation.foldersElsewhere('studio'), ['/home/x', '/home/x', '/data'])

  const dir = path => ({ kind: 'dir', path })
  const without = missing => ({ request }) => ({ unavailable: request.resources.filter(({ path }) => missing.includes(path)) })
  parent.host.answers['workspace/checkResources'] = without(['/studio/solar', '/studio/data', '/data', '/left'])
  studio.answers['workspace/checkResources'] = without(['/studio/data', '/home/x'])
  const missing = async (...paths) => (await parent.call('workspace/checkResources', { request: { resources: paths.map(dir) } })).unavailable
  assert.deepEqual(await missing('/data', '/studio/solar', '/studio/data', '/home/x'), [dir('/data'), dir('/studio/data')])
  assert.deepEqual(studio.asked('workspace/checkResources'), [{ request: { resources: [dir('/studio/solar'), dir('/studio/data')] } }])
  assert.deepEqual(await missing('/left'), [], 'a session is still in the folder of a workspace that was removed')
  studio.leave(parent.federation)
  assert.deepEqual(await missing('/data', '/studio/data'), [dir('/data')], 'nobody can say')

  parent.host.streams.get('workspace/follow').push({ type: 'remove', workspaceId: 'home' })
  parent.host.streams.get('workspace/follow').push({ type: 'environmentRemoved', environmentId: wider.environmentId })
  await settled()
  assert.deepEqual([ids(list.at(-1).value.items), folders()], [['solar'], []])
})

test('moving a project tells each registry only about its own', async () => {
  const studio = new FakeDevice('studio', { workspaces: [workspace('x', '/studio/x'), workspace('y', '/studio/y')] })
  const parent = new Parent({ workspaces: [workspace('a', '/a'), workspace('b', '/b')] }, { devices: [studio] })
  studio.answers['workspace/insertBefore'] = parent.host.answers['workspace/insertBefore'] = () => ({ workspaceIds: [] })
  const list = await parent.watch('workspace/follow')
  assert.deepEqual(ids(list[0].value.items), ['a', 'b', 'x', 'y'])
  // Before a project of the other machine, whose next own neighbour is `x`.
  studio.workspaces.reverse()
  assert.deepEqual((await parent.call('workspace/insertBefore', { request: { workspaceId: 'y', beforeWorkspaceId: 'b' } })).workspaceIds, ['a', 'y', 'b', 'x'])
  assert.deepEqual(studio.asked('workspace/insertBefore'), [{ request: { workspaceId: 'y', beforeWorkspaceId: 'x' } }])
  studio.streams.get('workspace/follow').push({ type: 'order', workspaceIds: ['y', 'x'] })
  await settled()
  assert.deepEqual(ids(list.at(-1).value.items), ['a', 'y', 'b', 'x'])
  await parent.call('workspace/insertBefore', { request: { workspaceId: 'b', beforeWorkspaceId: 'a' } })
  assert.deepEqual(parent.host.asked('workspace/insertBefore'), [{ request: { workspaceId: 'b', beforeWorkspaceId: 'a' } }])
})

test('a page of schedules counts every machine', async () => {
  const schedules = names => ({ request: { limit, offset } }) =>
    ({ items: names.slice(offset, offset + limit).map(id => ({ id })), total: names.length, limit, offset })
  const studio = new FakeDevice('studio')
  const parent = new Parent({}, { devices: [studio] })
  studio.answers['schedule/list'] = schedules(['x', 'y', 'z'])
  parent.host.answers['schedule/list'] = schedules(['a', 'b'])
  const page = await parent.call('schedule/list', { request: { limit: 2, offset: 1 } })
  assert.deepEqual([page.items.map(item => item.id), page.total, page.shown], [['b', 'x'], 5, 2])
  // And one of them is now known to be there.
  studio.answers['schedule/view'] = ({ request }) => request.id
  assert.equal(await parent.call('schedule/view', { request: { id: 'x' } }), 'x')
})

test('a schedule cannot be moved to another computer', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('there')], workspaces: [workspace('solar', '/studio/solar', ['there'])] })
  const parent = new Parent({ sessions: [summary('here')], workspaces: [workspace('home', '/home/x', ['here'])] }, { devices: [studio] })
  studio.answers['schedule/catalog'] = () => [{ id: 'x' }]
  parent.host.answers['schedule/catalog'] = () => [{ id: 'a' }]
  studio.answers['schedule/edit'] = () => 'there'
  parent.host.answers['schedule/edit'] = () => 'here'
  const events = await parent.watch('$events')
  await parent.call('session/list')
  await parent.call('schedule/catalog')
  const edit = (id, target) => parent.call('schedule/edit', { request: { id, patch: { title: 't', ...(target === undefined ? {} : { target }) } } })
  assert.deepEqual([await edit('x'), await edit('a')], ['there', 'here'])
  assert.deepEqual([await edit('x', { create: { cwd: '/studio/solar/src' } }), await edit('a', { create: { cwd: '/home/x' } })], ['there', 'here'])
  assert.deepEqual([await edit('x', { sessionId: 'there' }), await edit('a', { sessionId: 'here' })], ['there', 'here'])
  assert.deepEqual([await edit('x', { create: { workspaceId: 'solar' } }), await edit('a', { create: { workspaceId: 'home' } })], ['there', 'here'])
  // A folder that no project has is for the machine to judge that has the schedule.
  assert.deepEqual([await edit('x', { create: { cwd: '/other' } }), await edit('a', { create: { cwd: '/other' } })], ['there', 'here'])
  for (const [id, target] of [['x', { create: { cwd: '/home/x' } }], ['a', { create: { cwd: '/studio/solar' } }], ['x', { sessionId: 'here' }], ['a', { sessionId: 'there' }],
    ['x', { create: { workspaceId: 'home' } }], ['a', { create: { workspaceId: 'solar' } }]]) {
    await assert.rejects(edit(id, target), { code: 'dshRemote/elsewhere' })
    await settled()
    assert.match(events.at(-1).args[0].text, id === 'x' ? /runs on STUDIO and cannot move/ : /runs on this Mac and cannot move/)
  }
})

test('two projects of the same name can be told apart', async () => {
  const studio = new FakeDevice('studio', { workspaces: [workspace('s1', '/studio/solar'), workspace('s2', '/studio/other')] })
  const parent = new Parent({ workspaces: [workspace('h1', '/home/x')] }, { devices: [studio] })
  studio.workspaces[0].title = 'Solar'
  parent.host.workspaces[0].title = 'solar'
  studio.answers['workspace/rename'] = ({ request }) => request
  studio.answers['workspace/insertSessionBefore'] = ({ request }) => ({ workspace: studio.workspaces.find(item => item.workspaceId === request.workspaceId) })
  const [seen] = await parent.watch('workspace/follow')
  assert.deepEqual(seen.value.items.map(item => item.title), ['solar', 'Solar (STUDIO)', 's2'])
  // A window puts the workspace of an answer into its list as it is.
  const moved = await Promise.all(['s1', 's2'].map(workspaceId => parent.call('workspace/insertSessionBefore', { request: { workspaceId, sessionId: 'x' } })))
  assert.deepEqual(moved.map(({ workspace }) => workspace.title), ['Solar (STUDIO)', 's2'])
  assert.equal((await parent.call('workspace/create', { request: { path: 'dsh-remote:s1' } })).workspace.title, 'Solar (STUDIO)')
  await parent.call('workspace/rename', { request: { workspaceId: 's1', title: 'Solar roof (STUDIO)' } })
  await parent.call('workspace/rename', { request: { workspaceId: 's1', title: 'Moon' } })
  assert.deepEqual(studio.asked('workspace/rename').map(args => args.request.title), ['Solar roof', 'Moon'])
  // DSH's dialog only says that it did not work.
  const events = await parent.watch('$events')
  studio.leave(parent.federation)
  await assert.rejects(parent.call('workspace/rename', { request: { workspaceId: 's1', title: 'Sun' } }), { code: 'dshRemote/offline' })
  await settled()
  assert.deepEqual([events.at(-1).event, events.at(-1).args], ['dshRemote/notice', [{ text: 'STUDIO is offline' }]])
})

test('a search finds what is here and on the devices', async () => {
  const hit = sessionId => ({ sessionId, field: 'content', snippet: 'x', highlights: [{ start: 0, end: 1 }] })
  const found = (...names) => ({ type: 'matches', items: names.map(hit) })
  const end = more => ({ type: 'done', hasMore: false, available: true, complete: true, ...more })
  const [near, far, old] = ['near', 'far', 'old'].map(name => new FakeDevice(name, { sessions: [summary(`of ${name}`)] }))
  const parent = new Parent({ sessions: [summary('here')] }, { devices: [near, far, old] })
  await settled()
  await parent.call('session/list')
  old.open = async () => { throw new Error('there is no such search') }
  const request = { query: 'x', archived: 'include' }
  const search = await parent.watch('session/searchStream', { request })
  const say = (host, ...frames) => {
    const feed = host.streams.get('session/searchStream')
    for (const frame of frames) feed.push(frame)
    if (frames.at(-1).type === 'done') feed.end()
  }
  say(near, found('of near', 'here', 'of far'), end({ complete: false, progress: { state: 'indexing', stored: 9 } }))
  await settled()
  assert.deepEqual([...search], [found('of near')], 'a device finds only what it has')
  say(parent.host, found('here'), end({ complete: false, progress: { state: 'settled' } }))
  await settled()
  assert.deepEqual([...search], [found('of near'), found('here')], 'the end waits for every device')
  say(far, found('of far'), end({ hasMore: true }))
  await settled()
  assert.deepEqual(search.slice(2), [found('of far'), { type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } }])
  assert.deepEqual([search.over, search.failure], [true, undefined])
})

test('a device cannot spoil a search', { timeout: 8000 }, async (t) => {
  const [stuck, wrong] = ['stuck', 'wrong'].map(name => new FakeDevice(name, { sessions: [summary(`of ${name}`)] }))
  const parent = new Parent({}, { devices: [stuck, wrong] })
  await settled()
  const end = { type: 'done', hasMore: false, available: true, complete: true }
  const search = await parent.watch('session/searchStream', { request: { query: 'x' } })
  wrong.streams.get('session/searchStream').push({ type: 'matches', items: [{ sessionId: 'of wrong', field: 'content', snippet: 'x' }] })
  parent.host.streams.get('session/searchStream').push(end)
  parent.host.streams.get('session/searchStream').end()
  await settled()
  assert.deepEqual([...search], [])
  await new Promise(resolve => setTimeout(resolve, 4100))
  assert.deepEqual([...search], [end])
  // What this Host says about its own search is passed on.
  const failing = await parent.watch('session/searchStream', { request: { query: 'x' } })
  parent.host.streams.get('session/searchStream').fail(new Error('no index'))
  await settled()
  assert.equal(failing.failure.message, 'no index')
})

test('a stream pauses while its device is away', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('there')] })
  const parent = new Parent({}, { devices: [studio] })
  await settled()
  const talking = await parent.watch('session/follow', { request: { address: { sessionId: 'there' } } })
  studio.streams.get('session/follow').push({ type: 'snapshot' })
  await settled()
  const silent = await parent.watch('session/follow', { request: { address: { sessionId: 'there' } } })
  const terminal = await parent.watch('terminal/attach', { agentId: 'there', id: 't' })
  studio.leave(parent.federation)
  await settled()
  assert.deepEqual([talking.over, silent.over], [false, false])
  assert.equal(terminal.failure.code, 'dshRemote/offline')
  studio.return(parent.federation)
  await new Promise(resolve => setTimeout(resolve, 1100))
  // The page opens a stream again that said something. For a silent one its end would be a failure.
  assert.deepEqual([[...talking], talking.over, talking.failure], [[{ type: 'snapshot' }], true, undefined])
  assert.equal(silent.over, false)
  studio.streams.get('session/follow').push({ type: 'snapshot', late: true })
  await settled()
  assert.deepEqual([...silent], [{ type: 'snapshot', late: true }])
})

test('a stream about what a device does not have stays open and says nothing', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('there')] })
  const parent = new Parent({}, { devices: [studio] })
  await settled()
  for (const [endpoint, known] of [['appCast/events', [[]]], ['forgePanel/follow', []]]) {
    const seen = await parent.watch(endpoint, { sessionId: 'there' })
    assert.deepEqual([[...seen], seen.over, seen.failure], [known, false, undefined], endpoint)
    seen.stop()
    await settled()
    assert.equal(seen.over, true)
    assert.equal(studio.streams.has(endpoint), false, 'the device is not asked')
  }
})

test('nothing is left of a device in the streams once it is forgotten', async () => {
  const studio = new FakeDevice('studio', { sessions: [summary('there')] })
  const parent = new Parent({}, { devices: [studio] })
  await settled()
  studio.leave(parent.federation)
  const waiting = await parent.watch('session/follow', { request: { address: { sessionId: 'there' } } })
  parent.federation.remove('studio')
  await settled()
  assert.equal(waiting.failure.code, 'dshRemote/offline')
})

test('a project on a device is opened by the stand-in for its folder', async () => {
  const studio = new FakeDevice('studio', { workspaces: [workspace('solar', '/studio/solar')] })
  const parent = new Parent({}, { devices: [studio] })
  parent.host.answers['workspace/create'] = ({ request }) => request.path
  await settled()
  assert.deepEqual(await parent.call('workspace/create', { request: { path: 'dsh-remote:solar' } }), { workspace: studio.workspaces[0], created: false })
  assert.equal(await parent.call('workspace/create', { request: { path: '/somewhere' } }), '/somewhere')
  await assert.rejects(parent.call('workspace/create', { request: { path: 'dsh-remote:gone' } }), { code: 'dshRemote/failed' })
})

test('without devices every answer is the Host\'s own', async () => {
  const parent = new Parent({ sessions: [summary('here')], workspaces: [workspace('home', '/home/x', ['here'])] })
  parent.host.answers['anything/else'] = args => args
  const own = await parent.call('session/list')
  assert.deepEqual(own.items, [summary('here')])
  assert.deepEqual(await parent.call('anything/else', { sessionId: 'here' }), { sessionId: 'here' })
  const list = await parent.watch('workspace/follow')
  assert.deepEqual([...list], [{ type: 'baseline', value: lists(parent.host.workspaces) }])
  parent.host.streams.get('workspace/follow').end()
  await settled()
  assert.ok(list.over && list.failure === undefined)
})
