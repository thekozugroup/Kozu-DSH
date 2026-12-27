import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { bundle, codexToken, DAY, HOUR, Mac, MINUTE } from './engine-fakes.js'

const engineFile = bundle()
const code = expected => error => error.isQuotaError === true && error.code === expected
const RUNNING = { ps: '  1 /sbin/launchd\n 77 /x/bun /x/@bitkyc08/opencodex/src/cli/index.ts start --port 10100\n', launchctl: 0, health: { service: 'opencodex', status: 'ok' } }
const STOPPED = { ps: '  1 /sbin/launchd\n', launchctl: 113, health: 'refused' }
const LIMIT = 'opencodex is running. Stop it first.'
const RETURNS = 'opencodex is set to start by itself. Run “ocx service uninstall” first.'

/** Ann's Codex login, followed from opencodex. */
async function followed({ lasts = 10 * DAY, more } = {}) {
  const on = new Mac(engineFile)
  on.login = on.opencodexCodex('ann', { lasts, more })
  on.write('.opencodex/config.json', { port: 10100 })
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  await on.call('account.import', { id })
  on.id = id
  on.move = () => on.call('account.move', { id })
  on.ann = async () => on.account(await on.call('subscriptions'), 'ann')
  on.saved = () => on.credentials.load()[`dsh-quota/${id}`]?.payload
  on.file = () => readFileSync(join(on.home, '.opencodex/codex-accounts.json'), 'utf8')
  return on
}

test('a move makes the login Quota\'s own, keeps the entry, and renews nothing', async () => {
  const on = await followed()
  await on.call('account.pause', { id: on.id, paused: true })
  const file = on.file()
  assert.deepEqual((await on.ann()).move, { blocked: null })
  const ann = on.account(await on.move(), 'ann')
  assert.deepEqual([ann.id, ann.login, ann.followedFrom, ann.move, ann.paused, ann.state], [on.id, 'own', null, null, true, 'ready'])
  assert.equal(on.upstream.refreshes.length, 0)
  assert.equal(on.file(), file)
  assert.equal(on.saved().refresh, on.login.refreshToken)
  await on.call('account.pause', { id: on.id, paused: false })
  assert.equal((await on.engine.lease('codex', { model: 'm' })).accessToken, on.login.accessToken, 'the token it had is used up first')

  on.time += 10 * DAY - 2 * MINUTE
  await on.engine.lease('codex', { model: 'm' })
  assert.equal(on.upstream.refreshes.length, 1)
  assert.equal(await on.move().then(view => on.account(view, 'ann').login), 'own', 'moving twice changes nothing')
  assert.doesNotMatch(JSON.stringify([on.answers, on.logs]), /SECRET/)
})

test('a move is refused while opencodex runs, may start by itself, or cannot be judged', async () => {
  const on = await followed()
  const refused = async (owner, words, files = {}) => {
    on.owner = { ...STOPPED, ...owner }
    for (const [name, value] of Object.entries(files)) on.write(`.opencodex/${name}`, value)
    assert.deepEqual((await on.ann()).move, { blocked: words })
    await assert.rejects(on.move(), error => code('owner_running')(error) && error.message === words)
    assert.equal(on.saved(), undefined)
  }
  const unsure = 'Quota cannot tell whether opencodex has stopped.'
  await refused(RUNNING, LIMIT)
  await refused({ health: { service: 'opencodex' } }, LIMIT)
  await refused({ launchctl: 0 }, RETURNS)
  await refused({ launchctl: null }, unsure)
  await refused({ ps: null }, unsure)
  await refused({ health: 'silent' }, unsure)
  await refused({ health: { hello: 'another program' } }, unsure)
  await refused({ ps: ' 12 /Applications/OpenCodex.app/Contents/MacOS/opencodex-desktop\n' }, LIMIT)
  await refused({ ps: ' 90 /opt/ocx-desktop/opencodex-runtime\n' }, LIMIT, { 'ocx.pid': '90', 'runtime-port.json': { pid: 90, port: 10100 } })
  await refused({}, unsure, { 'runtime-port.json': '{"pid":' })

  // Files left behind by a process that is gone, whose number another program has now.
  on.write('.opencodex/runtime-port.json', { pid: 90, port: 10100 })
  on.owner = { ...STOPPED, ps: ' 90 /usr/bin/vim notes\n' }
  assert.equal(on.account(await on.move(), 'ann').login, 'own')
  assert.equal(on.upstream.refreshes.length, 0)
})

test('stopped is not enough while something will start opencodex again', async () => {
  for (const [name, words] of [
    ['Library/LaunchAgents/com.opencodex.proxy.plist', RETURNS],
    ['Library/LaunchAgents/OpenCodex.plist', 'The OpenCodex app is set to open at login. Turn that off in the app first.'],
    ['.opencodex/codex-shim.json', 'opencodex starts whenever you run “codex”. Run “ocx codex-shim uninstall” first.'],
  ]) {
    const on = await followed()
    const plist = on.write(name, '')
    assert.deepEqual((await on.ann()).move, { blocked: words })
    await assert.rejects(on.move(), error => code('owner_running')(error) && error.message === words)
    rmSync(plist)
    await on.move()
    assert.equal((await on.call('subscriptions')).warning, null)
    on.write(name, '')
    assert.ok((await on.call('subscriptions')).warning.startsWith(words))
    on.time += 10 * DAY
    await on.call('subscriptions')
    assert.equal(on.upstream.refreshes.length, 0)
  }
})

test('pausing or removing an account while it is moved holds', async () => {
  const paused = await followed()
  let other
  const once = (on, run) => { on.checks = 0; on.onCheck = (count) => { if (count === 1) other = run() } }
  once(paused, () => paused.call('account.pause', { id: paused.id, paused: true }))
  await paused.move()
  await other
  const ann = await paused.ann()
  assert.deepEqual([ann.login, ann.paused], ['own', true])

  const removed = await followed()
  once(removed, () => removed.call('account.remove', { id: removed.id }))
  await Promise.allSettled([removed.move()])
  await other
  for (const restart of [false, true]) {
    if (restart) await removed.start()
    assert.equal(await removed.ann(), undefined)
    assert.equal(removed.saved(), undefined)
  }
})

test('files of opencodex that cannot be read count as still holding a moved login', async () => {
  const on = await followed({ lasts: HOUR })
  await on.move()
  on.write('.opencodex/codex-accounts.json', '{"half":')
  await on.start()
  on.owner = RUNNING
  assert.match((await on.call('subscriptions')).warning, /It still has ann@example\.com/)
  on.time += HOUR
  await on.call('subscriptions')
  assert.equal(on.upstream.refreshes.length, 0)

  on.write('.opencodex/codex-accounts.json', {})
  on.write('.codex/auth.json', '{"half":')
  assert.equal((await on.call('subscriptions')).warning, null, 'another app\'s file says nothing about opencodex')
})

test('opencodex starting between the check and the taking stops the move', async () => {
  for (const at of [2, 4]) { // three programs are asked for each check
    const on = await followed()
    on.checks = 0
    on.onCheck = (count) => { if (count === at) on.owner = RUNNING }
    await assert.rejects(on.move(), code('owner_running'))
    on.onCheck = undefined
    assert.equal(on.saved(), undefined)
    assert.equal((await on.ann()).login, 'followed')
  }
})

test('a crash before or after the login is saved leaves one owner, and moving again finishes', async () => {
  const before = await followed()
  before.credentials.beforeWrite = () => { throw new Error('crash') }
  await assert.rejects(before.move())
  await before.start()
  assert.equal((await before.ann()).login, 'followed')
  assert.equal(on(await before.move()), 'own')

  const after = await followed()
  after.credentials.afterWrite = () => { throw new Error('crash') }
  await assert.rejects(after.move())
  await after.start()
  const ann = await after.ann()
  assert.deepEqual([ann.login, ann.followedFrom, ann.move], ['own', null, null], 'the saved login is the move')
  assert.equal(on(await after.move()), 'own')
  assert.equal(after.upstream.refreshes.length, 0)

  function on(view) { return view.pools[0].accounts[0].login }
})

test('two processes that move at once make one own login', async () => {
  const on = await followed()
  const first = on.call
  let writes = 0
  const count = () => { writes++ }
  on.credentials.beforeWrite = count
  on.stop = undefined // the first process keeps running
  await on.start()
  on.credentials.beforeWrite = count
  const views = await Promise.all([first('account.move', { id: on.id }), on.move()])
  assert.deepEqual(views.map(view => view.pools[0].accounts.map(({ login }) => login)), [['own'], ['own']])
  assert.equal(writes, 1, 'the second would put an old login over a newer one')
  assert.equal(on.saved().refresh, on.login.refreshToken)
  assert.equal(on.upstream.refreshes.length, 0)
})

test('logins of the Codex app, and logins opencodex borrows, cannot be moved', async () => {
  const on = new Mac(engineFile)
  on.write('.codex/auth.json', { tokens: { access_token: codexToken('a', 'cli', on.time + DAY), refresh_token: 'SECRET', account_id: 'a' } })
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  assert.equal(on.account(await on.call('account.import', { id }), 'cli').move, null)
  await assert.rejects(on.call('account.move', { id }), code('invalid'))
  assert.deepEqual(on.credentials.load(), {})

  const borrowed = await followed({ more: { sourceAuthPath: '/somewhere/auth.json' } })
  assert.match((await borrowed.ann()).move.blocked, /borrows this login/)
  await assert.rejects(borrowed.move(), code('invalid'))
})

test('while opencodex runs with its old copy, Quota warns and does not renew', async () => {
  const on = await followed({ lasts: HOUR })
  await on.move()
  assert.equal((await on.call('subscriptions')).warning, null)
  on.owner = RUNNING
  const { warning } = await on.call('subscriptions')
  assert.equal(warning, `${LIMIT} It still has ann@example.com, which you moved to Quota. If both use the same login, you may be signed out everywhere. You can also remove the account in opencodex.`)
  on.time += HOUR - 2 * MINUTE
  assert.equal((await on.engine.lease('codex', { model: 'm' })).accessToken, on.login.accessToken, 'what is left of the token is used')
  on.time += 2 * MINUTE
  await assert.rejects(on.engine.lease('codex', { model: 'm' }), error => error.name === 'LeaseError' && error.message.includes(LIMIT))
  assert.equal((await on.ann()).state, 'unavailable')
  assert.equal(on.upstream.refreshes.length, 0)

  on.owner = STOPPED
  on.time += MINUTE
  assert.equal((await on.ann()).state, 'ready')
  assert.equal(on.upstream.refreshes.length, 1)
  on.owner = RUNNING
  assert.notEqual((await on.call('subscriptions')).warning, null, 'its old copy is still there')

  // Removed from opencodex: nothing is left to go wrong.
  on.write('.opencodex/codex-accounts.json', { ann: { generation: 2, deletedAt: 1 } })
  assert.equal((await on.call('subscriptions')).warning, null)
  on.time += HOUR
  assert.equal((await on.ann()).state, 'ready')
  assert.equal(on.upstream.refreshes.length, 2)
})

test('a login opencodex renewed after the move is not renewed with the old copy', async () => {
  const on = await followed({ lasts: HOUR })
  await on.move()
  on.time += HOUR
  on.opencodexCodex('ann', { lasts: HOUR })
  assert.equal((await on.ann()).state, 'needsLogin')
  assert.equal(on.upstream.refreshes.length, 0)

  // Going back to opencodex: remove the account here and follow it again.
  await on.call('account.remove', { id: on.id })
  assert.deepEqual(on.credentials.load(), {})
  await on.call('account.import', { id: on.id })
  const ann = await on.ann()
  assert.deepEqual([ann.login, ann.state], ['followed', 'ready'])
})

test('a program that cannot even be started counts as unknown, not as a crash', async () => {
  const { realIo } = await import('../subscriptions/io.ts')
  assert.deepEqual(await realIo.exec('/bin/ps', ['\0']), { code: null, stdout: '' })
})
