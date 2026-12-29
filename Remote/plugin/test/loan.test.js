// What the plugin in the DSH of a device does with a loan, while dsh-remote there has no main computer to ask.
import assert from 'node:assert/strict'
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const STAND_INS = {
  '@deepseek-ai/dsh-llm': `
    export class LlmAdapter {}
    export class LlmError extends Error { constructor(message, code, more) { super(message); this.code = code; this.failure = { message, code, ...more } } }
    export const resolveImageAttachmentAccess = undefined, resolveRetryPolicy = undefined`,
  'node:timers/promises': 'export const setTimeout = async (ms) => { pauses.push(ms) }',
}
registerHooks({
  resolve: (name, from, next) => name in STAND_INS ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[name])}`, shortCircuit: true } : next(name, from),
})

/** Fails with these codes, one for each call, and then answers. */
const module = `export const borrow = (ctx, failures) => ({
  async resolveModel() { throw new Error('the list of models has nothing to do with it') },
  async* stream() {
    if (failures.length > 0) throw Object.assign(new Error('failed'), { code: failures.shift() })
    yield 'answer'
  },
})`

/** Asks once. Gives what came, for each request which loan it refused, and the pauses. dsh-remote has only this loan, or nothing. */
async function ask(t, failures) {
  globalThis.pauses = []
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'dsh-remote-loan-')))
  const refused = []
  const relay = createServer((request, response) => {
    refused.push(request.headers['x-dsh-remote-refused-loan'])
    const isLent = failures !== undefined && refused.at(-1) === undefined
    response.writeHead(isLent ? 409 : 503).end(isLent ? JSON.stringify({ until: 7, module, data: failures }) : '{"error":{"message":"Waiting"}}')
  })
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve))
  t.after(async () => { relay.close(); await rm(folder, { recursive: true }) })
  // It writes the borrowed code next to itself.
  await cp(new URL('../../src/child/hosted.mjs', import.meta.url), join(folder, 'hosted.mjs'))
  const { apply } = await import(pathToFileURL(join(folder, 'hosted.mjs')).href)
  let adapter
  apply({ llm: { registerAdapter: (_ids, made) => { adapter = made } } }, { providers: [{ id: 'inner', address: `http://127.0.0.1:${relay.address().port}` }] })
  const came = []
  try {
    for await (const chunk of adapter.stream({ provider: 'inner', model: 'm', messages: [] })) came.push(chunk)
  } catch (error) {
    came.push(error.code)
  }
  return { came, refused, pauses: globalThis.pauses }
}

test('a chat goes on with the loan, and waits itself for as long as that is refused', async (t) => {
  assert.deepEqual(await ask(t, []), { came: ['answer'], refused: [undefined], pauses: [] })
  const many = Array(9).fill('INVALID_CREDENTIAL')
  // dsh-remote may say at once that it reaches nobody.
  assert.deepEqual(await ask(t, [...many]), { came: ['answer'], refused: [...many.flatMap(() => [undefined, '7']), undefined], pauses: Array(9).fill(5000) })
})

test('a device without a network tries again until it has one', async (t) => {
  assert.deepEqual(await ask(t, Array(9).fill('TRANSPORT')), { came: ['answer'], refused: Array(10).fill(undefined), pauses: Array(9).fill(5000) })
})

test('DSH hears of every other failure', async (t) => {
  assert.deepEqual(await ask(t, ['RATE_LIMIT']), { came: ['RATE_LIMIT'], refused: [undefined], pauses: [] })
  assert.deepEqual(await ask(t), { came: ['SERVER'], refused: [undefined], pauses: [] }, 'without a loan it waits as before')
})
