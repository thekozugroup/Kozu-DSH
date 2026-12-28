/** More than one device and more than one Parent. The tests build on each other. */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Day, plugged, rows } from './day.mjs'
import { until } from './lab.mjs'
import { Thread } from './thread.mjs'

/** @type {Day} */
let day
before(async () => { day = await Day.underway() })
after(() => day?.end())

test('two devices and two Parents do not mix', async () => {
  const [mini, desk] = await Promise.all([
    day.lab.child('Mini').then(child => child.start()),
    // A provider without a key cannot be shared, so its threads get the first one that can.
    day.lab.parent('desk', rows(day.model, { provider: 'deepseek-official', model: 'deepseek-chat' }, plugged)).then(parent => parent.start()),
  ])
  const other = await day.laptop.pair(mini)
  const twin = await day.project(other, 'Solar Tracker')
  assert.deepEqual(await readdir(mini.projects), ['Solar-Tracker'])
  const thread = await Thread.create(day.laptop.dsh, twin)
  assert.match(await thread.say('RUN pwd'), new RegExp(join(mini.projects, 'Solar-Tracker')))
  thread.close()
  assert.ok(!(await day.laptop.device('Studio')).sessionIds.includes(thread.id))

  await desk.pair(day.studio)
  await until('what is shared', async () => (await desk.state()).providers.length > 0)
  assert.deepEqual((await desk.state()).providers, [{ id: 'mock', name: 'Mock', shared: true, hosted: false, local: true, lends: false }])
  await until('the project', async () => (await desk.dsh.first('workspace/follow')).value.items.some(item => item.workspaceId === day.solar))
  const own = await Thread.create(desk.dsh, day.solar)
  assert.match(await own.say('Which model?'), /^mock-large heard/)
  own.close()
  const follow = new Thread(desk.dsh, day.thread.id)
  assert.match(await follow.say('From the desk'), /heard: From the desk/)
  follow.close()
  await day.thread.until('the same message here', event => event.type === 'user/message' && JSON.stringify(event).includes('From the desk'))
  await day.laptop.dsh.remote('forget', { device: other })
  assert.ok(!(await day.workspaces()).items.some(item => item.workspaceId === twin))
  assert.match(await mini.run('status'), /Paired\s+with nothing yet/)
  await Promise.all([mini.stop(), desk.stop()])
})

test('forgetting a device takes all of it away, and nothing from it', async () => {
  day.thread.close()
  await day.laptop.dsh.remote('forget', { device: day.id })
  assert.deepEqual((await day.laptop.state()).devices, [])
  assert.deepEqual((await day.workspaces()).items.map(item => item.title), ['local-notes'])
  assert.ok(!(await day.sessions()).some(item => item.sessionId === day.thread.id))
  assert.match(await day.here.say('Still here?'), /heard: Still here/)
  assert.ok(existsSync(join(day.studio.projects, 'Solar-Tracker', 'notes.txt')))
})
