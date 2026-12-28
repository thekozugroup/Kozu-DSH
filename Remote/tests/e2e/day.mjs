/** What the tests share: one Parent, one device, a model provider, and short names for common calls. */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Lab, until } from './lab.mjs'
import { Thread } from './thread.mjs'

export const KEY = 'only-the-parent-knows-this'
export const ICON = 'dsw-icon-hub-outline-regular'

const mock = model => ({
  displayName: 'Mock', api: 'openai-responses', baseURL: model.address, headers: { Authorization: `Bearer ${KEY}` },
  models: ['mock-large', 'mock-small'].map(name => ({ id: name, name, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 8000 })),
})
/** The same provider as DSH's settings page saves it, and as a plugin brings it. */
export const saved = model => ({ id: 'llm-pi-ai', config: { providers: { mock: mock(model) } } })
export const plugged = model => ({ insert: [{ id: 'mock', name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: { provider: 'mock', ...mock(model) } }] })

/** Settings a user of DSH would have made. `chosen` is the default model. */
export const rows = (model, chosen = { provider: 'mock', model: 'mock-large' }, provider = saved) => [
  provider(model),
  { id: 'agent-default-model', config: chosen },
  // Offered only where its key is set.
  { id: 'llm-deepseek', config: { baseURL: model.deepseek, models: [{ id: 'deepseek-next', name: 'Next', contextWindow: 500_000 }] } },
]

export const refuses = code => (error) => { assert.equal(error.code, code, error.message); return true }

/** The next thing DSH asks the person about. */
export async function asked(events) {
  for (;;) {
    const { value } = await events.next()
    if (value.type === 'waterfall') return value
  }
}

/** A Parent called "laptop" and a device called "Studio", running but not yet paired. */
export class Day {
  static async begin({ device = true, variables = {} } = {}) {
    const day = new Day()
    day.lab = await Lab.open()
    try {
      day.model = await day.lab.model(KEY)
      ;[day.laptop, day.studio] = await Promise.all([
        day.lab.parent('laptop', rows(day.model), { DEEPSEEK_API_KEY: KEY, ...variables }).then(parent => parent.start()),
        device ? day.lab.child('Studio').then(child => child.start()) : undefined,
      ])
    } catch (error) {
      await day.end()
      throw error
    }
    return day
  }

  /** The same with a project and a thread on each of them, and an icon for the device. */
  static async underway() {
    const day = await Day.begin()
    day.id = await day.laptop.pair(day.studio)
    day.solar = await day.project(day.id, 'Solar Tracker')
    day.thread = await Thread.create(day.laptop.dsh, day.solar)
    const path = join(day.laptop.folder, 'local-notes')
    await mkdir(path)
    day.local = (await day.laptop.dsh.call('workspace/create', { request: { path } })).workspace.workspaceId
    day.here = await Thread.create(day.laptop.dsh, day.local)
    await Promise.all([
      day.laptop.dsh.remote('setIcon', { device: day.id, icon: ICON }), day.thread.say('RUN echo made > notes.txt'), day.here.say('Hello'),
    ])
    return day
  }

  workspaces = async () => (await this.laptop.dsh.first('workspace/follow')).value
  sessions = async () => (await this.laptop.dsh.call('session/list', { _request: {} })).items
  project = async (device, name) => (await this.laptop.dsh.remote('createProject', { device, name })).workspaceId
  end = () => this.lab.close()

  /** Set a device up over SSH. `answers` are for the questions of ssh, in their order. Returns the questions, and how it ended. */
  async setUp(address, answers, patience = 60_000) {
    const { invitation } = await this.laptop.dsh.remote('setUp', { address })
    const asked = []
    let last
    const end = await until('the end of the setup', async () => {
      const guest = (await this.laptop.state()).guests.find(guest => guest.invitation === invitation)
      if (guest.question !== undefined && guest.question.id !== last) {
        last = guest.question.id
        asked.push([guest.question.text, guest.question.confirm, guest.step])
        await this.laptop.dsh.remote('reply', { invitation, question: last, text: answers.shift() })
      }
      return (guest.device ?? guest.error) && guest
    }, patience)
    return { ...end, asked }
  }
}
