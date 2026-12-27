import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FakeDevice, Parent, settled } from './fakes.js'

const approval = { type: 'waterfall', eventId: 'q1', agentId: 'there', event: 'approval/request', request: { tool: 'bash' } }
const yes = { kind: 'result', value: 'allowed-once' }

async function asked() {
  const studio = new FakeDevice('studio')
  studio.answers['$events/result'] = () => undefined
  const parent = new Parent({}, { devices: [studio] })
  let windows = 0
  parent.host.first['$events'] = () => ({ type: 'ready', clientId: `window-${++windows}` })
  const [first, second] = [await parent.watch('$events'), await parent.watch('$events')]
  studio.streams.get('$events').push(approval)
  await settled()
  return { studio, parent, first, second, answer: (clientId, outcome) => parent.call('$events/result', { clientId, eventId: 'q1', outcome }) }
}

test('the first answer goes to the device, and every other window loses the card', async () => {
  const { studio, first, second, answer } = await asked()
  assert.deepEqual([first.at(-1), second.at(-1)], [approval, approval])
  await answer('window-1', yes)
  await settled()
  assert.deepEqual(studio.asked('$events/result'), [{ clientId: 'studio-client', eventId: 'q1', outcome: yes }])
  assert.deepEqual(first.at(-1), approval)
  assert.deepEqual(second.at(-1), { type: 'cancel', eventId: 'q1' })
})

test('a window that fails to show a card does not deny the request', async () => {
  const { studio, parent, answer } = await asked()
  await answer('window-1', { kind: 'rejected', error: { code: 'gateway/internal' } })
  await answer('window-2', { kind: 'next' })
  assert.deepEqual(studio.asked('$events/result'), [])
  const late = await parent.watch('$events')
  assert.deepEqual(late.at(-1), approval, 'a window that opens later still shows it')
  await answer('window-3', { kind: 'rejected', error: { code: 'ASK_CANCELLED' } })
  assert.equal(studio.asked('$events/result').length, 1, 'the person declining is an answer')
})

test('a card leaves with its device and returns with it', async () => {
  const { studio, parent, first } = await asked()
  studio.leave(parent.federation)
  await settled()
  assert.deepEqual(first.at(-1), { type: 'cancel', eventId: 'q1' })
  studio.return(parent.federation)
  await settled()
  studio.streams.get('$events').push(approval)
  await settled()
  assert.deepEqual(first.at(-1), approval)
})

test('answers to questions of this computer stay here', async () => {
  const { studio, parent } = await asked()
  parent.host.answers['$events/result'] = () => 'own'
  assert.equal(await parent.call('$events/result', { clientId: 'window-1', eventId: 'local', outcome: yes }), 'own')
  assert.deepEqual(studio.asked('$events/result'), [])
})

test('a card comes back when its answer did not reach the device', async () => {
  const { studio, first, second, answer } = await asked()
  delete studio.answers['$events/result']
  await answer('window-1', yes)
  await settled()
  assert.deepEqual(first.slice(-2), [approval, { type: 'emit', event: 'dshRemote/notice', args: [{ text: 'STUDIO did not get your answer, so it asks again.' }] }])
  assert.deepEqual(second.slice(-3, -1), [{ type: 'cancel', eventId: 'q1' }, approval])
  studio.answers['$events/result'] = () => undefined
  await answer('window-2', yes)
  assert.equal(studio.asked('$events/result').length, 2)
})

test('an answer that is lost with the connection is not asked for twice', async () => {
  const { studio, parent, first, answer } = await asked()
  let lose
  studio.call = () => new Promise((resolve) => { lose = () => { resolve({ ok: false, error: { code: 'dshRemote/offline', message: 'gone', details: {} } }) } })
  await answer('window-1', yes)
  studio.leave(parent.federation)
  const before = first.length
  lose()
  await settled()
  assert.equal(first.length, before, 'the device asks again by itself')
})

test('a device can neither take over nor withdraw a question of another one', async () => {
  const { studio, parent, first, answer } = await asked()
  const rogue = new FakeDevice('rogue')
  rogue.answers['$events/result'] = () => undefined
  parent.federation.update(rogue)
  await settled()
  const before = first.length
  rogue.streams.get('$events').push({ ...approval, agentId: 'rogue-thread', request: { tool: 'other' } })
  rogue.streams.get('$events').push({ type: 'cancel', eventId: 'q1' })
  await settled()
  assert.equal(first.length, before)
  await answer('window-1', yes)
  await settled()
  assert.deepEqual([studio.asked('$events/result').length, rogue.asked('$events/result').length], [1, 0])
})
