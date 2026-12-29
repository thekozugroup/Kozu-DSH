/**
 * An AI provider that works only inside DSH on the Parent, such as one the
 * person signed in to. Its key never leaves the Parent, and neither does it have
 * an address that a device could ask.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { rows } from './day.mjs'
import { Lab, until } from './lab.mjs'
import { Thread } from './thread.mjs'

/** One pixel. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

let lab, laptop, studio, project, thread
const calls = () => readFileSync(join(laptop.folder, 'dsh/profiles/web/inside.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const own = () => calls().filter(call => call.sessionId === thread.id && call.purpose === undefined)

const says = async (words, thread) => {
  const { seq } = await thread.until(words, event => event.type === 'assistant/message' && JSON.stringify(event).includes(words), 60_000)
  await thread.until('the end of its turn', event => event.type === 'turn/end' && event.seq > seq)
}

before(async () => {
  lab = await Lab.open()
  const model = await lab.model('unused')
  laptop = await lab.parent('laptop', [
    ...rows(model, { provider: 'inside', model: 'inner-large' }),
    { insert: [{ id: 'inside', name: './inside.mjs' }] },
  ])
  await copyFile(new URL('inside.mjs', import.meta.url), join(laptop.folder, 'dsh/profiles/web/inside.mjs'))
  ;[, studio] = await Promise.all([laptop.start(), lab.child('Studio').then(child => child.start())])
  const device = await laptop.pair(studio)
  project = (await laptop.dsh.remote('createProject', { device, name: 'Solar Tracker' })).workspaceId
})
after(() => lab?.close())

test('a thread on the device uses it, with everything the model needs to know', async () => {
  const provider = await until('the provider', async () => (await laptop.state()).providers.find(({ name }) => name === 'Inside'))
  assert.deepEqual(provider, { id: 'inside', name: 'Inside', shared: true, hosted: true, local: false, lends: true })
  thread = await Thread.create(laptop.dsh, project)
  assert.equal(await thread.say('Hello there'), 'inner-large heard: Hello there')
  assert.equal(own().at(-1).reasoningEffort, 'low', 'the effort the provider suggests')
  await laptop.dsh.call('session/selectModel', { request: { sessionId: thread.id, provider: 'inside', model: 'inner-large', reasoningEffort: 'high' } })
  const folder = join(studio.projects, 'Solar-Tracker')
  assert.match(await thread.say('RUN pwd'), new RegExp(`The command answered: [\\s\\S]*${folder}`))
  assert.equal(own().at(-1).reasoningEffort, 'high')
  assert.ok(own().at(-1).kept >= 2, 'the provider gets back what it left in the conversation')
})

test('it sees the images of the device, which stay there', async () => {
  const text = 'What is this?'
  const picture = await Thread.create(laptop.dsh, project)
  const turn = await picture.prompt(text, [{ type: 'image', mediaType: 'image/png', data: PNG }, { type: 'text', text }])
  const reply = await turn.reply()
  picture.close()
  assert.match(reply, /inner-large heard: What is this\? \| Image .*request preview 1x1px/)
  const [, path] = /"(\/[^"]+)"/.exec(reply)
  assert.ok(path.startsWith(studio.state) && existsSync(path), `a thread there can open ${path}`)
  const kept = await readdir(join(laptop.folder, 'dsh'), { recursive: true })
  assert.deepEqual(kept.filter(name => /\.(png|webp|jpe?g)$/.test(name)), [], 'nothing of it is left on the Parent')
})

test('giving up on an answer reaches the provider', async () => {
  const turn = await thread.prompt('SLOW')
  await until('the call', () => own().at(-1).asked === 'SLOW')
  await laptop.dsh.call('session/cancel', { request: { sessionId: thread.id } })
  assert.equal((await turn.end()).data.reason.kind, 'aborted')
  await until('the provider to hear of it', () => calls().at(-1).gaveUp)
})

test('a turn goes on while the models here change', async () => {
  const other = await Thread.create(laptop.dsh, project)
  const turn = await thread.prompt('PAUSE')
  let over = false
  const reply = turn.reply().finally(() => { over = true })
  await until('the call', () => own().at(-1).asked === 'PAUSE')
  await other.say('LEARN')
  const choose = () => laptop.dsh.call('session/selectModel', { request: { sessionId: other.id, provider: 'inside', model: 'inner-new' } })
  await until('the new model on the device', async () => { await choose(); return true })
  assert.equal(over, false)
  assert.equal(await other.say('Hello'), 'inner-new heard: Hello')
  assert.equal(await reply, 'inner-large heard: PAUSE')
  other.close()
})

test('what has no model of its own there follows the choice made here', async () => {
  const [small, large] = ['mock-small', 'mock-large'].map(model => ({ provider: 'mock', model }))
  const choose = (ns, patch) => laptop.dsh.call('settings/update', { ns, patch })
  const turn = await thread.prompt('PAUSE')
  await choose('auxiliary-model-session-title', { model: small })
  await choose('subagent-model-selection-settings', { enabled: true, allowedModels: [small, large], defaultModel: small })
  await choose('agent-team', { defaultEnabled: true })
  await until('a title from the other model, and teamwork', async () => {
    const fresh = await Thread.create(laptop.dsh, project)
    await fresh.say('Hello')
    const { data } = await fresh.until('a title', event => event.type === 'session/title-llm-request')
    fresh.close()
    return data.route.model === small.model && fresh.events.some(event => event.type === 'team/mode' && event.data.enabled)
  })
  assert.equal(await turn.reply(), 'inner-large heard: PAUSE', 'nothing was interrupted')
})

test('what the provider refuses is told as it said it', async () => {
  const { data } = await (await thread.prompt('BUSY')).end(40_000)
  assert.equal(data.reason.kind, 'error')
  assert.match(JSON.stringify(data.reason), /Too many requests for now/)
  assert.ok(own().filter(call => call.asked === 'BUSY').length > 1, 'after some tries, as here')
})

test('a device that may keep the keys goes on with what the provider lent, and waits only for what that cannot do', async () => {
  const { id } = await laptop.device('Studio')
  const kept = () => readFileSync(join(studio.state, 'child/supplies.json'), 'utf8').includes('lent-token')
  const there = join(studio.state, 'child/dsh/profiles/child/inside.log')
  assert.ok(!kept())
  await laptop.dsh.remote('trust', { device: id, trusted: true })
  await until('the loan', kept)
  assert.equal(await thread.say('Hello again'), 'inner-large heard: Hello again')
  assert.ok(!existsSync(there), 'the Parent does it while it is there')

  await thread.prompt('PAUSE alone')
  await until('the call', () => own().at(-1).asked === 'PAUSE alone')
  thread.close()
  await laptop.stop('SIGKILL')
  let dsh = studio.dsh()
  let alone = new Thread(dsh, thread.id)
  await says('inner-large heard: PAUSE alone', alone)
  const [picture, text] = [{ type: 'image', mediaType: 'image/png', data: PNG }, 'Look']
  assert.match(await (await alone.prompt(text, [picture, { type: 'text', text }])).reply(), /inner-large heard: Look \| Image .*request preview 1x1px/)

  // Without the Parent it starts again as well.
  alone.close()
  await dsh.close()
  await studio.stop()
  await studio.start()
  dsh = studio.dsh()
  alone = new Thread(dsh, thread.id)
  assert.match(await alone.say('RUN pwd'), /The command answered: [\s\S]*Solar-Tracker/)
  await alone.prompt('ENDED')
  alone.close()
  await dsh.close()
  await laptop.start()
  thread = new Thread(laptop.dsh, thread.id)
  await says('inner-large heard: ENDED', thread)
  await laptop.dsh.remote('trust', { device: id, trusted: false })
  await until('the end of the loan', () => !kept())
})

test('a thread waits for the Parent, and then goes on', async () => {
  await thread.prompt('RUN sleep 2; echo patient')
  thread.close()
  await laptop.stop('SIGKILL')
  await new Promise(resolve => setTimeout(resolve, 6000))
  await laptop.start()
  thread = new Thread(laptop.dsh, thread.id)
  await says('The command answered: patient', thread)
  assert.match(await thread.say('Thank you'), /^inner-large heard: Thank you/)
})
