/** What happens when a connection breaks, or when either side is gone for a while. The tests build on each other. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Day, ICON, KEY, refuses } from './day.mjs'
import { sleep, until } from './lab.mjs'
import { Thread } from './thread.mjs'

/** @type {Day} */
let day
before(async () => { day = await Day.underway() })
after(() => day?.end())

test('DSH on the device restarts from here', async () => {
  const { hostGeneration } = await day.laptop.device('Studio')
  await day.laptop.dsh.remote('restartHost', { device: day.id })
  await until('the new start', async () => {
    const device = await day.laptop.device('Studio')
    return device.online && device.hostGeneration > hostGeneration
  }, 40_000)
  assert.match(await day.thread.say('And again?'), /heard: And again/)
})

test('a break in the connection loses nothing', async () => {
  const turn = await day.thread.prompt('SLOW 16')
  await sleep(1200)
  await day.laptop.cut()
  await until('the break', async () => !(await day.laptop.device('Studio')).linked)
  await assert.rejects(day.laptop.dsh.call('session/rename', { request: { sessionId: day.thread.id, title: 'x' } }), refuses('dshRemote/offline'))
  assert.match(await turn.reply(), /word1 .*word16/)
  assert.ok(day.thread.reopened > 0)
})

test('a thread waits for a Parent that is away, and then goes on', async () => {
  await day.thread.prompt('RUN sleep 1; echo survived')
  day.thread.close()
  await day.laptop.stop('SIGKILL')
  await sleep(2500)
  await day.laptop.start()
  day.thread = new Thread(day.laptop.dsh, day.thread.id)
  await day.thread.until('the answer', event => event.type === 'assistant/message' && JSON.stringify(event).includes('The command answered: survived'), 40_000)
})

test('a device that may keep the keys works on without the Parent', async () => {
  await day.laptop.dsh.remote('trust', { device: day.id, trusted: true })
  await until('the key', () => readFileSync(join(day.studio.state, 'child', 'supplies.json'), 'utf8').includes(KEY))
  await day.thread.prompt('RUN sleep 1; echo alone')
  day.thread.close()
  await day.laptop.stop('SIGKILL')
  const there = day.studio.dsh()
  const thread = new Thread(there, day.thread.id)
  await thread.until('the answer', event => event.type === 'assistant/message' && JSON.stringify(event).includes('The command answered: alone'), 40_000)
  thread.close()
  await there.close()
})

test('a device that is away keeps its place in the sidebar', async () => {
  await day.studio.stop()
  await day.laptop.start()
  assert.deepEqual((await day.workspaces()).items.map(item => item.title).sort(), ['Solar Tracker', 'local-notes'])
  assert.ok((await day.sessions()).some(item => item.sessionId === day.thread.id && !item.running))
  const device = await day.laptop.device('Studio')
  assert.ok(!device.online && device.trusted && device.icon.name === ICON)
  for (const trusted of [false, true]) await day.laptop.dsh.remote('trust', { device: day.id, trusted })
  assert.equal((await day.laptop.device('Studio')).keys, 'sent', 'what it has is open until it is back')
  await assert.rejects(day.laptop.dsh.call('session/create', { request: { workspaceId: day.solar } }), refuses('dshRemote/offline'))
  await day.studio.start()
  await until('the return', async () => (await day.laptop.device('Studio')).keys === 'stored')
  day.thread = new Thread(day.laptop.dsh, day.thread.id)
  assert.match(await day.thread.say('Welcome back'), /heard: Welcome back/)
})

test('the keys leave the device with the trust', async () => {
  await day.laptop.dsh.remote('trust', { device: day.id, trusted: false })
  await until('no key', () => !readFileSync(join(day.studio.state, 'child', 'supplies.json'), 'utf8').includes(KEY))
  await until('the word of it', async () => (await day.laptop.device('Studio')).keys === undefined)
})
