/** One thread as the page of a DSH shows it. */
import { randomUUID } from 'node:crypto'

const textOf = message => (message?.content ?? []).map(part => part.text ?? '').join('')

export class Thread {
  events = []
  /** How often DSH ended the stream, and why it finally broke. */
  reopened = -1
  failure
  #changed = new Set()
  #open = true
  #show = () => {}

  /** @param {import('./dsh.mjs').Dsh} dsh */
  constructor(dsh, sessionId) {
    this.dsh = dsh
    this.id = sessionId
    this.shown = new Promise((resolve) => { this.#show = resolve })
    void this.#follow()
  }

  /** A new thread in a project. */
  static async create(dsh, workspaceId) {
    const { sessionId } = await dsh.call('session/create', { request: { workspaceId } })
    return new Thread(dsh, sessionId)
  }

  async #follow() {
    while (this.#open && this.failure === undefined) {
      this.reopened++
      let first = true
      try {
        const stream = this.dsh.stream('session/follow', { request: { address: { kind: 'session', sessionId: this.id }, assistantStream: true } })
        for await (const frame of stream) {
          if (!this.#open) return
          if (frame.type === 'snapshot') this.events = frame.records.map(record => record.event)
          else if (first) throw new Error(`a stream began with ${frame.type}`)
          else if (frame.type === 'event') this.events.push(frame.event)
          first = false
          this.#show()
          for (const check of this.#changed) check()
        }
        // To the page, an end before the first item is a failure for good.
        if (first) throw new Error('the stream ended before it began')
      } catch (error) {
        this.failure = error
        this.#show()
        for (const check of this.#changed) check()
      }
    }
  }

  /** The first event that `wanted` accepts, now or later. */
  until(what, wanted, patience = 20_000) {
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(late)
        this.#changed.delete(check)
        settle(value)
      }
      const check = () => {
        const event = this.events.find(wanted)
        if (event !== undefined) finish(resolve, event)
        else if (this.failure !== undefined) finish(reject, this.failure)
      }
      const late = setTimeout(() => {
        finish(reject, new Error(`waited ${patience / 1000} s for ${what}; last: ${this.events.slice(-3).map(event => JSON.stringify(event).slice(0, 300)).join('\n')}`))
      }, patience)
      this.#changed.add(check)
      check()
    })
  }

  get #last() {
    return this.events.at(-1)?.seq ?? -1
  }

  /** Send a message without waiting for the answer. Returns the end of its turn. */
  async prompt(text, content = [{ type: 'text', text }]) {
    await this.shown
    const after = this.#last
    await this.dsh.call('session/prompt', { request: { requestId: randomUUID(), sessionId: this.id, mode: 'queue', content } })
    return {
      end: patience => this.until(`the end of the turn "${text}"`, event => event.type === 'turn/end' && event.seq > after, patience),
      reply: async (patience) => {
        const { data, seq } = await this.until(`the end of the turn "${text}"`, event => event.type === 'turn/end' && event.seq > after, patience)
        if (data.reason.kind !== 'completed') throw new Error(`the turn "${text}" ended with ${JSON.stringify(data.reason)}`)
        return textOf(this.events.findLast(event => event.type === 'assistant/message' && event.seq < seq)?.data.message)
      },
    }
  }

  /** Send a message and return the answer. */
  async say(text, patience) {
    return (await this.prompt(text)).reply(patience)
  }

  close() {
    this.#open = false
  }
}
