/** A paired phone works with the threads of this computer and of a device, over the tailnet of this Mac. */
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { after, before, test } from 'node:test'
import { asked, Day } from './day.mjs'
import { until } from './lab.mjs'
import { Phone } from './phone.mjs'
import { Thread } from './thread.mjs'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const isOnTailnet = Object.entries(networkInterfaces()).some(([name, addresses]) =>
  name.startsWith('utun') && addresses.some(({ address }) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)))

test('a phone on the tailnet', { skip: !isOnTailnet && 'this Mac is not on a tailnet' }, async (t) => {
  /** @type {Day} */
  let day
  /** @type {Phone} */
  let phone
  before(async () => { day = await Day.underway() })
  after(async () => {
    await phone?.close()
    await day?.end()
  })

  await t.test('is let in by a code, once', async () => {
    const { code } = await day.laptop.dsh.remote('invitePhone')
    phone = await Phone.start(day.lab.temporary, code)
    assert.equal((await phone.fetch('/api/session/list', { method: 'POST' })).status, 401)
    assert.equal((await phone.pair('wrong')).status, 403)
    const paired = await phone.pair()
    assert.equal(paired.status, 200)
    assert.equal((await paired.json()).name, (await day.laptop.state()).computer)
    assert.equal((await phone.pair()).status, 403)
    await until('the phone in the list', async () => (await day.laptop.state()).phones[0]?.name === 'Pocket')
  })

  await t.test('sees what is here and on the device', async () => {
    const { items } = await phone.call('session/list', { _request: {} })
    for (const thread of [day.thread, day.here]) assert.ok(items.some(item => item.sessionId === thread.id))
    const { value } = await phone.first('workspace/follow')
    assert.ok(value.items.some(item => item.title === 'Solar Tracker'))
    const { devices } = await phone.remote('state')
    assert.equal(devices[0].name, 'Studio')
    assert.ok(devices[0].workspaceIds.includes(day.solar))
  })

  await t.test('goes on with a thread of each', async () => {
    for (const { id } of [day.thread, day.here]) {
      const thread = new Thread(phone, id)
      assert.match(await thread.say('Hello from the bus'), /heard: Hello from the bus/)
      thread.close()
    }
  })

  await t.test('sends a picture and a file', async () => {
    for (const { id } of [day.thread, day.here]) {
      const thread = new Thread(phone, id)
      const upload = await phone.fetch(`/api/session/uploadFileBinary?${new URLSearchParams({ sessionId: id, name: 'notes.txt' })}`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'a note',
      })
      const { value: { receiptId } } = await upload.json()
      const content = [{ type: 'text', text: 'Look' }, { type: 'image', mediaType: 'image/png', data: PNG, name: 'photo.png' }, { type: 'file', receiptId }]
      await (await thread.prompt('Look', content)).reply()
      const sent = thread.events.findLast(event => event.type === 'user/message' && JSON.stringify(event).includes('notes.txt'))
      const { attachment } = JSON.parse(JSON.stringify(sent.data.message ?? sent.data)).content.find(part => part.type === 'image')
      assert.equal((await phone.call('session/attachment', { request: { sessionId: id, attachment } })).data, PNG)
      thread.close()
    }
  })

  await t.test('answers a question', async () => {
    const events = phone.stream('$events')
    const { value: { clientId } } = await events.next()
    for (const { id } of [day.thread, day.here]) {
      const thread = new Thread(phone, id)
      const turn = await thread.prompt('CHOOSE red blue')
      const question = await asked(events)
      const answers = [{ id: question.request.questions?.[0]?.id ?? 'which', selected: ['blue'] }]
      await phone.call('$events/result', { clientId, eventId: question.eventId, outcome: { kind: 'result', value: { answers } } })
      assert.match(await turn.reply(), /blue/)
      thread.close()
    }
  })

  await t.test('cannot use what is not for phones', async () => {
    for (const path of ['/api/settings/describe', '/api/file?path=/etc/hosts', '/api/llm/listProviders']) assert.equal((await phone.fetch(path, { method: 'POST' })).status, 403, path)
    for (const path of ['/', '/dsh-remote/forget', '/dsh-remote/invitePhone', '/open-in-app/open', '/api/%2e%2e/']) assert.equal((await phone.fetch(path, { method: 'POST' })).status, 404, path)
    await assert.rejects(phone.first('terminal/attach'), { code: 'dshRemote/forbidden' })
  })

  await t.test('is out as soon as it is removed', async () => {
    const thread = new Thread(phone, day.here.id)
    await thread.shown
    const [{ id }] = (await day.laptop.state()).phones
    await day.laptop.dsh.remote('forgetPhone', { phone: id })
    await until('the end of its streams', () => thread.failure)
    await assert.rejects(phone.call('session/list', { _request: {} }), { code: 'dshRemote/unpaired' })
    // With no phone, no port is open.
    await until('the port to close', () => new Promise((resolve) => {
      const socket = connect(phone.address, () => { socket.destroy(); resolve(false) }).on('error', () => { resolve(true) })
    }))
  })
})
