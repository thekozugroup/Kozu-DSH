import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bundle, codexUsage, DAY, FIVE_HOURS, grpc, HOUR, Mac, MINUTE, WEEK } from './engine-fakes.js'

const engineFile = bundle()
const code = expected => error => error.isQuotaError === true && error.code === expected
const credit = (id, expires) => ({ id, status: 'available', reset_type: 'codex_rate_limits', title: 'One reset', expires_at: new Date(expires).toISOString() })

/** One followed Codex account with 90% of its week used and two resets. */
async function ready({ used = 90, windows, ends = 20 * DAY, lasts } = {}) {
  const on = new Mac(engineFile)
  on.opencodexCodex('ann', { lasts })
  on.setUsage = (...list) => on.upstream.usage.set('acct-ann/ann', codexUsage(on.time, list))
  on.setUsage(...windows ?? [[WEEK, used, 3 * DAY], [FIVE_HOURS, 10, HOUR]])
  on.upstream.credits.set('acct-ann/ann', [credit('credit-1', on.time + ends), credit('credit-2', on.time + ends)])
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  on.ann = async (refresh = false) => on.account(await on.call('subscriptions', { refresh }), 'ann')
  await on.call('account.import', { id })
  on.id = id
  on.resetId = (await on.ann()).resets[0].id
  on.prepare = () => on.call('reset.prepare', { accountId: id, resetId: on.resetId })
  on.sent = () => on.upstream.of('/consume')
  return on
}

test('a reset takes two steps and spends the credit that was confirmed', async () => {
  const on = await ready()
  const ann = await on.ann()
  assert.deepEqual(ann.resets.map(({ title, blocked }) => [title, blocked]), [['One reset', null], ['One reset', null]])
  assert.doesNotMatch(JSON.stringify(ann.resets), /credit-1/)
  const ticket = await on.prepare()
  assert.deepEqual([ticket.accountName, ticket.windowLabel, ticket.usedPercent, ticket.expiresAt], ['ann@example.com', 'Weekly', 90, on.time + MINUTE])
  assert.equal(on.sent().length, 0)

  on.upstream.override = ({ url }) => { if (url.endsWith('/consume')) on.setUsage([WEEK, 0, 7 * DAY]) }
  const { result, subscriptions } = await on.call('reset.use', { ticket: ticket.ticket })
  assert.equal(result, 'reset')
  assert.equal(on.account(subscriptions, 'ann').windows[0].usedPercent, 0, 'the answer is already up to date')
  assert.deepEqual(on.upstream.redeemed.map(({ id }) => id), ['credit-1'])
  assert.equal(on.sent()[0].headers.get('chatgpt-account-id'), 'acct-ann')
})

test('a ticket works once, for a minute, and only the newest one', async () => {
  const on = await ready()
  const first = await on.prepare()
  const second = await on.prepare()
  await assert.rejects(on.call('reset.use', { ticket: first.ticket }), code('invalid'))
  const twice = await Promise.allSettled([1, 2].map(() => on.call('reset.use', { ticket: second.ticket })))
  assert.deepEqual(twice.map(({ status }) => status).sort(), ['fulfilled', 'rejected'])
  await assert.rejects(on.call('reset.use', { ticket: second.ticket }), code('invalid'))
  assert.equal(on.sent().length, 1)

  const late = await ready()
  const { ticket } = await late.prepare()
  late.time += MINUTE
  await assert.rejects(late.call('reset.use', { ticket }), code('invalid'))
  assert.equal(late.sent().length, 0)
})

test('an attempt is on disk before it is sent, and an unclear one is never sent again, also after a restart', async () => {
  const on = await ready()
  const { ticket } = await on.prepare()
  let onDisk
  on.upstream.override = async ({ url }) => {
    if (!url.endsWith('/consume')) return undefined
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(`${on.dataDir}/subscriptions.db`, { readOnly: true })
    onDisk = JSON.parse(db.prepare("SELECT value FROM state WHERE key = 'attempts'").get().value)
    db.close()
    throw new TypeError('connection lost')
  }
  await assert.rejects(on.call('reset.use', { ticket }), code('reset_uncertain'))
  assert.deepEqual(onDisk.map(({ creditId, state }) => [creditId, state]), [['credit-1', 'sent']])
  on.upstream.override = () => undefined

  for (const restart of [false, true]) {
    if (restart) await on.start()
    const { resets } = await on.ann(true)
    assert.deepEqual(resets.map(({ blocked }) => blocked), Array(2).fill('The last reset has no clear result yet. Wait until Quota knows more.'))
    await assert.rejects(on.prepare(), code('reset_uncertain'))
  }
  assert.equal(on.sent().length, 1)

  // Still listed ten minutes later: it was not used. The user may confirm again, and the same request is repeated.
  on.time += 11 * MINUTE
  assert.equal((await on.ann(true)).resets[0].blocked, null)
  assert.equal(on.sent().length, 1, 'nothing is sent without the user')
  assert.equal((await on.call('reset.use', { ticket: (await on.prepare()).ticket })).result, 'reset')
  const [before, again] = on.sent().map(({ body }) => JSON.parse(body))
  assert.deepEqual(again, before)
})

test('an unclear reset that did go through is settled by the list, and counts as used', async () => {
  const on = await ready()
  const { ticket } = await on.prepare()
  on.upstream.override = (request) => {
    if (!request.url.endsWith('/consume')) return undefined
    on.upstream.answer(request)
    return new Response('bad gateway', { status: 502 })
  }
  await assert.rejects(on.call('reset.use', { ticket }), code('reset_uncertain'))
  on.time += 1000
  assert.deepEqual((await on.ann(true)).resets.map(({ blocked }) => blocked), [null], 'one is gone, the other can be used')
  assert.equal(on.sent().length, 1)
})

test('two processes with a ticket each send one reset', async () => {
  const on = await ready()
  const first = await on.prepare()
  const call = on.call
  on.stop = undefined // the first process keeps running
  await on.start()
  const second = await on.prepare()
  on.upstream.override = async ({ url }) => { if (url.endsWith('/consume')) await new Promise(resolve => setTimeout(resolve, 30)) }
  const done = await Promise.allSettled([call('reset.use', { ticket: first.ticket }), on.call('reset.use', { ticket: second.ticket })])
  assert.deepEqual(done.map(({ status }) => status).sort(), ['fulfilled', 'rejected'])
  assert.equal(on.sent().length, 1)
})

test('a ticket is dead once another process has used a reset, or the account was removed', async () => {
  const on = await ready()
  const first = on.call
  const { ticket } = await on.prepare()
  on.stop = undefined // the first process keeps running
  await on.start()
  const other = await on.call('reset.prepare', { accountId: on.id, resetId: (await on.ann()).resets[1].id })
  on.time += 5000
  assert.equal((await on.call('reset.use', { ticket: other.ticket })).result, 'reset')
  on.time += 5000
  await on.ann(true) // the used one is gone from the list by now
  await assert.rejects(first('reset.use', { ticket }), code('invalid'))
  assert.deepEqual(on.upstream.redeemed.map(({ id }) => id), ['credit-2'])

  const gone = await ready()
  const { ticket: old } = await gone.prepare()
  await gone.call('account.remove', { id: gone.id })
  await assert.rejects(gone.call('reset.use', { ticket: old }), code('invalid'))
  assert.equal(gone.sent().length, 0)
})

test('answers that are clear: nothing to reset, and no such credit', async () => {
  for (const [answer, check] of [
    ['nothing_to_reset', async use => assert.equal((await use()).result, 'nothing_to_reset')],
    ['no_credit', use => assert.rejects(use(), code('invalid'))],
  ]) {
    const on = await ready()
    const { ticket } = await on.prepare()
    on.upstream.override = ({ url }) => (url.endsWith('/consume') ? Response.json({ code: answer }) : undefined)
    await check(() => on.call('reset.use', { ticket }))
    assert.equal((await on.ann()).resets[0].blocked, null, 'nothing is left unclear')
    await assert.rejects(on.call('reset.use', { ticket }), code('invalid'), 'a ticket is gone whatever came of it')
    assert.equal(on.sent().length, 1)
  }
})

test('a reset is blocked while it would be wasted', async () => {
  const early = await ready({ used: 50, windows: [[WEEK, 50, 3 * DAY], [FIVE_HOURS, 100, HOUR]] })
  assert.equal((await early.ann()).resets[0].blocked, 'Too early: less than 80% of the weekly limit is used.')
  await assert.rejects(early.prepare(), code('invalid'))
  const lastDays = await ready({ windows: [[WEEK, 50, 3 * DAY], [FIVE_HOURS, 100, HOUR]], ends: DAY })
  assert.equal((await lastDays.ann()).resets[0].blocked, null, 'it would run out anyway')
})

test('a reset is blocked when the account is signed out, or its usage is unknown or stale', async () => {
  const unknown = await ready()
  unknown.upstream.usage.set('acct-ann/ann', { plan_type: 'plus' })
  const words = 'Current usage is not known. Refresh first.'
  assert.equal((await unknown.ann(true)).resets[0].blocked, words)
  await assert.rejects(unknown.prepare(), error => code('invalid')(error) && error.message === words)

  const stale = await ready()
  stale.upstream.override = () => new Response('', { status: 500 })
  stale.time += 16 * MINUTE
  assert.equal((await stale.ann(true)).resets[0].blocked, words)
  stale.time += 2 * MINUTE
  await assert.rejects(stale.prepare(), code('upstream_failed'))

  // One of the windows has started again since: what it says is about the last one.
  const passed = await ready({ windows: [[WEEK, 90, 2 * MINUTE], [FIVE_HOURS, 90, HOUR]] })
  passed.time += 3 * MINUTE
  assert.equal((await passed.ann()).resets[0].blocked, words)
  await assert.rejects(passed.prepare(), code('invalid'), 'the provider still says the same')

  const signedOut = await ready({ lasts: HOUR })
  signedOut.time += HOUR
  assert.equal((await signedOut.ann()).resets[0].blocked, 'Sign in to this account first.')
  await assert.rejects(signedOut.prepare(), code('needs_login'))

  for (const on of [unknown, stale, passed, signedOut]) assert.equal(on.sent().length, 0)
})

test('signing out between the two steps spends nothing and leaves nothing unclear', async () => {
  const on = await ready({ lasts: HOUR })
  on.time += HOUR - MINUTE
  on.setUsage([WEEK, 90, DAY])
  const { ticket } = await on.prepare()
  on.time += 40_000
  await assert.rejects(on.call('reset.use', { ticket }), code('needs_login'))
  assert.equal(on.sent().length, 0)
  on.opencodexCodex('ann')
  assert.equal((await on.ann(true)).resets[0].blocked, null)
})

test('Grok resets, and an answer without a clear status is unclear', async () => {
  for (const [override, check] of [
    [() => undefined, async use => assert.equal((await use()).result, 'reset')],
    [() => grpc(Buffer.alloc(0), 13), use => assert.rejects(use(), code('reset_uncertain'))],
    [() => new Response(Buffer.from([0, 0, 0, 0, 9, 1])), use => assert.rejects(use(), code('reset_uncertain'))],
    [() => new Response(Buffer.alloc(0)), use => assert.rejects(use(), code('reset_uncertain'))],
  ]) {
    const on = new Mac(engineFile)
    on.opencodexGrok('gus')
    on.upstream.usage.set('gus', { config: { creditUsagePercent: 95, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: new Date(on.time + DAY).toISOString() } } })
    on.upstream.credits.set('gus', [{ id: 'coupon', end: Math.floor(on.time / 1000) * 1000 + 9 * DAY }])
    await on.start()
    const [{ id }] = (await on.call('subscriptions')).importable
    const [reset] = on.account(await on.call('account.import', { id }), 'gus').resets
    const { ticket } = await on.call('reset.prepare', { accountId: id, resetId: reset.id })
    on.upstream.override = ({ url }) => (url.endsWith('/RedeemReset') ? override() : undefined)
    await check(() => on.call('reset.use', { ticket }))
    assert.equal(on.upstream.of('/RedeemReset').length, 1)
  }
})
