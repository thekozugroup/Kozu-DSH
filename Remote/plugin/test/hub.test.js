import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LinkLost } from '../lib/failure.js'
import { encode, Frames, Hub } from '../lib/hub.js'

const until = async (check) => {
  for (let tries = 0; tries < 400; tries++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`waited for ${check}`)
}

let hub
const seen = { log: [], ready: 0, troubles: [], guests: [] }
before(async () => {
  hub = new Hub({
    command: process.execPath, args: [fileURLToPath(new URL('fake-hub.js', import.meta.url))],
    log: text => seen.log.push(text), ready: () => { seen.ready++ }, changed: () => {}, forgotten: () => {},
    trouble: () => { seen.troubles.push(hub.problem) }, invited: guest => seen.guests.push(guest), uninvited: id => seen.guests.push(id),
    credentials: async (provider, device) => ({ baseUrl: `http://${provider}.${device}`, headers: [] }),
  })
  hub.start()
  await until(() => hub.devices.size === 1)
})
after(() => hub.stop())

const studio = () => hub.devices.get('studio')
const open = (endpoint, signal = new AbortController().signal) => studio().open(endpoint, {}, { signal })
const collect = async (stream) => { const items = []; for await (const item of stream) items.push(item); return items }

test('frames survive any way of being cut', () => {
  const whole = Buffer.concat([encode(1, 100, Buffer.from('hello')), encode(2, 120, Buffer.alloc(0)), encode(3, 100, Buffer.alloc(300, 7))])
  for (const size of [1, 2, 7, 9, 10, 100, whole.length]) {
    const frames = new Frames()
    const read = []
    for (let at = 0; at < whole.length; at += size) read.push(...frames.push(whole.subarray(at, at + size)))
    assert.deepEqual(read.map(frame => [frame.channel, frame.kind, frame.payload.length]), [[1, 100, 5], [2, 120, 0], [3, 100, 300]], `cut every ${size}`)
  }
  assert.throws(() => new Frames().push(Buffer.alloc(9)), /not a frame/)
})

test('a call, a refusal and an unknown device', async () => {
  assert.deepEqual(await studio().call('echo', { args: { ä: 1 } }), { ok: true, value: { args: { ä: 1 } } })
  assert.equal((await studio().call('refuse', {})).error.code, 'dshRemote/forbidden')
  assert.equal(await hub.pair('good'), 'studio')
  await assert.rejects(hub.pair('bad'), { code: 'dshRemote/pairing-code' })
  assert.deepEqual(await hub.request({ op: 'forget', device: 'studio' }), { told: true })
})

test('streams end, break and are given up', async () => {
  assert.deepEqual(await collect(await open('count')), [1, 2, 3])
  await assert.rejects(collect(await open('break')), LinkLost)
  const stop = new AbortController()
  const items = []
  for await (const item of await open('hang', stop.signal)) { items.push(item); stop.abort() }
  assert.deepEqual(items, [1])
  await until(() => studio().info.name === 'closed hang')
})

test('an upload goes no faster than the hub takes it', async () => {
  let given = 0
  const body = (async function* () { for (; given < 20; given++) yield Buffer.alloc(1000) })()
  const started = Date.now()
  const reply = await studio().fetch({ method: 'POST', target: '/x', headers: [], body })
  assert.deepEqual((await collect(reply.body)).map(String), ['20000'])
  assert.ok(Date.now() - started >= 90, 'one frame at a time')
})

test('the hub gets the credentials it asks for', async () => {
  void hub.request({ op: 'invite' }).catch(() => {})
  await until(() => studio().info.name.startsWith('{'))
  assert.deepEqual(JSON.parse(studio().info.name), { op: 'answer', id: 7, value: { baseUrl: 'http://mock.studio', headers: [] } })
})

test('the hub tells who follows an invitation, and when nobody can any more', async () => {
  await until(() => seen.guests.length === 2)
  assert.deepEqual(seen.guests, [{ invitation: 1, name: 'Mini' }, 1])
})

test('a program that cannot start is a problem, not the end of the Host', async () => {
  for (const [command, reason] of [['/nowhere/dsh-remote', /ENOENT/], ['', /cannot be empty/], ['bad\0name', /null bytes/]]) {
    const troubles = []
    const broken = new Hub({ command, log: () => {}, trouble: () => { troubles.push(broken.problem) } })
    broken.start()
    await until(() => troubles.length === 1)
    assert.match(troubles[0], reason)
    await assert.rejects(broken.request({ op: 'invite' }), { code: 'dshRemote/hub' })
    await broken.stop()
  }
})

test('a hub that dies takes its streams along and comes back', async () => {
  const stream = await open('hang')
  const lost = assert.rejects(collect(stream), LinkLost)
  assert.equal((await studio().call('crash', {})).error.code, 'dshRemote/offline')
  await lost
  assert.equal(studio().online, false)
  assert.equal(hub.problem, 'something is wrong')
  await assert.rejects(hub.pair('good'), { code: 'dshRemote/hub' })
  await until(() => seen.ready === 2 && studio().online)
  assert.equal(hub.problem, undefined)
  assert.deepEqual(await collect(await open('count')), [1, 2, 3])
  assert.deepEqual(seen.troubles, ['something is wrong', undefined])
})
