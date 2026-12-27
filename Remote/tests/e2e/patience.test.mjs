/** What only shows after a while. This takes more than a minute, so it has a file of its own. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Day } from './day.mjs'
import { sleep, until } from './lab.mjs'
import { Thread } from './thread.mjs'

/** @type {Day} */
let day
let begun
before(async () => {
  begun = Date.now()
  day = await Day.underway()
})
after(() => day?.end())

test('a thread settles down to wait, and goes on once the Parent is back', async () => {
  const isPatient = () => readFileSync(join(day.studio.state, 'child', 'overlay.yml'), 'utf8').includes('retryPolicy')
  assert.ok(!isPatient())
  await day.thread.prompt('RUN sleep 1; echo patient')
  day.thread.close()
  await day.laptop.stop('SIGKILL')
  await until('patience', isPatient, 45_000)
  await day.laptop.start()
  const thread = new Thread(day.laptop.dsh, day.thread.id)
  await thread.until('the answer', event => event.type === 'assistant/message' && JSON.stringify(event).includes('The command answered: patient'), 40_000)
  await until('the usual patience', () => !isPatient())
  assert.match(await thread.say('Thank you'), /heard: Thank you/)
  thread.close()
})

test('a thread goes on by itself after the power of its device failed', async () => {
  // A DSH that stopped within seconds of its start would ask first: it may be what the thread does.
  await sleep(Math.max(0, begun + 12_000 - Date.now()))
  const thread = new Thread(day.laptop.dsh, day.thread.id)
  await thread.prompt('RUN sleep 5; echo too late')
  await thread.until('the command', event => event.type === 'tool/call' && JSON.stringify(event).includes('too late'))
  await day.studio.unplug()
  await day.studio.start()
  const { seq } = await thread.until('the next turn', event => event.type === 'user/message' && JSON.stringify(event).includes('session-auto-resume'))
  const { data } = await thread.until('its end', event => event.type === 'turn/end' && event.seq > seq)
  assert.equal(data.reason.kind, 'completed')
  assert.match(await thread.say('Still there?'), /heard: Still there/)
  thread.close()
})
