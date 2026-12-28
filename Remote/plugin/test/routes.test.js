import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { peek, serveFiles } from '../lib/routes.js'

/** Send `parts` one after the other to a server that peeks first and then reads the body as DSH does. */
async function through(parts, headers, limit = 100) {
  const server = createServer(async (request, response) => {
    const peeked = await peek(request, limit)
    response.end(JSON.stringify({ peeked: peeked?.toString(), read: await text(request) }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const sending = httpRequest({ port: server.address().port, method: 'POST', headers })
  const answered = once(sending, 'response')
  for (const part of parts) {
    sending.write(part)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  sending.end()
  const [response] = await answered
  const answer = JSON.parse(await text(response))
  server.close()
  return answer
}

test('a body can be read ahead and is still there afterwards', async () => {
  assert.deepEqual(await through(['{"a":1}'], { 'content-length': 7 }), { peeked: '{"a":1}', read: '{"a":1}' })
  assert.deepEqual(await through(['{"a"', ':1', '}'], { 'content-length': 7 }), { peeked: '{"a":1}', read: '{"a":1}' })
})

test('a body that is too large or of unknown size is left alone', async () => {
  assert.deepEqual(await through(['x'.repeat(101)], { 'content-length': 101 }), { read: 'x'.repeat(101) })
  assert.deepEqual(await through(['abc'], { 'transfer-encoding': 'chunked' }), { read: 'abc' })
  assert.deepEqual(await through([], { 'content-length': 0 }), { read: '' })
})

/** DSH's web server with our routes in front, and one device that has `/scratch/a.png`. */
async function serving({ kind = 'owner' } = {}) {
  const handlers = {}
  const asked = []
  const ctx = { on: (event, handler) => { handlers[event] = handler }, connection: { admit: () => ({ peer: { principal: { kind } } }) } }
  let left = 0
  const device = {
    info: { name: 'Studio' },
    fetch: async ({ method, target }) => {
      asked.push(`${method} ${target}`)
      const known = new URL(target, 'http://x').searchParams.get('path') === '/scratch/a.png'
      left++
      return { status: known ? 302 : 404, headers: [['location', known ? '?path=a&v=1' : 'https://evil.example/'], ['set-cookie', 'x=1']], body: (async function* () { yield Buffer.from('ok'); left-- })() }
    },
  }
  const notices = []
  const federation = {
    elsewhere: (_device, asked) => { notices.push(asked); return new Error('This is on Studio. Open it there') },
    requested: async (url, has) => {
      asked.push('requested')
      if (url.searchParams.get('sessionId') === 'there') return device
      return has !== undefined && await has(device, url.searchParams.get('path'), new AbortController().signal) ? device : undefined
    },
  }
  serveFiles(ctx, federation, assert.fail)
  const server = createServer((request, response) => {
    void handlers['connection/request'](request, response, async () => { response.end('local') })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const get = async (path, method = 'GET') => {
    const [response] = await once(httpRequest({ port: server.address().port, path, method }).end(), 'response')
    return { status: response.statusCode, headers: response.headers, body: await text(response) }
  }
  return { asked, notices, get, open: () => left, close: () => { server.close() } }
}

test('a picture that only a device has comes from there', async () => {
  const { asked, get, open, close } = await serving()
  const found = await get('/api/file?path=/scratch/a.png')
  assert.deepEqual([found.status, found.headers.location, found.headers['set-cookie'], found.body], [302, '?path=a&v=1', undefined, 'ok'])
  assert.match(found.headers['content-security-policy'], /sandbox/)
  assert.equal((await get('/api/file?path=/scratch/b.png')).body, 'local')
  assert.deepEqual(asked, [
    'requested', 'HEAD /api/file?path=%2Fscratch%2Fa.png', 'GET /api/file?path=/scratch/a.png',
    'requested', 'HEAD /api/file?path=%2Fscratch%2Fb.png',
  ])
  assert.equal(open(), 0, 'every answer was read to its end')
  close()
})

test('only a click on a file of a device says that it is elsewhere', async () => {
  const { notices, get, close } = await serving()
  // DSH looks for the apps for every file it shows.
  for (const path of ['/api/present.open', '/api/changes.open']) {
    const { status, body } = await get(`${path}?sessionId=there`)
    assert.deepEqual([status, body], [409, 'This is on Studio. Open it there'])
  }
  assert.deepEqual(notices, [false, false])
  await get('/api/present.open?sessionId=there', 'POST')
  assert.deepEqual(notices, [false, false, true])
  assert.equal((await get('/api/present.open?sessionId=here')).body, 'local')
  close()
})

test('nobody but the owner makes this Host ask a device', async () => {
  const { asked, get, close } = await serving({ kind: 'guest' })
  assert.equal((await get('/api/file?path=/scratch/a.png')).body, 'local')
  assert.deepEqual(asked, [])
  close()
})
