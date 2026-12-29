// What another computer of the user gets to go on with a subscription by itself, and what it can do with it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle, DAY, folder, HOUR, Mac, MINUTE } from './engine-fakes.js'

registerHooks({
  resolve: (name, from, next) => /^@(deepseek-ai|earendil-works)\//.test(name) ? { url: new URL('./models-dsh.js', import.meta.url).href, shortCircuit: true } : next(name, from),
})
const file = join(folder, 'loan.mjs')
execFileSync('bun', ['build', fileURLToPath(new URL('../subscriptions/loan.ts', import.meta.url)), '--target=node', '--external=@deepseek-ai/*', '--external=@earendil-works/*', `--outfile=${file}`], { stdio: 'pipe' })
const { borrow } = await import(pathToFileURL(file).href)
const engineFile = bundle()

const HELLO = [
  { type: 'response.created', response: { id: 'r' } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [] } },
  { type: 'response.output_text.delta', output_index: 0, item_id: 'm', content_index: 0, delta: 'Hello' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] } },
  { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

const userOf = access => JSON.parse(Buffer.from(access.split('.')[1], 'base64url'))['https://api.openai.com/auth'].chatgpt_user_id
/** Gives an id of an account in the order the users are named. */
async function lender(...users) {
  const on = new Mac(engineFile)
  for (const user of users) on.ownCodex(user)
  await on.start()
  const { pools } = await on.call('subscriptions')
  on.ids = Object.fromEntries(users.map(user => [user, on.account({ pools }, user).id]))
  return on
}

/** Another computer, with a copy of the loan as it arrives there. */
function borrower(on, loan, sessions = {}) {
  const asked = []
  const refuses = new Set()
  const io = {
    now: () => on.time,
    fetch: async (url, init) => {
      const { pathname } = new URL(url)
      if (!/^\/backend-api\/codex\/(models|responses)$/.test(pathname)) return on.upstream.fetch(url, init)
      const user = userOf(init.headers.authorization.slice('Bearer '.length))
      asked.push(`${pathname.split('/').at(-1)} ${user}`)
      if (refuses.has(user)) return Response.json({ error: { code: 'token_invalidated' } }, { status: 401 })
      if (pathname.endsWith('/models')) return Response.json({ models: [{ slug: 'gpt', display_name: 'GPT', visibility: 'list', supported_reasoning_levels: [] }] })
      return new Response(HELLO, { headers: { 'content-type': 'text/event-stream' } })
    },
  }
  const ctx = { logger: { warn: () => {} }, get: name => name === 'sessions' ? { get: id => sessions[id] } : undefined }
  const adapter = borrow(ctx, JSON.parse(JSON.stringify(loan)), { io, folder: join(on.home, 'elsewhere') })
  /** What DSH does for one answer: the text, or the code of the failure. */
  const say = async (sessionId) => {
    try {
      await adapter.resolveModel('quota-codex', 'gpt')
      let text = ''
      for await (const chunk of adapter.stream({ model: 'gpt', sessionId, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] })) if (chunk.type === 'text-delta') text += chunk.delta ?? chunk.text
      return text
    } catch (error) {
      return error.code
    }
  }
  return { asked, refuses, say }
}
/** The account of the last answer. */
const used = async ({ asked, say }, session) => { assert.equal(await say(session), 'Hello'); return asked.at(-1) }

test('a loan holds the tokens of the accounts that are switched on, and nothing that renews them', async () => {
  const on = await lender('ann', 'bob')
  await on.call('account.pause', { id: on.ids.bob, paused: true })
  const loan = await on.lend('codex')
  assert.deepEqual(loan.accounts.map(({ id, access, ...rest }) => [id, userOf(access), rest]), [[on.ids.ann, 'ann', { credits: undefined, expires: loan.until }]])
  for (const refresh of on.upstream.live.keys()) assert.ok(!JSON.stringify(loan).includes(refresh))
  assert.equal(await on.lend('grok'), undefined)
  await on.call('account.pause', { id: on.ids.ann, paused: true })
  assert.equal(await on.lend('codex'), undefined)
})

test('a token that goes away has at least half of its life left', async () => {
  const on = await lender('ann')
  const { until } = await on.lend('codex')
  on.time += 5 * DAY - MINUTE
  assert.deepEqual([(await on.lend('codex')).until, on.upstream.refreshes.length], [until, 0])
  on.time += 2 * MINUTE
  await on.engine.lease('codex', { model: 'gpt' })
  assert.equal(on.upstream.refreshes.length, 0, 'here it is good for longer')
  const next = await on.lend('codex')
  assert.ok(next.until > until)
  assert.equal(on.upstream.refreshes.length, 1)
  assert.equal((await on.engine.lease('codex', { model: 'gpt' })).accessToken, next.accounts[0].access)
})

test('an early renewal in vain does not end a login that still works', async () => {
  const on = await lender('ann')
  const { until } = await on.lend('codex')
  on.time += 6 * DAY
  on.upstream.live.clear()
  for (const _ of [1, 2]) assert.equal((await on.lend('codex')).until, until)
  assert.equal(on.upstream.refreshes.length, 1)
  await on.engine.lease('codex', { model: 'gpt' })
  on.time = until - MINUTE
  await assert.rejects(on.engine.lease('codex', { model: 'gpt' }), { code: 'needs_login' })
  assert.equal(await on.lend('codex'), undefined)
})

test('a login that the provider has ended stays ended, whatever the date of its token', async () => {
  // After six days it is renewed early, so the provider refuses that before it refuses the token.
  for (const days of [1, 6]) {
    const on = await lender('ann')
    on.time += days * DAY
    on.upstream.live.clear()
    assert.ok(await on.lend('codex'), 'the token may still work')
    on.upstream.override = ({ url }) => url.includes('/oauth/token') ? undefined : Response.json({ error: { code: 'token_invalidated' } }, { status: 401 })
    await on.call('subscriptions', { refresh: true })
    assert.equal(await on.lend('codex'), undefined)
    on.time += HOUR
    assert.equal(await on.lend('codex'), undefined, `after ${days} days`)
  }
})

test('a loan is promised for as long as every chat can go on', async () => {
  const on = await lender('ann', 'bob')
  const [key, sooner] = [`dsh-quota/${on.ids.ann}`, on.time + DAY]
  on.credentials.write({ ...on.credentials.known, [key]: { kind: 'grant', payload: { ...on.credentials.known[key].payload, expires: sooner } } })
  assert.ok((await on.lend('codex')).until > sooner, 'a pooled chat takes the other account')
  await on.call('pool.rule', { provider: 'codex', rule: 'off' })
  assert.equal((await on.lend('codex')).until, sooner)
})

test('the login of the Codex app goes along as it is, and only the app renews it', async () => {
  const on = new Mac(engineFile)
  const access = on.codexApp('ann', { lasts: 2 * DAY })
  await on.start()
  const [{ id }] = (await on.call('subscriptions')).importable
  await on.call('account.import', { id })
  const loan = await on.lend('codex')
  assert.deepEqual([loan.accounts.map(account => account.access), on.upstream.refreshes.length], [[access], 0])
  assert.doesNotMatch(JSON.stringify(loan), /codex-refresh/)
  assert.equal(await used(borrower(on, loan)), 'responses ann')
})

test('each chat goes on with its account there, and a new one with the latest pick', async () => {
  const on = await lender('ann', 'bob')
  await on.call('pool.rule', { provider: 'codex', rule: 'off' })
  const news = []
  on.engine.onChange(() => news.push('news'))
  for (const [chat, user] of [['1', 'ann'], ['2', 'bob']]) await on.call('chat.account', { provider: 'codex', model: 'gpt', chat, id: on.ids[user] })
  assert.ok(news.length >= 2, 'whoever lends hears of a pick')
  const there = borrower(on, await on.lend('codex'), { child: { header: { origin: 'subagent', parentSession: '1' } } })
  assert.deepEqual([await used(there, '1'), await used(there, '2'), await used(there, 'child'), await used(there, 'new')], ['ann', 'bob', 'ann', 'bob'].map(user => `responses ${user}`))
  assert.deepEqual(there.asked.filter(text => text.startsWith('models')).length, 1)
  // The pick is not replaced by an account the user did not choose.
  there.refuses.add('ann')
  assert.equal(await there.say('1'), 'INVALID_CREDENTIAL')
  assert.equal(await used(there, '2'), 'responses bob')
})

test('an account whose login has ended keeps its chats waiting, and pooled ones go on', async () => {
  const on = await lender('ann', 'bob')
  await on.call('pool.rule', { provider: 'codex', rule: 'off' })
  await on.call('chat.account', { provider: 'codex', model: 'gpt', chat: '1', id: on.ids.ann })
  const { access } = (await on.lend('codex')).accounts.find(({ id }) => id === on.ids.ann)
  on.credentials.write({ ...on.credentials.known, [`dsh-quota/${on.ids.ann}`]: { kind: 'grant', payload: { access, refresh: '', expires: on.time, renewedAt: on.time } } })
  const loan = await on.lend('codex')
  assert.equal(loan.accounts.length, 2)
  assert.equal(await borrower(on, loan).say('1'), 'INVALID_CREDENTIAL')
  await on.call('pool.rule', { provider: 'codex', rule: 'soonest' })
  assert.equal(await used(borrower(on, await on.lend('codex')), '1'), 'responses bob')
})

test('a loan ends with its tokens, and a refused one is not tried again at once', async () => {
  const on = await lender('ann')
  const loan = await on.lend('codex')
  const there = borrower(on, loan)
  there.refuses.add('ann')
  assert.equal(await there.say(), 'INVALID_CREDENTIAL')
  const { length } = there.asked
  assert.equal(await there.say(), 'INVALID_CREDENTIAL')
  assert.equal(there.asked.length, length)
  there.refuses.clear()
  on.time += HOUR
  assert.equal(await there.say(), 'Hello', 'a refusal can pass')
  on.time = loan.until
  assert.equal(await there.say(), 'INVALID_CREDENTIAL')
})
