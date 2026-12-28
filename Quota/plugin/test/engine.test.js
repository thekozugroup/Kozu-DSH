import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bundle, codexToken, codexUsage, DAY, FIVE_HOURS, folder, grokToken, HOUR, Mac, MINUTE, WEEK } from './engine-fakes.js'

const engineFile = bundle()
const mac = () => new Mac(engineFile)
const code = expected => error => error.isQuotaError === true && error.code === expected
const leaseCode = expected => error => error.name === 'LeaseError' && error.code === expected
const snapshotOf = home => readdirSync(home, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && /\.codex$/.test(entry.parentPath))
  .map((entry) => { const file = join(entry.parentPath, entry.name); return [file, statSync(file).mtimeMs, readFileSync(file, 'utf8')] })

/** Signs in through the browser's part of the flow. */
async function signIn(on, provider, mint, change = url => url) {
  const flow = await on.call('login.start', { provider })
  const asked = new URL(flow.url).searchParams
  on.upstream.code = { challenge: () => asked.get('code_challenge'), mint }
  const back = change(new URL(`${asked.get('redirect_uri').replace('localhost', '127.0.0.1')}?code=the-code&state=${asked.get('state')}`))
  const page = await (await fetch(back)).text()
  return { flow: await on.call('login.status', { flowId: flow.flowId }), page, asked }
}

test('the login of the Codex app is found, imported on request, and only read', async () => {
  const on = mac()
  const access = on.codexApp('ann')
  const before = snapshotOf(on.home)
  await on.start()
  const { importable: [found, ...others] } = await on.call('subscriptions')
  assert.deepEqual([found.name, found.provider, others], ['ann@example.com', 'codex', []])
  assert.equal(on.upstream.requests.length, 0, 'finding it asks nobody')

  await on.call('account.import', { id: found.id })
  const view = await on.call('account.import', { id: found.id })
  assert.deepEqual([view.pools.map(({ name, accounts }) => [name, accounts.length]), view.importable], [[['Codex', 1], ['Grok', 0]], []])
  const ann = on.account(view, 'ann')
  assert.deepEqual([ann.login, ann.state, ann.plan], ['followed', 'ready', 'Plus'])
  assert.equal((await on.engine.lease('codex', { model: 'm' })).accessToken, access)

  await on.call('account.remove', { id: ann.id })
  assert.equal(on.engine.hasAccount('codex'), false)
  assert.deepEqual((await on.call('subscriptions')).importable.map(({ id }) => id), [ann.id])
  assert.deepEqual(snapshotOf(on.home), before)
  assert.equal(on.upstream.refreshes.length, 0)
})

test('CODEX_HOME is honoured, and a file that is broken or being written is not a login', async () => {
  const on = mac()
  on.io.env = { CODEX_HOME: join(on.home, 'cx') }
  on.write('cx/auth.json', '{"half":')
  await on.start()
  const names = async () => (await on.call('subscriptions')).importable.map(({ name }) => name)
  assert.deepEqual(await names(), [])
  on.write('cx/auth.json', { tokens: { access_token: codexToken('a', 'cli', on.time + DAY), refresh_token: 'SECRET' } })
  assert.deepEqual(await names(), ['cli@example.com'])
  on.write('cx/auth.json', '{"half":')
  assert.deepEqual(await names(), ['cli@example.com'], 'what it said before still holds')
})

test('a followed login is never renewed: it is read again, and asks for its owner when it has run out', async () => {
  const on = mac()
  const login = on.codexApp('ann', { lasts: HOUR })
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  await on.call('account.import', { id })
  on.time += HOUR - MINUTE
  assert.equal((await on.engine.lease('codex', { model: 'm' })).accessToken, login, 'used until it runs out')

  on.time += 5 * MINUTE
  assert.equal(on.account(await on.call('subscriptions', { refresh: true }), 'ann').state, 'needsLogin')
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), error => leaseCode('needs_login')(error) && /only the Codex app may renew it/.test(error.message) && !error.message.includes('ann'))

  const renewed = on.codexApp('ann', { lasts: HOUR })
  const lease = await on.engine.lease('codex', { model: 'm' })
  assert.equal(lease.accessToken, renewed, 'renewed by its owner')
  lease.done({ kind: 'unauthorized' })
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), leaseCode('needs_login'))
  assert.equal(on.account(await on.call('subscriptions'), 'ann').state, 'needsLogin')
  assert.equal(on.upstream.refreshes.length, 0)
  assert.equal(on.upstream.requests.some(({ body, headers }) => `${body}${headers.get('authorization')}`.includes('codex-refresh-SECRET')), false)
})

test('signing in uses PKCE and state, and turns a followed account into an own one', async () => {
  const on = mac()
  on.codexApp('ann')
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  await on.call('account.import', { id })
  await on.call('account.pause', { id, paused: true })
  const mint = () => codexToken('acct-ann', 'ann', on.time + HOUR)

  const { flow, page, asked } = await signIn(on, 'codex', mint)
  assert.deepEqual([flow.state, flow.message], ['done', null])
  assert.match(page, /You are signed in/)
  assert.match(asked.get('redirect_uri'), /^http:\/\/localhost:\d+\/auth\/callback$/)
  assert.equal(asked.get('code_challenge_method'), 'S256')
  const ann = on.account(await on.call('subscriptions'), 'ann')
  assert.deepEqual([ann.id, ann.login, ann.paused], [id, 'own', true])
  await assert.rejects(fetch(asked.get('redirect_uri').replace('localhost', '127.0.0.1')), 'the listener is gone')

  const grok = await signIn(on, 'grok', () => grokToken('gus', on.time + HOUR))
  assert.equal(grok.flow.state, 'done')
  assert.match(grok.flow.url, /^https:\/\/accounts\.x\.ai\/oauth2\/authorize\?/)
  assert.equal(on.engine.hasAccount('grok'), true)
})

test('signing in as someone else adds that account and leaves the followed one alone', async () => {
  const on = mac()
  on.codexApp('ann')
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  const before = on.account(await on.call('account.import', { id }), 'ann')
  // The same ChatGPT workspace, another person.
  assert.equal((await signIn(on, 'codex', () => codexToken('acct-ann', 'bob', on.time + HOUR))).flow.state, 'done')
  const view = await on.call('subscriptions')
  assert.equal(view.pools[0].accounts.length, 2)
  assert.deepEqual(on.account(view, 'ann'), before)
  const bob = on.account(view, 'bob')
  assert.notEqual(bob.id, id)
  assert.deepEqual([bob.login, bob.paused], ['own', false])
})

test('a sign-in survives a wrong state, and ends when it is refused, cancelled, replaced or too late', async (t) => {
  const on = await mac().start()
  const mint = () => codexToken('a', 'ann', on.time + HOUR)
  const first = await on.call('login.start', { provider: 'codex' })
  const second = await on.call('login.start', { provider: 'codex' })
  await assert.rejects(on.call('login.status', { flowId: first.flowId }), code('invalid'), 'one flow for each provider')
  const back = new URL(second.url).searchParams
  const port = new URL(back.get('redirect_uri')).port
  assert.equal((await fetch(`http://127.0.0.1:${port}/auth/callback?code=the-code&state=wrong`)).status, 400)
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404)
  assert.equal((await on.call('login.status', { flowId: second.flowId })).state, 'waiting')
  const outside = Object.values(networkInterfaces()).flat().find(address => address.family === 'IPv4' && !address.internal)
  if (outside !== undefined) await assert.rejects(fetch(`http://${outside.address}:${port}/`, { signal: AbortSignal.timeout(2000) }), 'only this Mac is answered')
  assert.equal(await on.call('login.cancel', { flowId: second.flowId }), null)
  assert.equal((await on.call('login.status', { flowId: second.flowId })).state, 'failed')

  const refused = await signIn(on, 'codex', mint, url => new URL(String(url).replace('code=the-code', 'error=access_denied')))
  assert.deepEqual([refused.flow.state, refused.flow.message], ['failed', 'Codex did not allow the sign-in.'])
  assert.equal(on.engine.hasAccount('codex'), false)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const late = await on.call('login.start', { provider: 'codex' })
  t.mock.timers.tick(5 * MINUTE)
  assert.equal((await on.call('login.status', { flowId: late.flowId })).state, 'expired')
  t.mock.timers.reset()
})

test('two sign-ins started at once do not fight over the port, and a broken request does no harm', async () => {
  const on = mac()
  const probe = createServer()
  const port = await new Promise(resolve => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)))
  await new Promise(resolve => probe.close(resolve))
  on.io.ports = { codex: [0], grok: [port] }
  await on.start()
  const [first, second] = await Promise.all([1, 2].map(() => on.call('login.start', { provider: 'grok' })))
  await assert.rejects(on.call('login.status', { flowId: first.flowId }), code('invalid'))
  assert.equal(second.state, 'waiting')
  const answer = await new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write('GET // HTTP/1.1\r\nHost: x\r\n\r\n'))
    socket.once('data', data => { resolve(String(data)); socket.destroy() }).once('error', reject)
  })
  assert.match(answer, /^HTTP\/1\.1 404/)
  assert.equal((await on.call('login.status', { flowId: second.flowId })).state, 'waiting')
})

test('a sign-in says so when its ports are taken', async () => {
  const others = await Promise.all([0, 0].map(port => new Promise((resolve) => { const server = createServer().listen(port, '127.0.0.1', () => resolve(server)) })))
  const on = mac()
  on.io.ports = { codex: others.map(server => server.address().port), grok: [0] }
  await on.start()
  const start = () => on.call('login.start', { provider: 'codex' })
  const flow = await start()
  assert.equal(flow.state, 'failed')
  assert.match(flow.message, /^Another app is using port \d+ and \d+/)
  others[1].close()
  assert.equal((await start()).state, 'waiting', 'the second port will do')
  others[0].close()
})

/** An account signed in through Quota whose login has less than five minutes left. */
async function almostOver(on, user = 'ann') {
  await on.start()
  await signIn(on, 'codex', () => codexToken(`acct-${user}`, user, on.time + HOUR))
  on.time += 57 * MINUTE
  return on
}

test('an own login is renewed once, and saved before it is used', async () => {
  const on = await almostOver(mac())
  on.credentials.beforeWrite = () => { on.usedBeforeSaved = on.upstream.of('wham/usage').length }
  const usedBefore = on.upstream.of('wham/usage').length
  const leases = await Promise.all([1, 2, 3].map(() => on.engine.lease('codex', { model: 'm' })))
  assert.equal(on.upstream.refreshes.length, 1)
  assert.equal(new Set(leases.map(({ accessToken }) => accessToken)).size, 1)
  assert.equal(on.usedBeforeSaved, usedBefore)
  assert.ok(readFileSync(on.credentials.file, 'utf8').includes(leases[0].accessToken))
})

test('a renewed login that cannot be saved is not used, and is saved later without a second renewal', async () => {
  const on = await almostOver(mac())
  on.time += 3 * MINUTE // no way around renewing
  on.credentials.beforeWrite = () => { throw new Error('disk full') }
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), leaseCode('needs_login'))
  on.credentials.beforeWrite = () => {}
  on.time += MINUTE
  await on.engine.lease('codex', { model: 'm' })
  assert.equal(on.upstream.refreshes.length, 1)
})

test('no answer keeps the login; a definite no asks for a new sign-in and is not repeated', async () => {
  const on = await almostOver(mac())
  on.upstream.override = ({ url }) => { if (url.includes('/oauth/token')) throw new TypeError('offline') }
  await on.engine.lease('codex', { model: 'm' }) // the old token still has three minutes
  on.time += 4 * MINUTE
  assert.equal(on.account(await on.call('subscriptions'), 'ann').state, 'unavailable')
  on.upstream.override = () => undefined
  on.time += MINUTE
  assert.equal(on.account(await on.call('subscriptions', { refresh: true }), 'ann').state, 'ready')

  on.upstream.live.clear()
  on.time += HOUR
  assert.equal(on.account(await on.call('subscriptions'), 'ann').state, 'needsLogin')
  const asked = on.upstream.refreshes.length
  await on.start()
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), leaseCode('needs_login'))
  assert.equal(on.account(await on.call('subscriptions'), 'ann').state, 'needsLogin')
  assert.equal(on.upstream.refreshes.length, asked)
})

test('many requests at once send a refresh token once, and an unclear answer makes everyone wait', async () => {
  for (const unclear of [() => { throw new TypeError('connection lost') }, () => new Response('', { status: 502 })]) {
    const on = await almostOver(mac())
    on.time += 4 * MINUTE
    on.upstream.override = ({ url }) => (url.includes('/oauth/token') ? unclear() : undefined)
    const burst = () => Promise.allSettled([1, 2, 3, 4, 5, 6].map(() => on.engine.lease('codex', { model: 'm' })))
    const said = new Set((await burst()).map(({ reason }) => reason?.message))
    assert.equal(said.size, 1)
    assert.doesNotMatch([...said][0], /sign in|saved|undefined/i)
    assert.equal(on.upstream.refreshes.length, 1)
    await on.start() // another process does not know, but reads it
    await burst()
    assert.equal(on.upstream.refreshes.length, 1)
    on.upstream.override = () => undefined
    on.time += MINUTE
    assert.deepEqual([...new Set((await burst()).map(({ status }) => status))], ['fulfilled'])
    assert.equal(on.upstream.refreshes.length, 2)
  }
})

test('the lock of DSH is only held while the login itself is renewed', async () => {
  const on = await mac().start()
  await signIn(on, 'grok', () => grokToken('gus', on.time + HOUR))
  on.time += HOUR
  const locked = []
  on.upstream.override = ({ url }) => { if (/x\.ai/.test(url)) locked.push([new URL(url).pathname, existsSync(`${on.credentials.file}.lock`)]) }
  await on.engine.lease('grok', { model: 'm' })
  assert.deepEqual(locked.filter(([path]) => path === '/oauth2/token'), [['/oauth2/token', true]])
  assert.deepEqual([...new Set(locked.filter(([path]) => path !== '/oauth2/token').map(([, held]) => held))], [false])
})

test('a sign-in cancelled while it waits to be saved adds nothing', async () => {
  const on = await mac().start()
  const flow = await on.call('login.start', { provider: 'codex' })
  const asked = new URL(flow.url).searchParams
  on.upstream.code = { challenge: () => asked.get('code_challenge'), mint: () => codexToken('a', 'ann', on.time + HOUR) }
  let release
  const busy = on.credentials.modifyRecord('other/one', () => new Promise((resolve) => { release = () => resolve(undefined) }))
  const page = fetch(`${asked.get('redirect_uri').replace('localhost', '127.0.0.1')}?code=the-code&state=${asked.get('state')}`)
  while (on.upstream.of('/oauth/token').length === 0) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 30))
  await on.call('login.cancel', { flowId: flow.flowId })
  release()
  await busy
  await page
  assert.equal((await on.call('login.status', { flowId: flow.flowId })).message, 'The sign-in was cancelled.')
  assert.equal(on.engine.hasAccount('codex'), false)
  assert.deepEqual(on.credentials.load(), {})
})

/** Another DSH process on the same home, talking to the same fake providers. */
async function otherProcess(on, script) {
  const server = createServer(async (request, response) => {
    const body = Buffer.concat(await request.toArray())
    const answer = await on.upstream.fetch(request.headers['x-url'], { method: request.method, headers: request.headers, body: body.length > 0 ? body : undefined, redirect: 'error' })
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const file = join(folder, `other-${Math.random()}.mjs`)
  writeFileSync(file, `
    import { Mac } from ${JSON.stringify(new URL('./engine-fakes.js', import.meta.url).href)}
    const on = new Mac(${JSON.stringify(engineFile)})
    on.home = ${JSON.stringify(on.home)}; on.dataDir = ${JSON.stringify(on.dataDir)}; on.time = ${on.time}
    on.upstream.fetch = (url, init) => fetch('http://127.0.0.1:${server.address().port}', { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), 'x-url': String(url) } })
    ${script}
  `)
  return {
    run: () => new Promise(resolve => execFile(process.execPath, [file], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, QUOTA_TEST_FOLDER: folder } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout: stdout.trim().split('\n').at(-1), stderr }))),
    close: () => server.close(),
  }
}

test('processes that need the same renewal at once renew it once', async () => {
  const on = await almostOver(mac())
  const { run, close } = await otherProcess(on, `await on.start(); console.log((await on.engine.lease('codex', { model: 'm' })).accessToken); process.exit(0)`)
  const [a, b, own] = await Promise.all([run(), run(), on.engine.lease('codex', { model: 'm' })])
  close()
  assert.deepEqual([a.stderr, b.stderr], ['', ''])
  assert.equal(on.upstream.refreshes.length, 1)
  assert.equal(new Set([a.stdout, b.stdout, own.accessToken]).size, 1)
})

test('a crash after a renewal was saved loses nothing', async () => {
  const on = await almostOver(mac())
  const { run, close } = await otherProcess(on, `await on.start(); on.credentials.afterWrite = () => process.exit(7); await on.engine.lease('codex', { model: 'm' })`)
  assert.equal((await run()).code, 7)
  close()
  // The dead process still has the lock; DSH's own store takes over the lock of a process that is gone.
  rmSync(`${on.credentials.file}.lock`)
  await on.start()
  await on.engine.lease('codex', { model: 'm' })
  assert.equal(on.upstream.refreshes.length, 1)
})

test('own logins outlive the plugin\'s data', async () => {
  const on = await mac().start()
  await signIn(on, 'codex', () => codexToken('acct-ann', 'ann', on.time + HOUR))
  const { id } = on.account(await on.call('subscriptions'), 'ann')
  on.dataDir = join(on.home, 'new-data')
  await on.start()
  assert.deepEqual([on.account(await on.call('subscriptions'), 'ann')].map(account => [account.id, account.login, account.state]), [[id, 'own', 'ready']])
  // And the other way around, the loss is shown.
  await on.credentials.deleteRecord(`dsh-quota/${id}`)
  const lost = on.account(await on.call('subscriptions'), 'ann')
  assert.deepEqual([lost.login, lost.state], ['own', 'needsLogin'])
})

/** Codex accounts with the given usage. */
async function pooled(usages, more = {}) {
  const on = mac()
  for (const [user, windows] of Object.entries(usages)) {
    on.ownCodex(user)
    if (windows !== null) on.upstream.usage.set(`acct-${user}/${user}`, codexUsage(on.time, windows, more))
  }
  await on.start()
  on.id = async user => on.account(await on.call('subscriptions'), user).id
  on.used = async (options) => { const lease = await on.engine.lease('codex', { model: 'm', ...options }); return { lease, name: Object.keys(usages).find(user => on.ids[user] === lease.accountId) } }
  on.ids = Object.fromEntries(await Promise.all(Object.keys(usages).map(async user => [user, await on.id(user)])))
  return on
}

test('quota windows go by their length, and what is missing is not zero', async () => {
  const on = await pooled({ ann: [[WEEK, 40, 3 * DAY], [FIVE_HOURS, 10, HOUR]], bob: [[WEEK, 80, DAY]], cas: null })
  await on.call('account.pause', { id: on.ids.cas, paused: true })
  const view = await on.call('subscriptions')
  assert.deepEqual(on.account(view, 'ann').windows.map(({ id, label, usedPercent, stale }) => [id, label, usedPercent, stale]), [['weekly', 'Weekly', 40, false], ['5h', '5 hours', 10, false]])
  assert.deepEqual(on.account(view, 'cas').windows, [])
  const [combined, ...others] = view.pools[0].combined
  assert.equal(others.length, 0, 'bob has no five-hour window')
  assert.deepEqual([combined.id, combined.usedPercent, combined.resetsAt], ['weekly', 60, Math.floor((on.time + DAY) / 1000) * 1000])

  on.time += 16 * MINUTE
  on.upstream.override = () => new Response('', { status: 500 })
  const old = on.account(await on.call('subscriptions', { refresh: true }), 'ann')
  assert.deepEqual(old.windows.map(({ usedPercent, stale }) => [usedPercent, stale]), [[40, true], [10, true]], 'the last good answer stays, marked')
  assert.equal(old.state, 'ready')
})

test('quota is asked for once at a time, not too often, and not before the provider allows', async () => {
  const on = await pooled({ ann: [[WEEK, 1, DAY]] })
  const asked = () => on.upstream.of('wham/usage').length
  let before = asked()
  await on.call('subscriptions')
  assert.equal(asked(), before)
  await Promise.all([on.call('subscriptions', { refresh: true }), on.call('subscriptions', { refresh: true })])
  assert.equal(asked(), before + 1)

  on.upstream.override = ({ url }) => (url.includes('wham/usage') ? new Response('', { status: 429, headers: { 'retry-after': '600' } }) : undefined)
  await on.call('subscriptions', { refresh: true })
  before = asked()
  on.time += 9 * MINUTE
  await on.call('subscriptions', { refresh: true })
  assert.equal(asked(), before)
  on.time += 2 * MINUTE
  await on.call('subscriptions')
  assert.equal(asked(), before + 1)
})

test('Grok: windows, plan and resets, and a percentage it left out stays unknown', async () => {
  const on = mac()
  on.ownGrok('gus')
  on.upstream.usage.set('gus', { subscriptionTier: 'SuperGrok Heavy', config: { creditUsagePercent: 30, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: new Date(on.time - DAY).toISOString(), end: new Date(on.time + 6 * DAY).toISOString() } } })
  on.upstream.credits.set('gus', [{ id: 'coupon', end: Math.floor(on.time / 1000) * 1000 + 9 * DAY }])
  await on.start()
  const gus = on.account(await on.call('subscriptions'), 'gus')
  assert.deepEqual([gus.plan, gus.windows.map(({ id, usedPercent }) => [id, usedPercent])], ['SuperGrok Heavy', [['weekly', 30]]])
  assert.equal(gus.resets.length, 1)
  assert.equal(gus.resets[0].expiresAt, Math.floor(on.time / 1000) * 1000 + 9 * DAY)
  assert.equal((await on.engine.lease('grok', { model: 'm' })).upstreamAccountId, null)

  delete on.upstream.usage.get('gus').config.creditUsagePercent
  assert.deepEqual(on.account(await on.call('subscriptions', { refresh: true }), 'gus').windows, [])
})

test('the account that resets first is used up first, and a conversation stays where it is', async () => {
  // bob has less left, but it is gone in a day.
  const on = await pooled({ ann: [[WEEK, 40, 6 * DAY]], bob: [[WEEK, 97, DAY]], dee: [[WEEK, 0, 3 * DAY], [FIVE_HOURS, 20, HOUR]] })
  assert.equal((await on.call('subscriptions')).pools[0].rule, 'soonest')
  const { lease, name } = await on.used({ session: 's' })
  assert.equal(name, 'bob')
  assert.equal(lease.upstreamAccountId, 'acct-bob')
  assert.equal((await on.used({ exclude: [on.ids.bob] })).name, 'dee', 'its longest window counts')
  assert.equal((await on.used({ exclude: [on.ids.bob, on.ids.dee] })).name, 'ann')

  assert.equal((await on.used({ session: 't', exclude: [on.ids.bob, on.ids.dee] })).name, 'ann')
  assert.equal((await on.used({ session: 't' })).name, 'ann', 'a conversation stays where it is')
  await on.call('account.pause', { id: on.ids.ann, paused: true })
  assert.equal((await on.used({ session: 't' })).name, 'bob')

  assert.equal((await on.used({ session: 's' })).name, 'bob')
  lease.done({ kind: 'failed' })
  assert.equal((await on.used()).name, 'dee', 'an account that just failed comes last')
  assert.equal((await on.used({ session: 's' })).name, 'dee', 'also for its own conversations')
  on.time += 2 * MINUTE
  assert.equal((await on.used()).name, 'bob')
  for (const id of Object.values(on.ids)) await on.call('account.pause', { id, paused: true })
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), leaseCode('all_paused'))
  await assert.rejects(on.engine.lease('grok', { model: 'm' }), leaseCode('no_account'))
})

test('accounts take turns when asked to, one conversation at a time, also after a restart', async () => {
  const on = await pooled({ ann: [[WEEK, 40, 6 * DAY]], bob: [[WEEK, 60, DAY]], cas: [[WEEK, 100, DAY]] })
  await assert.rejects(on.call('pool.rule', { provider: 'codex', rule: 'random' }), code('invalid'))
  assert.deepEqual((await on.call('pool.rule', { provider: 'codex', rule: 'turns' })).pools.map(({ rule }) => rule), ['turns', 'soonest'])
  await on.start()
  await on.call('subscriptions')
  const names = []
  for (const session of ['1', '1', '2', '3', '4', '1']) names.push((await on.used({ session })).name)
  const [first, , second] = names
  assert.deepEqual(new Set([first, second]), new Set(['ann', 'bob']))
  assert.deepEqual(names, [first, first, second, first, second, first])
  await on.start()
  assert.equal((await on.used({ session: '2' })).name, second, 'a conversation stays where it is')
  await on.call('pool.rule', { provider: 'codex', rule: 'soonest' })
  assert.equal((await on.used({ session: '5' })).name, 'bob')
})

test('with pooling off each chat uses the account picked for it, and keeps it when another chat picks', async () => {
  const on = await pooled({ ann: [[WEEK, 40, DAY]], bob: [[WEEK, 60, 2 * DAY]] })
  const chat = (name, more) => ({ provider: 'codex', model: 'm', chat: name, ...more })
  const used = async session => (await on.used({ session })).name
  assert.deepEqual(await on.call('chat.options', chat('1')), { fast: null, account: null }, 'nothing to pick while pooled')
  await assert.rejects(on.call('chat.account', chat('1', { id: on.ids.bob })), code('invalid'))
  await on.call('pool.rule', { provider: 'codex', rule: 'off' })
  const { account } = await on.call('chat.options', chat('1'))
  assert.deepEqual([account.id, account.choices.map(({ id }) => id)], [on.ids.ann, [on.ids.ann, on.ids.bob]])
  assert.equal(await used('1'), 'ann')
  assert.equal((await on.call('chat.account', chat('2', { id: on.ids.bob }))).account.id, on.ids.bob)
  await on.start()
  assert.deepEqual([await used('1'), await used('2'), await used('new')], ['ann', 'bob', 'bob'])
  await on.call('subscriptions') // the reads that these started are over
  on.upstream.usage.set('acct-bob/bob', codexUsage(on.time, [[WEEK, 100, DAY]]))
  await on.call('subscriptions', { refresh: true })
  await assert.rejects(used('2'), error => leaseCode('limited')(error) && /picked for this chat/.test(error.message))
  await on.call('account.pause', { id: on.ids.bob, paused: true })
  assert.equal(await used('2'), 'ann', 'the picked one is switched off')
  await on.call('account.pause', { id: on.ids.bob, paused: false })
  await assert.rejects(used('2'), leaseCode('limited'), 'and is back')
  for (const wrong of [{ provider: 'x' }, { chat: '' }, { model: 1 }]) await assert.rejects(on.call('chat.options', { ...chat('1'), ...wrong }), code('invalid'))
})

test('a subagent uses the account and speed of its chat, not the latest pick', async () => {
  const on = await pooled({ ann: [[WEEK, 40, DAY]], bob: [[WEEK, 60, 2 * DAY]] })
  const chat = (name, more) => ({ provider: 'codex', model: 'quick', chat: name, ...more })
  await on.call('pool.rule', { provider: 'codex', rule: 'off' })
  await on.call('chat.account', chat('1', { id: on.ids.ann }))
  await on.call('chat.account', chat('2', { id: on.ids.bob }))
  await on.call('chat.fast', chat('2', { on: true }))
  on.sessions = { child: { header: { origin: 'subagent', parentSession: '1' } }, grandchild: { header: { origin: 'subagent', parentSession: 'child' } }, fork: { header: { parentSession: '1' } } }
  const used = async session => { const { name, lease } = await on.used({ session }); return [name, lease.fast] }
  assert.deepEqual([await used('child'), await used('grandchild'), await used('fork')], [['ann', false], ['ann', false], ['bob', true]])
  await on.call('chat.fast', chat('1', { on: true }))
  assert.deepEqual(await used('child'), ['ann', true])
})

test('a chat stays on its account when pooling is switched off, and a new one takes an account that is signed in', async () => {
  const on = await pooled({ ann: [[WEEK, 40, 2 * DAY]], bob: [[WEEK, 60, DAY]] })
  const used = async session => (await on.used({ session })).name
  assert.equal(await used('1'), 'bob')
  await on.call('pool.rule', { provider: 'codex', rule: 'off' })
  const { lease, name } = await on.used({ session: 'new' })
  assert.deepEqual([await used('1'), name], ['bob', 'ann'])
  on.upstream.live.clear()
  lease.done({ kind: 'unauthorized' })
  assert.equal(on.account(await on.call('subscriptions', { refresh: true }), 'ann').state, 'needsLogin')
  assert.equal(await used('newer'), 'bob')
})

test('the latest pick outlives a thousand chats', async () => {
  const on = await pooled({ ann: [[WEEK, 40, DAY]] })
  await on.call('chat.fast', { provider: 'codex', model: 'quick', chat: 'first', on: true })
  for (let chat = 0; chat < 1002; chat++) await on.used({ session: `${chat}` })
  assert.equal((await on.used({ session: 'new' })).lease.fast, true)
})

test('fast mode is kept per chat, and new chats start with the latest pick', async () => {
  const on = await pooled({ ann: [[WEEK, 40, DAY]] })
  const chat = (name, more) => ({ provider: 'codex', model: 'quick', chat: name, ...more })
  const fast = async session => (await on.used({ session })).lease.fast
  assert.equal(await fast('1'), false)
  assert.deepEqual(await on.call('chat.fast', chat('2', { on: true })), { fast: { on: true, description: '2x speed' }, account: null })
  assert.deepEqual([await fast('1'), await fast('2'), await fast('new')], [false, true, true])
  await on.call('chat.fast', chat('2', { on: false }))
  assert.deepEqual([await fast('2'), await fast('new'), await fast('newer')], [false, true, false])
  await assert.rejects(on.call('chat.fast', chat('2', { on: 1 })), code('invalid'))
})

test('paid credits are used only when allowed, and only when no plan has anything left', async () => {
  const on = await pooled({ ann: [[WEEK, 100, DAY]], bob: [[WEEK, 50, 3 * DAY]] }, { credits: { has_credits: true, unlimited: false, balance: '5' } })
  const used = async options => (await on.used(options)).name
  assert.deepEqual(on.account(await on.call('subscriptions'), 'ann').credits, { on: false, available: true, amount: 5 })
  await assert.rejects(used({ exclude: [on.ids.bob] }), leaseCode('limited'))
  await on.start()
  await assert.rejects(used({ exclude: [on.ids.bob] }), leaseCode('limited'), 'also in the first request, before any quota is known')
  on.time += 61 * MINUTE
  on.upstream.override = ({ url }) => /usage/.test(url) ? new Response('', { status: 503 }) : undefined
  await assert.rejects(used({ exclude: [on.ids.bob] }), leaseCode('limited'), 'also when all Quota has is an old answer')
  on.upstream.override = () => undefined
  on.time += HOUR
  await on.call('subscriptions', { refresh: true })
  await assert.rejects(on.call('account.credits', { id: on.ids.ann, on: 'yes' }), code('invalid'))
  await on.call('account.credits', { id: on.ids.ann, on: true })
  assert.equal(await used({ session: 's', exclude: [on.ids.bob] }), 'ann')
  assert.equal(await used({ session: 's' }), 'bob', 'a conversation leaves for an account with plan left')
  assert.equal(await used(), 'bob')
  on.upstream.usage.set('acct-ann/ann', codexUsage(on.time, [[WEEK, 100, DAY]], { credits: { has_credits: false } }))
  await on.call('subscriptions', { refresh: true })
  await assert.rejects(used({ exclude: [on.ids.bob] }), leaseCode('limited'), 'they are gone')
  for (const [credits, amount] of [[{ has_credits: true, balance: '1249.5' }, 1249.5], [{ unlimited: true, balance: null }, 'unlimited'], [{ has_credits: true }, null]]) {
    on.upstream.usage.set('acct-ann/ann', codexUsage(on.time, [[WEEK, 100, DAY]], { credits }))
    on.time += 6 * MINUTE
    assert.equal(on.account(await on.call('subscriptions', { refresh: true }), 'ann').credits.amount, amount)
  }
})

test('a 429 rests one model for an hour at most, once, and the error says when to come back', async () => {
  const on = await pooled({ ann: [[WEEK, 10, DAY]] })
  let changes = 0
  const stop = on.engine.onChange(() => changes++)
  const { lease } = await on.used()
  lease.done({ kind: 'rate_limited', model: 'm', retryAt: on.time + 5 * DAY })
  lease.done({ kind: 'rate_limited', model: 'another', retryAt: null })
  assert.equal(changes, 1)
  stop()
  await assert.rejects(on.used(), error => leaseCode('limited')(error) && error.resetsAt === on.time + HOUR)
  assert.equal(on.account(await on.call('subscriptions'), 'ann').state, 'limited')
  await on.engine.lease('codex', { model: 'another' })
  on.time += HOUR + 1
  await on.used()
})

test('full accounts are skipped until the earliest reset, and asked again before giving up', async () => {
  const on = await pooled({ ann: [[WEEK, 100, 3 * DAY]], bob: [[WEEK, 100, 2 * DAY]] })
  await assert.rejects(on.used(), error => leaseCode('limited')(error) && error.resetsAt === Math.floor((on.time + 2 * DAY) / 1000) * 1000)
  on.time += 6 * MINUTE
  on.upstream.usage.set('acct-bob/bob', codexUsage(on.time, [[WEEK, 0, 7 * DAY]]))
  assert.equal((await on.used()).name, 'bob', 'it was reset elsewhere')
  // Without news for an hour, an old answer no longer locks an account out.
  on.upstream.override = () => new Response('', { status: 503 })
  on.time += 2 * HOUR
  await on.used({ exclude: [on.ids.bob] })
})

test('one account with unknown quota simply works', async () => {
  const on = await pooled({ ann: null })
  on.upstream.override = ({ url }) => (url.includes('usage') ? new Response('', { status: 500 }) : undefined)
  await on.start()
  assert.equal((await on.used()).name, 'ann')
})

test('a refused followed login is tried again after ten minutes, or once its app has renewed it', async () => {
  const on = mac()
  on.codexApp('ann')
  await on.start()
  await on.call('account.import', { id: (await on.call('subscriptions')).importable[0].id })
  const lease = () => on.engine.lease('codex', { model: 'm' })
  ;(await lease()).done({ kind: 'unauthorized' })
  await assert.rejects(lease(), leaseCode('needs_login'))
  const renewed = on.codexApp('ann')
  const second = await lease()
  assert.equal(second.accessToken, renewed)
  second.done({ kind: 'unauthorized' })
  await assert.rejects(lease(), leaseCode('needs_login'))
  on.time += 10 * MINUTE + 1
  assert.equal((await lease()).accessToken, renewed)
})

test('a refused token is renewed for an own login, once', async () => {
  const on = await mac().start()
  await signIn(on, 'codex', () => codexToken('acct-ann', 'ann', on.time + 10 * DAY))
  on.time += HOUR
  const first = await on.engine.lease('codex', { model: 'm' })
  first.done({ kind: 'unauthorized' })
  const second = await on.engine.lease('codex', { model: 'm' })
  assert.notEqual(second.accessToken, first.accessToken)
  second.done({ kind: 'unauthorized' })
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), leaseCode('needs_login'))
  assert.equal(on.upstream.refreshes.length, 1)
})

test('a request that is called off does not get a lease', async () => {
  const on = await pooled({ ann: null })
  await assert.rejects(on.engine.lease('codex', { model: 'm', signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('data is private, answers and logs hold no secret, and bad parameters are refused', async () => {
  const on = mac()
  on.ownGrok('gus')
  await almostOver(on)
  await on.call('subscriptions')
  // Providers can repeat what they were sent.
  on.upstream.override = ({ body, headers }) => new Response(`no: ${body} ${headers.get('authorization')}`, { status: 400 })
  on.time += HOUR
  await on.call('subscriptions', { refresh: true })
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), error => !/SECRET/.test(`${error.stack}${JSON.stringify(error)}`))
  for (const [method, params] of [['account.pause', { id: 'x', paused: true }], ['account.remove', {}], ['login.start', { provider: 'x' }], ['login.status', {}], ['reset.use', {}], ['reset.prepare', {}], ['toString', {}], ['account.import', { id: 3 }]]) {
    await assert.rejects(on.call(method, params), code('invalid'), method)
  }
  assert.equal(on.answers.length > 10, true)
  assert.doesNotMatch(JSON.stringify([on.answers, on.logs]), /SECRET/)
  assert.equal(statSync(on.dataDir).mode & 0o777, 0o700)
  for (const name of readdirSync(on.dataDir)) {
    assert.equal(statSync(join(on.dataDir, name)).mode & 0o077, 0, name)
    assert.doesNotMatch(readFileSync(join(on.dataDir, name), 'latin1'), /SECRET/)
  }
  assert.deepEqual([...new Set(on.upstream.requests.map(({ url }) => new URL(url).host))].sort(), ['auth.openai.com', 'chatgpt.com', 'cli-chat-proxy.grok.com', 'grok.com'])
})
