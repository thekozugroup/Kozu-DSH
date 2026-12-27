import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { metered, tokensOf } from '../lib/meter.js'

const text = { type: 'text-delta', index: 0, text: 'hi' }
const usage = (inputTokens, outputTokens) => ({ type: 'usage', usage: { inputTokens, outputTokens } })
const finish = { type: 'finish', reason: { kind: 'stop' } }

/** A provider that notes how it was read. */
function upstream(chunks, failure) {
  const log = []
  const stream = (async function* () {
    try {
      for (const chunk of chunks) {
        log.push('read')
        yield chunk
      }
      if (failure !== undefined) throw failure
    } finally {
      log.push('closed')
    }
  })()
  return { log, stream }
}
const setup = () => {
  const records = []
  return { records, listen: stream => metered(stream, (total, cutOff) => { records.push(cutOff ? [total, 'cut off'] : total) }) }
}
const settled = async () => { await turn(); await turn() }

test('the reader gets the same promises, in the same order', async () => {
  const { records, listen } = setup()
  const chunks = [text, usage(1, 1), usage(10, 5), finish]
  const promises = []
  const source = { [Symbol.asyncIterator]: () => {
    const values = chunks.values()
    return { next: () => { const promise = Promise.resolve(values.next()); promises.push(promise); return promise } }
  } }
  const iterator = listen(source)[Symbol.asyncIterator]()
  assert.equal(iterator.return, undefined)
  const got = []
  for (;;) {
    const promise = iterator.next()
    assert.equal(promise, promises.at(-1))
    const result = await promise
    if (result.done) break
    got.push(result.value)
  }
  assert.equal(got.length, chunks.length)
  got.forEach((chunk, index) => { assert.equal(chunk, chunks[index]) })
  assert.equal(promises.length, chunks.length + 1)
  assert.deepEqual(records, [{ inputTokens: 10, outputTokens: 5 }], 'the last report counts, once')
})

test('nothing is read ahead', async () => {
  const { listen } = setup()
  const { log, stream } = upstream([text, text, finish])
  const iterator = listen(stream)[Symbol.asyncIterator]()
  assert.deepEqual(log, [])
  await iterator.next()
  await settled()
  assert.deepEqual(log, ['read'])
})

test('failures reach the reader unchanged', async () => {
  const { records, listen } = setup()
  const failure = new Error('upstream')
  const { stream } = upstream([text, usage(3, 2)], failure)
  const got = []
  await assert.rejects(async () => { for await (const chunk of listen(stream)) got.push(chunk) }, error => error === failure)
  assert.equal(got.length, 2)
  await settled()
  assert.deepEqual(records, [[{ inputTokens: 3, outputTokens: 2 }, 'cut off']])
})

test('a reader that leaves early closes the provider', async () => {
  const { records, listen } = setup()
  const { log, stream } = upstream([usage(3, 2), text, text, finish])
  for await (const chunk of listen(stream)) if (chunk === text) break
  assert.deepEqual(log, ['read', 'read', 'closed'])
  await settled()
  assert.deepEqual(records, [[{ inputTokens: 3, outputTokens: 2 }, 'cut off']])

  const failure = new Error('reader')
  const second = upstream([text, text])
  await assert.rejects(async () => { for await (const _ of listen(second.stream)) throw failure }, error => error === failure)
  assert.deepEqual(second.log, ['read', 'closed'])
  await settled()
  assert.deepEqual(records.slice(1), [null], 'what had arrived was paid for')
})

test('a reader that stops at finish is counted, once', async () => {
  const { records, listen } = setup()
  const { stream } = upstream([usage(3, 2), finish])
  const iterator = listen(stream)[Symbol.asyncIterator]()
  await iterator.next()
  await iterator.next()
  await settled()
  assert.equal(records.length, 1)
  await iterator.next()
  await iterator.return()
  await settled()
  assert.equal(records.length, 1)
})

test('an answer counts from its first content, and says when it was cut off', async () => {
  const failure = { message: 'no', code: 'SERVER' }
  const total = { inputTokens: 3, outputTokens: 2 }
  const cut = [total, 'cut off']
  for (const [chunks, stopped, failed] of [
    [[], [null], []],
    [[usage(0, 0)], [null], []],
    [[text], [null], [null]],
    // DSH writes zeros where nothing was reported.
    [[text, usage(0, 0)], [null], [null]],
    [[text, usage(3, 2)], [total], [cut]],
    [[usage(3, 2)], [total], [cut]],
  ]) {
    for (const [reason, expected] of [[{ kind: 'stop' }, stopped], [{ kind: 'max-tokens' }, stopped], [{ kind: 'error', failure }, failed], [{ kind: 'aborted', failure }, failed]]) {
      const { records, listen } = setup()
      for await (const _ of listen(upstream([...chunks, { type: 'finish', reason }]).stream));
      assert.deepEqual(records, expected, `${JSON.stringify(chunks)} ${reason.kind}`)
    }
  }
})

test('cached input is part of the input', () => {
  assert.deepEqual(tokensOf({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 10 }),
    { input: 100, output: 5, cached: 80, cacheWrite: 10, total: 105 })
  assert.equal(tokensOf({ inputTokens: 1, outputTokens: 1, totalTokens: 7 }).total, 7)
})
