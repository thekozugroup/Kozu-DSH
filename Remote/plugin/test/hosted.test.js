import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { Hosted } from '../lib/hosted.js'

const ORIGINAL = Symbol.for('cordis.original')
const IMAGE = { attachmentId: 'sha256:1', width: 90, height: 60 }

/** A DSH with one provider that says what it was asked, and an image of its own. */
function dsh() {
  const calls = []
  const store = Object.create({
    readImageRequest: async ref => ({ data: Buffer.from('own'), of: ref.attachmentId }),
    imageHostPath: ref => `/own/${ref.attachmentId}`,
  })
  const ctx = {
    calls, store,
    get: name => name === 'attachments' ? { [ORIGINAL]: store } : undefined,
    llm: {
      imageRequestTarget: (_provider, _model, { width, height }) => ({ width: width / 2, height: height / 2 }),
      async* stream({ signal, ...options }) {
        const call = { ...options, aborted: false }
        calls.push(call)
        signal.addEventListener('abort', () => { call.aborted = true })
        await sleep(5)
        const image = await store.readImageRequest(IMAGE, {}).catch(error => ({ data: error.message }))
        yield { type: 'text-delta', text: `${image.data} at ${store.imageHostPath(IMAGE)}` }
        if (options.messages === 'wait') await new Promise(resolve => signal.addEventListener('abort', resolve))
        if (options.messages === 'break') throw new Error('a listener failed')
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  return ctx
}

async function begin(t) {
  const ctx = dsh()
  const logged = []
  const hosted = new Hosted({ ctx, log: (text) => { logged.push(text) } })
  t.after(() => { hosted.stop() })
  const { baseUrl, key, headers } = await hosted.upstream('grok é/')
  assert.deepEqual(headers, [])
  const ask = (what, body, more = {}) => fetch(`${baseUrl}/${what}`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body), ...more })
  return { ctx, hosted, ask, baseUrl, logged }
}

/** What a device reads: a chunk in each line, and empty lines in between. */
const chunksOf = text => text.split('\n').filter(Boolean).map(line => JSON.parse(line))

test('a call from a device is made here, with the images the device sent', async (t) => {
  const { ctx, hosted, ask } = await begin(t)
  const images = { 'sha256:1': { path: '/there/1.png', version: { mediaType: 'image/png', data: Buffer.from('theirs').toString('base64') } } }
  const [theirs, own] = await Promise.all([
    ask('stream', { request: { provider: 'another', model: 'm', messages: [], sessionId: 's' }, images }).then(answer => answer.text()),
    // At the same time, a session here reads its own image with the same id.
    ctx.store.readImageRequest(IMAGE),
  ])
  assert.deepEqual(chunksOf(theirs), [{ type: 'text-delta', text: 'theirs at /there/1.png' }, { type: 'finish', reason: { kind: 'stop' } }])
  assert.deepEqual(ctx.calls, [{ provider: 'grok é/', model: 'm', messages: [], sessionId: 's', aborted: false }], 'only the provider it is about')
  assert.equal(String(own.data), 'own')
  assert.equal(String((await ctx.store.readImageRequest(IMAGE)).data), 'own')
  hosted.stop()
  assert.deepEqual(Object.keys(ctx.store), [], 'and nothing of it stays behind')
})

test('a device never gets an image of this computer', async (t) => {
  const { ask } = await begin(t)
  for (const images of [undefined, null, {}, { 'sha256:1': {} }]) {
    const [{ text }] = chunksOf(await (await ask('stream', { request: { messages: [] }, images })).text())
    assert.equal(text, 'The device did not send the image sha256:1 at undefined')
  }
})

test('a device learns how large an image should be', async (t) => {
  const { ask } = await begin(t)
  assert.deepEqual(await (await ask('sizes', { model: 'm', images: [IMAGE] })).json(), [{ width: 45, height: 30 }])
})

test('the provider hears when nobody waits for the answer any more', async (t) => {
  const { ctx, ask, logged } = await begin(t)
  const left = new AbortController()
  const answer = await ask('stream', { request: { messages: 'wait' } }, { signal: left.signal })
  assert.equal(answer.status, 200, 'the device hears at once that the call arrived')
  while (ctx.calls.length === 0) await sleep(1)
  left.abort()
  while (!ctx.calls[0].aborted) await sleep(1)
  await sleep(5)
  assert.deepEqual(logged, [])
})

test('an answer that breaks off does not look complete', async (t) => {
  const { ask, logged } = await begin(t)
  const answer = await ask('stream', { request: { messages: 'break' } })
  await assert.rejects(answer.text())
  assert.deepEqual(logged, ['a model call from a device failed: a listener failed'])
})

test('nobody else gets in, and nonsense gets an answer', async (t) => {
  const { ask, baseUrl } = await begin(t)
  for (const headers of [{}, { authorization: 'Bearer x' }]) {
    assert.equal((await fetch(`${baseUrl}/stream`, { method: 'POST', headers, body: '{}' })).status, 401)
  }
  assert.equal((await ask('else', {})).status, 404)
  assert.equal((await ask('stream', undefined, { body: '{' })).status, 400)
  assert.equal((await ask('sizes', {})).status, 500)
})
