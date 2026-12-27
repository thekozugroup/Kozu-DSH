import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

registerHooks({
  resolve: (name, from, next) => name === '@deepseek-ai/dsh-tools'
    ? { url: 'data:text/javascript,export const defineTool = tool => tool', shortCircuit: true }
    : next(name, from),
})
const { applyMedia } = await import('../lib/media.js')
const { imageInfo } = await import('../lib/media/files.js')

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0000b080240040001011100ffd9', 'hex')
const MP4 = Buffer.concat([Buffer.from('00000018', 'hex'), Buffer.from('ftypmp42'), Buffer.alloc(16)])
const SECRET = 'grok-secret-token'

/** @type {Awaited<ReturnType<typeof setUp>>} */
let it
beforeEach(async () => { it = await setUp() })
afterEach(() => it.close())

async function setUp() {
  const dataDir = await mkdtemp(join(tmpdir(), 'quota-media-'))

  // A fake xAI: `answers` holds one queue of handlers per "METHOD path".
  const requests = []
  const answers = {}
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const key = `${request.method} ${request.headers['x-host']}${request.url}`
    requests.push({ key, token: request.headers.authorization, body: body === '' ? undefined : JSON.parse(body) })
    const queue = answers[key] ?? []
    const answer = queue.length > 1 ? queue.shift() : queue[0]
    if (answer === undefined) { response.writeHead(404).end(); return }
    if (typeof answer === 'function') { answer(response, request); return }
    const { status = 200, headers = {}, body: sent = '' } = answer
    response.writeHead(status, headers).end(Buffer.isBuffer(sent) || typeof sent === 'string' ? sent : JSON.stringify(sent))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const fetchFake = (address, init = {}) => {
    const url = new URL(address)
    return fetch(`http://127.0.0.1:${port}${url.pathname}`, { ...init, headers: { ...init.headers, 'x-host': url.host } })
  }

  // A fake engine: `accounts` in the order it prefers them.
  const listeners = new Set()
  const leases = []
  const engine = {
    accounts: ['a'],
    leases,
    hasAccount: () => engine.accounts.length > 0,
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    changed: () => { for (const listener of listeners) listener() },
    async lease(provider, { exclude = [], ...rest }) {
      assert.equal(provider, 'grok')
      const accountId = engine.accounts.find(id => !exclude.includes(id))
      if (accountId === undefined) throw Object.assign(new Error('internal words'), { name: 'LeaseError', code: engine.none ?? 'no_account', resetsAt: engine.resetsAt ?? null })
      const lease = { accountId, outcomes: [], rest }
      leases.push(lease)
      return { accountId, accessToken: `${SECRET}-${accountId}`, upstreamAccountId: null, done: outcome => lease.outcomes.push(outcome) }
    },
  }

  const tools = new Map()
  const taken = new Set()
  const warnings = []
  const effects = []
  const routes = []
  const ctx = {
    logger: { warn: text => warnings.push(text) },
    effect: (run) => { effects.push(run()) },
    inject: (_names, run) => { run(ctx) },
    connection: { fetch: { register: (route) => { routes.push(route); return () => {} } } },
    tools: {
      register(tool) {
        if (tools.has(tool.name) || taken.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered in this scope`)
        tools.set(tool.name, tool)
        return () => { tools.delete(tool.name) }
      },
    },
    workingDirectory: { ensure: async () => dataDir },
    fs: {
      resolve: async (path, { cwd }) => ({ displayPath: path, path: join(cwd ?? '/', path) }),
      stat: target => stat(target.path).then(info => ({ type: info.isFile() ? 'file' : 'directory' }), () => undefined),
      readBytes: (target, _signal, max) => readFile(target.path).then((bytes) => { assert.ok(bytes.length <= max); return bytes }),
    },
  }
  const records = []
  const start = (options = {}) => applyMedia(ctx, {
    engine, dataDir, record: use => records.push(use), fetch: fetchFake, ...options, times: { poll: 5, wait: 5_000, ...options.times },
  })
  const run = (name, args, signal = new AbortController().signal) =>
    tools.get(name).execute(args, { signal, agent: { session: { id: 's1' } } })
  const saved = () => readdir(join(dataDir, 'media')).catch(() => [])
  const close = async () => {
    for (const dispose of effects) dispose?.()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dataDir, { recursive: true, force: true })
    for (const lease of leases) assert.equal(lease.outcomes.length, 1, `lease of ${lease.accountId} is released once`)
    assert.equal(JSON.stringify([warnings, records]).includes(SECRET), false)
  }
  return { answers, close, ctx, dataDir, effects, engine, records, requests, routes, run, saved, start, taken, tools, warnings }
}

const NEW_IMAGE = 'POST api.x.ai/v1/images/generations'
const EDIT_IMAGE = 'POST api.x.ai/v1/images/edits'
const NEW_VIDEO = 'POST api.x.ai/v1/videos/generations'
const JOB = 'GET api.x.ai/v1/videos/job-1'
const FILE = 'GET vidgen.x.ai/out/video.mp4'
const image = bytes => ({ body: { data: [{ b64_json: bytes.toString('base64') }] } })
const limited = { status: 429, body: { error: { message: 'Too many', retry_after: 3600 } } }
const done = { body: { status: 'done', progress: 100, video: { url: 'https://vidgen.x.ai/out/video.mp4', duration: 8, respect_moderation: true } } }
const use = (model, account = 'a') => ({ source: 'grok', name: 'Grok', kind: 'subscription', model, account, tokens: null, price: null })
const count = key => it.requests.filter(request => request.key === key).length
const outcomes = () => it.engine.leases.map(lease => lease.outcomes[0].kind)
/** The message of a failure, which never has the token in it. */
const failure = async (promise) => {
  const error = await promise.then(() => assert.fail('It did not fail'), problem => problem)
  assert.equal(`${error.message} ${error.stack}`.includes(SECRET), false)
  return error
}

test('makes an image, saves it for the owner alone, and counts it once', async () => {
  it.start()
  it.answers[NEW_IMAGE] = [image(JPEG)]
  const value = await it.run('image_generate', { prompt: 'a red fox', aspect_ratio: '16:9', quality: 'low' })

  assert.deepEqual(it.requests, [{
    key: NEW_IMAGE, token: `Bearer ${SECRET}-a`,
    body: { model: 'grok-imagine-image-2.0', prompt: 'a red fox', response_format: 'b64_json', aspect_ratio: '16:9', quality: 'low' },
  }])
  assert.deepEqual({ ...value, name: '', path: '' }, { name: '', path: '', type: 'image/jpeg', bytes: JPEG.length, width: 1024, height: 576 })
  assert.equal(value.path, join(it.dataDir, 'media', value.name))
  assert.deepEqual(await readFile(value.path), JPEG)
  assert.equal((await stat(value.path)).mode & 0o777, 0o600)
  assert.equal((await stat(join(it.dataDir, 'media'))).mode & 0o777, 0o700)
  assert.deepEqual(it.records, [use('grok-imagine-image-2.0')])
  assert.deepEqual(it.engine.leases[0].outcomes, [{ kind: 'ok' }])
  assert.equal(it.engine.leases[0].rest.session, 's1')

  const { output } = it.tools.get('image_generate')
  assert.match(output.render({}, value)[0].text, /1024 × 576/)
  assert.equal('path' in output.presentationMeta({}, value), false)
})

test('edits the images it is given, and refuses what is not an image', async () => {
  it.start()
  await writeFile(join(it.dataDir, 'one.png'), PNG)
  await writeFile(join(it.dataDir, 'two.jpg'), JPEG)
  await writeFile(join(it.dataDir, 'notes.txt'), 'secret notes')
  it.answers[EDIT_IMAGE] = [image(PNG)]
  const [png, jpeg] = [PNG, JPEG].map((bytes, index) => ({ type: 'image_url', url: `data:image/${['png', 'jpeg'][index]};base64,${bytes.toString('base64')}` }))

  await it.run('image_generate', { prompt: 'add snow', images: ['one.png'] })
  assert.deepEqual(it.requests[0].body.image, png)
  await it.run('image_generate', { prompt: 'combine', images: ['one.png', 'two.jpg'] })
  assert.deepEqual(it.requests[1].body.images, [png, jpeg])

  await assert.rejects(it.run('image_generate', { prompt: 'x', images: ['notes.txt'] }), /notes\.txt is not a PNG, JPEG or WebP image/)
  await assert.rejects(it.run('image_generate', { prompt: 'x', images: ['gone.png'] }), /no file at gone\.png/)
  await assert.rejects(it.run('image_generate', { prompt: 'x', images: Array(6).fill('one.png') }), /at most 5/)
  await assert.rejects(it.run('image_generate', { prompt: ' ' }), /must not be empty/)
  assert.equal(it.requests.length, 2)
  assert.equal(it.records.length, 2)
})

test('makes a video on one account, asks until it is ready, and counts it once', async () => {
  it.start()
  it.engine.accounts = ['a', 'b']
  await writeFile(join(it.dataDir, 'one.png'), PNG)
  it.answers[NEW_VIDEO] = [{ body: { request_id: 'job-1' } }]
  it.answers[JOB] = [{ status: 202 }, { status: 503 }, { status: 429 }, { body: { status: 'pending', progress: 40 } }, done]
  it.answers[FILE] = [{ status: 502 }, { body: MP4 }]
  const value = await it.run('video_generate', { prompt: 'waves', image: 'one.png', duration: 5, resolution: '720p' })

  assert.deepEqual(it.requests[0].body, {
    model: 'grok-imagine-video-1.5', prompt: 'waves', duration: 5, resolution: '720p', image: { url: `data:image/png;base64,${PNG.toString('base64')}` },
  })
  assert.deepEqual(await readFile(value.path), MP4)
  assert.equal(count(NEW_VIDEO), 1)
  assert.deepEqual(new Set(it.requests.filter(({ key }) => key !== FILE).map(({ token }) => token)), new Set([`Bearer ${SECRET}-a`]))
  assert.deepEqual(it.requests.filter(({ key }) => key === FILE).map(({ token }) => token), [undefined, undefined], 'the download goes without the token')
  assert.deepEqual(it.records, [use('grok-imagine-video-1.5')])
  assert.deepEqual(outcomes(), ['ok'])
})

test('moves to another account only when nothing was made', async () => {
  it.start()
  it.engine.accounts = ['a', 'b']
  it.answers[NEW_IMAGE] = [limited, image(PNG)]
  await it.run('image_generate', { prompt: 'x' })
  assert.deepEqual(it.requests.map(({ token }) => token), [`Bearer ${SECRET}-a`, `Bearer ${SECRET}-b`])
  assert.deepEqual(outcomes(), ['rate_limited', 'ok'])
  assert.ok(Math.abs(it.engine.leases[0].outcomes[0].retryAt - Date.now() - 3_600_000) < 5_000)
  assert.deepEqual(it.records, [use('grok-imagine-image-2.0', 'b')])
})

test('says when the quota is used up or the sign-in is refused, without counting it', async () => {
  it.start()
  it.answers[NEW_IMAGE] = [limited]
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /quota is used up\. It starts again/)
  assert.equal(it.requests.length, 1)

  it.answers[NEW_IMAGE] = [{ status: 401, body: { error: `bad token ${SECRET}-a` } }]
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /did not accept this account’s sign-in/)
  assert.equal(it.requests.length, 2)
  assert.deepEqual(outcomes(), ['rate_limited', 'aborted'], 'a chat may still work with this sign-in')

  it.engine.accounts = ['a', 'b']
  it.answers[NEW_IMAGE] = [{ status: 401 }, image(PNG)]
  await it.run('image_generate', { prompt: 'x' })
  assert.deepEqual(outcomes().slice(2), ['aborted', 'ok'])
  it.records.length = 0
  assert.deepEqual(it.records, [])
})

test('puts each reason for having no account in plain words', async () => {
  it.start()
  it.engine.lease = async () => { throw Object.assign(new Error('internal words'), { code: it.engine.none, resetsAt: Date.now() + 60_000 }) }
  for (const [code, words] of Object.entries({
    no_account: /No Grok account is connected/, all_paused: /is paused/, needs_login: /sign in again/, limited: /quota is used up\. It starts again/, other: /could not use your Grok account/,
  })) {
    it.engine.none = code
    assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, words)
  }
  assert.equal(it.requests.length, 0)
})

test('never sends a generation twice when it may have been made', async () => {
  it.start({ times: { image: 60, start: 60 } })
  it.engine.accounts = ['a', 'b']
  const cases = [
    { status: 500, body: 'oops' }, { status: 503 }, { status: 408 },
    response => response.destroy(),
    () => {},
    { body: 'not json' },
  ]
  for (const [key, tool] of [[NEW_IMAGE, 'image_generate'], [NEW_VIDEO, 'video_generate']]) {
    for (const answer of cases) {
      it.requests.length = it.records.length = 0
      it.answers[key] = [answer]
      assert.match((await failure(it.run(tool, { prompt: 'x' }))).message, /did not send it again/)
      assert.equal(it.requests.length, 1)
      assert.equal(it.records.length, 1, 'it may have used quota, so it counts once')
    }
  }
  assert.deepEqual(new Set(outcomes()), new Set(['failed']))
})

test('does not count what xAI never saw', async () => {
  it.start({ fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) } })
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /could not be reached/)
  assert.deepEqual(it.records, [])
})

test('does not follow xAI elsewhere with the token', async () => {
  it.start()
  it.answers[NEW_IMAGE] = it.answers[JOB] = [{ status: 307, headers: { location: '/elsewhere' } }]
  it.answers[NEW_VIDEO] = [{ body: { request_id: 'job-1' } }]
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /did not accept the request \(307\)/)
  await failure(it.run('video_generate', { prompt: 'x' }))
  assert.deepEqual(it.requests.map(({ key }) => key), [NEW_IMAGE, NEW_VIDEO, JOB])
  assert.equal(it.records.length, 1)
})

test('says when a prompt is refused', async () => {
  it.start()
  it.answers[NEW_IMAGE] = [{ status: 400, body: { error: { message: `Rejected by content moderation ${SECRET}-a` } } }]
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /refused this prompt.*It said: Rejected by content moderation …/)
  it.answers[NEW_IMAGE] = [{ status: 422, body: { error: 'x'.repeat(5000) } }]
  assert.ok((await failure(it.run('image_generate', { prompt: 'x' }))).message.length < 400)
  assert.deepEqual(it.records, [])

  it.answers[NEW_IMAGE] = [{ body: { data: [{}] } }]
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /safety filter/)
  it.answers[NEW_VIDEO] = [{ body: { request_id: 'job-1' } }]
  it.answers[JOB] = [{ body: { status: 'done', video: { url: '', respect_moderation: false } } }]
  assert.match((await failure(it.run('video_generate', { prompt: 'x' }))).message, /safety filter/)
  it.answers[JOB] = [{ body: { status: 'failed', error: { code: 'internal_error', message: 'broke' } } }]
  const { message } = await failure(it.run('video_generate', { prompt: 'x' }))
  assert.match(message, /could not make the video. It said: broke/)
  assert.doesNotMatch(message, /job_id/)
  assert.equal(it.records.length, 3, 'xAI accepted these')
  assert.deepEqual(await it.saved(), [])
})

test('stops when it is told to, and does not send again', async () => {
  it.start()
  const stop = new AbortController()
  it.answers[NEW_IMAGE] = [() => stop.abort({ kind: 'user' })]
  const error = await failure(it.run('image_generate', { prompt: 'x' }, stop.signal))
  assert.equal(error.name, 'AbortError')
  assert.equal(it.requests.length, 1)
  assert.equal(it.records.length, 1)
  assert.deepEqual(outcomes(), ['aborted'])

  await assert.rejects(it.run('image_generate', { prompt: 'x' }, stop.signal), reason => reason === stop.signal.reason)
  assert.equal(it.requests.length, 1)
})

test('gives the job of a video it stopped waiting for, and can fetch it later', async () => {
  it.start({ times: { wait: 40 } })
  it.answers[NEW_VIDEO] = [{ body: { request_id: 'job-1' } }]
  it.answers[JOB] = [{ status: 202 }]
  assert.match((await failure(it.run('video_generate', { prompt: 'x' }))).message, /not ready after.*job_id "job-1"/)

  const stop = new AbortController()
  it.answers[JOB] = [(response) => { response.writeHead(202).end(); stop.abort() }]
  const error = await failure(it.run('video_generate', { prompt: 'x' }, stop.signal))
  assert.equal(error.name, 'AbortError')
  assert.match(error.message, /job_id "job-1"/)
  assert.equal(it.records.length, 2)

  // Another account does not know the job, and that is no fault of it.
  it.engine.accounts = ['b', 'a']
  it.answers[JOB] = [{ status: 404 }, done]
  it.answers[FILE] = [{ body: MP4 }]
  const value = await it.run('video_generate', { prompt: 'x', job_id: 'job-1' })
  assert.deepEqual(await readFile(value.path), MP4)
  assert.equal(count(NEW_VIDEO), 2)
  assert.equal(it.records.length, 2, 'fetching is not a use')
  assert.deepEqual(outcomes().slice(2), ['aborted', 'ok'])

  it.answers[JOB] = [{ status: 404 }]
  assert.match((await failure(it.run('video_generate', { prompt: 'x', job_id: 'job-1' }))).message, /None of the Grok accounts/)
})

test('keeps to the account of a video when its token runs out', async () => {
  it.start()
  it.answers[NEW_VIDEO] = [{ body: { request_id: 'job-1' } }]
  it.answers[JOB] = [{ status: 401 }, done]
  it.answers[FILE] = [{ body: MP4 }]
  await it.run('video_generate', { prompt: 'x' })
  assert.deepEqual(outcomes(), ['aborted', 'ok'])

  // Now the engine prefers another account after the refusal.
  it.requests.length = 0
  it.answers[JOB] = [(response) => { it.engine.accounts = ['b', 'a']; response.writeHead(401).end() }, done]
  await it.run('video_generate', { prompt: 'x' })
  assert.deepEqual(new Set(it.requests.filter(({ key }) => key !== FILE).map(({ token }) => token)), new Set([`Bearer ${SECRET}-a`]))

  // And now the account is gone.
  it.engine.accounts = ['a', 'b']
  it.answers[JOB] = [(response) => { it.engine.accounts = ['b']; response.writeHead(401).end() }]
  assert.match((await failure(it.run('video_generate', { prompt: 'x' }))).message, /job_id "job-1"/)
  assert.equal(it.records.length, 3)
})

test('downloads only from xAI, and not more than it may', async () => {
  it.start({ sizes: { video: 40 } })
  it.answers[NEW_VIDEO] = [{ body: { request_id: 'job-1' } }]
  for (const url of ['http://vidgen.x.ai/out/video.mp4', 'https://evilx.ai/a', 'https://x.ai.evil.test/a', 'https://vidgen.x.ai:8443/a', 'file:///etc/passwd', 'nonsense']) {
    it.answers[JOB] = [{ body: { status: 'done', video: { url } } }]
    assert.match((await failure(it.run('video_generate', { prompt: 'x' }))).message, /does not download from/)
  }
  it.answers[JOB] = [done]
  it.answers[FILE] = [{ body: Buffer.concat([MP4, Buffer.alloc(100)]) }]
  assert.match((await failure(it.run('video_generate', { prompt: 'x' }))).message, /sent more than/)
  it.answers[FILE] = [{ body: '<html>' }]
  assert.match((await failure(it.run('video_generate', { prompt: 'x' }))).message, /not an MP4/)
  it.answers[NEW_IMAGE] = [image(Buffer.from('<svg onload=alert(1)>'))]
  assert.match((await failure(it.run('image_generate', { prompt: 'x' }))).message, /not a PNG, JPEG or WebP/)
  assert.deepEqual(await it.saved(), [])
})

test('offers the tools only while Grok is connected, under another name when theirs is taken', async () => {
  it.engine.accounts = []
  it.taken.add('image_generate')
  it.start()
  assert.deepEqual([...it.tools.keys()], [])
  it.engine.accounts = ['a']
  it.engine.changed()
  it.engine.changed()
  assert.deepEqual([...it.tools.keys()], ['quota_image_generate', 'video_generate'])
  it.engine.accounts = []
  it.engine.changed()
  assert.deepEqual([...it.tools.keys()], [])

  it.taken.add('quota_image_generate')
  it.engine.accounts = ['a']
  it.engine.changed()
  assert.deepEqual([...it.tools.keys()], ['video_generate'])
  assert.equal(it.warnings.length, 1)
  for (const dispose of it.effects.splice(0)) dispose()
  assert.deepEqual([...it.tools.keys()], [])
})

test('gives every model a schema it accepts', () => {
  it.start()
  const allowed = new Set(['type', 'enum', 'description', 'items', 'required', 'properties', 'additionalProperties'])
  const check = (schema) => {
    for (const [key, value] of Object.entries(schema)) {
      assert.ok(allowed.has(key), key)
      if (key === 'items') check(value)
      if (key === 'properties') Object.values(value).forEach(check)
    }
  }
  for (const { parameters, output } of it.tools.values()) {
    Object.values(parameters).forEach(check)
    check(output.schema)
  }
})

test('the page gets the files made here and nothing else', async () => {
  it.start()
  it.answers[NEW_IMAGE] = [image(JPEG)]
  const { name } = await it.run('image_generate', { prompt: 'x' })
  const [route] = it.routes
  // DSH itself answers 403 to anyone but the owner on these routes.
  assert.deepEqual([route.path, route.methods], ['/api/quota/media', ['GET']])
  const ask = name => route.fetch(new Request(`http://app/api/quota/media?name=${encodeURIComponent(name)}`))

  const good = await ask(name)
  assert.equal(good.status, 200)
  assert.equal(good.headers.get('content-type'), 'image/jpeg')
  assert.equal(good.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await good.arrayBuffer()), JPEG)

  const folder = join(it.dataDir, 'media')
  await writeFile(join(it.dataDir, 'usage.json'), 'private')
  await writeFile(join(folder, 'other.png'), PNG)
  await symlink(join(it.dataDir, 'usage.json'), join(folder, 'image-20260101000000-0123456789ab.png'))
  await mkdir(join(folder, 'image-20260101000000-0123456789ac.png'))
  for (const bad of [
    '', 'other.png', '../usage.json', '../media/' + name, `${name}/`, `${name}\n`, `${name}\0`, 'image-20260101000000-0123456789ab.png',
    'image-20260101000000-0123456789ac.png', 'image-20260101000000-0123456789ad.png', join(folder, name),
  ]) assert.equal((await ask(bad)).status, 404, bad)
})

test('reads the size of each kind of image', () => {
  assert.deepEqual(imageInfo(PNG), { type: 'image/png', width: 1, height: 1 })
  assert.deepEqual(imageInfo(JPEG), { type: 'image/jpeg', width: 1024, height: 576 })
  const webp = (kind, tail) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.from(kind), Buffer.alloc(4), Buffer.from(tail, 'hex')])
  assert.deepEqual(imageInfo(webp('VP8X', '000000003f06005703000000')), { type: 'image/webp', width: 1600, height: 856 })
  assert.deepEqual(imageInfo(webp('VP8 ', '000000 9d012a 4006 5803'.replaceAll(' ', ''))), { type: 'image/webp', width: 1600, height: 856 })
  assert.deepEqual(imageInfo(webp('VP8L', '2f3fc6d500')), { type: 'image/webp', width: 1600, height: 856 })
  for (const bad of ['', 'GIF89a', '<svg>']) assert.equal(imageInfo(Buffer.from(bad)), null)
  for (let end = 0; end < 24; end++) assert.equal(imageInfo(PNG.subarray(0, end)), null)
  assert.equal(imageInfo(JPEG.subarray(0, 24)), null)
})
