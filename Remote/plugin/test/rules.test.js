import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Rules } from '../lib/rules.js'

const folder = await mkdtemp(join(tmpdir(), 'dsh-remote-rules-'))
after(() => rm(folder, { recursive: true }))
const [policy, first, second] = ['policy.md', 'first.md', 'second.md'].map(name => join(folder, name))

test('a device gets what the user wrote for agents, and again only after a change', async () => {
  const [told, said] = [[], []]
  const device = { id: 'studio', linked: true, info: { name: 'Studio' }, ask: async (request) => { told.push(request) } }
  const rules = new Rules(text => said.push(text), { policy, instructions: [first, second] })
  await rules.update(device)
  assert.deepEqual(told.map(request => JSON.parse(JSON.stringify(request))), [{ op: 'setRules', rules: {} }], 'a device may still have older ones')

  await writeFile(policy, '# Policy\n')
  await writeFile(first, 'Be brief.\n')
  await writeFile(second, '\n')
  await rules.update(device)
  await rules.update(device)
  assert.deepEqual(told.slice(1), [{ op: 'setRules', rules: { policy: '# Policy', instructions: 'Be brief.' } }])

  device.linked = false
  await rules.update(device)
  device.linked = true
  await writeFile(second, 'Ask first.')
  await writeFile(policy, 'x'.repeat(300_000))
  await rules.update(device)
  assert.deepEqual(told.at(-1), { op: 'setRules', rules: { policy: undefined, instructions: 'Be brief.\n\nAsk first.' } })
  assert.match(said.join(), /policy\.md is too long/)

  device.ask = async () => { throw new Error('gone') }
  await writeFile(first, 'Other.')
  await rules.update(device)
  assert.match(said.at(-1), /Studio did not take over the instructions for agents: gone/)
  device.ask = async (request) => { told.push(request) }
  await rules.update(device)
  assert.equal(told.length, 4, 'told after it failed')

  rules.forget('studio')
  await rules.update(device)
  assert.equal(told.length, 5, 'a device that was removed and added again knows nothing')
})

test('the same problem is logged once, although the files are read again and again', async () => {
  const said = []
  const device = { id: 'studio', linked: true, info: { name: 'Studio' }, ask: async () => { throw new Error('gone') } }
  const rules = new Rules(text => said.push(text), { policy, instructions: [folder] })
  await writeFile(policy, 'x'.repeat(300_000))
  for (let round = 0; round < 3; round++) await rules.update(device)
  assert.equal(said.length, 3, said.join('\n'))
  await writeFile(policy, 'Short.')
  await rules.update(device)
  await writeFile(policy, 'x'.repeat(300_000))
  await rules.update(device)
  assert.equal(said.length, 4, 'and once more when it comes back')
})
