/**
 * AI providers that work only inside DSH on a person's main computer, for
 * example because the person signed in to them there.
 *
 * dsh-remote puts this plugin into the DSH it runs on a device. A model call
 * goes to the main computer as a whole, and what the model says comes back
 * piece by piece. Its other half is `hosted.js` of the DSH plugin.
 *
 * While no main computer is there, dsh-remote may answer with a loan: what the
 * plugin that serves the provider over there gave to this device, so that it can
 * make the call itself. That is the plugin's own adapter and what it needs, such
 * as the pass of a sign-in for some days.
 */
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { LlmAdapter, LlmError, resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'

export const name = 'dsh-remote-hosted'
export const inject = ['llm', 'attachments']

/** Failures that DSH may answer with another try. */
const CODES = new Map([[401, 'INVALID_CREDENTIAL'], [404, 'UNKNOWN_MODEL'], [503, 'SERVER']])
/** The status of an answer that is a loan, and the header that names one that did not work, by its `until`. */
const LENT = 409
const REFUSED_LOAN = 'x-dsh-remote-refused-loan'

/**
 * @param {any} ctx
 * @param {{ keyVariable: string, providers: { id: string, name: string, address: string, models: any[], retryPolicy: any }[] }} config
 */
export function apply(ctx, { keyVariable, providers }) {
  if (providers.length === 0) return
  // One adapter for all of them: which provider may see what another one left in
  // a conversation is decided on the main computer, by its own adapters.
  ctx.llm.registerAdapter(providers.map(provider => provider.id), new Hosted(ctx, process.env[keyVariable], providers))
}

/** Instead of an answer. */
class Lent extends Error {
  /** @param {string} loan */
  constructor(loan) {
    super('There is a loan')
    this.loan = loan
  }
}

class Hosted extends LlmAdapter {
  /** The size in which a model wants an image. An image never changes. @type {Map<string, any>} */
  #sizes = new Map()
  /** The loan in use for a provider, and the adapter made from it. @type {Map<string, { loan: string, adapter: Promise<LlmAdapter> }>} */
  #lent = new Map()

  constructor(ctx, key, providers) {
    super()
    this.ctx = ctx
    this.key = key
    this.providers = new Map(providers.map(provider => [provider.id, provider]))
  }

  providerInfo(id) {
    return { id, name: this.providers.get(id).name }
  }

  providerRetryPolicy(id) {
    return resolveRetryPolicy(this.providers.get(id).retryPolicy, name)
  }

  async listModels(provider) {
    return this.providers.get(provider).models
      .map(({ context, defaultMaxTokens, reasoning, systemPromptUpdate, toolUpdate, ...model }) => ({ ...model, provider }))
  }

  async resolveModel(provider, id) {
    const model = this.providers.get(provider).models.find(model => model.id === id)
    if (model === undefined) throw new LlmError(`${this.providers.get(provider).name} on the main computer does not offer the model ${id}`, 'UNKNOWN_MODEL')
    return { ...model, provider }
  }

  async* stream(options) {
    const { provider, model } = options
    for (let refused; ;) {
      let loan
      try {
        return yield* this.#streamThere(options, refused)
      } catch (error) {
        // Nobody came yet. This may last a night, and DSH would give up after a few of these.
        if (refused !== undefined && error.code === 'SERVER') {
          refused = undefined
          await setTimeout(5000, undefined, { signal: options.signal })
          continue
        }
        if (!(error instanceof Lent)) throw error
        loan = error.loan
      }
      const adapter = await this.#borrow(provider, loan)
      if (adapter !== undefined) {
        let hasBegun = false
        try {
          // DSH does this before it asks a provider for an answer, but it knows only this adapter.
          await adapter.resolveModel(provider, model).catch(() => {})
          for await (const chunk of adapter.stream(options)) {
            hasBegun = true
            yield chunk
          }
          return
        } catch (error) {
          if (hasBegun || !['INVALID_CREDENTIAL', 'TRANSPORT'].includes(error.code)) throw error
          // This device is offline itself, so nothing was sent. DSH would try only five times.
          if (error.code === 'TRANSPORT') {
            await setTimeout(5000, undefined, { signal: options.signal })
            continue
          }
        }
      }
      // Now dsh-remote waits for a main computer, or for a loan that is newer.
      refused = JSON.parse(loan).until
    }
  }

  /** The adapter that a loan brings along, or nothing if it does not work here. */
  #borrow(provider, loan) {
    const known = this.#lent.get(provider)
    if (known?.loan === loan) return known.adapter
    const adapter = (async () => {
      const { module, data } = JSON.parse(loan)
      const file = new URL(`dsh-remote-loan-${Buffer.from(provider).toString('hex')}.mjs`, import.meta.url)
      await writeFile(file, module, { mode: 0o600 })
      // Without the hash, a newer one would be taken for the one that is loaded.
      const { borrow } = await import(`${file}?${createHash('sha256').update(module).digest('hex')}`)
      return borrow(this.ctx, data)
    })().catch((error) => { console.error(`the loan for ${provider} does not work: ${error}`) })
    this.#lent.set(provider, { loan, adapter })
    return adapter
  }

  async* #streamThere({ signal, provider, ...request }, refused) {
    const images = await this.#images(provider, request, signal, refused)
    const answer = await this.#ask(provider, 'stream', { request, images }, signal, refused)
    // The main computer is back, and has a new one for the next time.
    this.#lent.delete(provider)
    let rest = ''
    try {
      for await (const text of answer.body.pipeThrough(new TextDecoderStream())) {
        const lines = (rest + text).split('\n')
        rest = lines.pop()
        // An empty line only says that the main computer is still there.
        for (const line of lines.filter(Boolean)) {
          const chunk = JSON.parse(line)
          yield chunk
          if (chunk.type === 'finish') return
        }
      }
    } catch (error) {
      signal?.throwIfAborted()
      throw lost(error)
    }
    throw lost()
  }

  /**
   * The images of a conversation are files on this device. The main computer
   * gets those the model is going to see, in the size it wants, and where all
   * of them are, because the model is told and may open one with a tool.
   */
  async #images(provider, { model, messages }, signal, refused) {
    const { attachments } = this.ctx
    const blocks = messages.flatMap(message => message.content).filter(block => block.type === 'image')
    const refs = new Map(blocks.map(({ attachment }) => [attachment.attachmentId, attachment]))
    const seen = new Set(blocks.filter(block => block.offloaded !== true).map(({ attachment }) => attachment.attachmentId))
    const sizeOf = id => JSON.stringify([provider, model, id])
    const unknown = [...seen].filter(id => !this.#sizes.has(sizeOf(id)))
    if (unknown.length > 0) {
      const answer = await this.#ask(provider, 'sizes', { model, images: unknown.map(id => refs.get(id)) }, signal, refused)
      const sizes = await answer.json().catch((error) => { throw lost(error) })
      unknown.forEach((id, index) => this.#sizes.set(sizeOf(id), sizes[index]))
    }
    const place = path => this.ctx.get('fs')?.processPathFromHostPath(path)
    return Object.fromEntries(await Promise.all([...refs].map(async ([id, ref]) => {
      const path = resolveImageAttachmentAccess(attachments, place, ref)?.readonlyPath
      if (!seen.has(id)) return [id, { path }]
      const { data, ...version } = await attachments.readImageRequest(ref, this.#sizes.get(sizeOf(id)), signal)
      return [id, { path, version: { ...version, data: Buffer.from(data).toString('base64') } }]
    })))
  }

  async #ask(provider, what, body, signal, refused) {
    const answer = await fetch(`${this.providers.get(provider).address}/${what}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json', ...refused !== undefined && { [REFUSED_LOAN]: String(refused) } },
      body: JSON.stringify(body),
      signal,
    }).catch((error) => {
      signal?.throwIfAborted()
      throw lost(error)
    })
    if (answer.ok) return answer
    if (answer.status === LENT) throw new Lent(await answer.text())
    const said = await answer.json().catch(() => undefined)
    throw new LlmError(said?.error?.message || `The main computer answered with status ${answer.status}`, CODES.get(answer.status) ?? `HTTP_${answer.status}`, { status: answer.status })
  }
}

/** The model may have worked on it, and nobody knows how far. */
function lost(cause) {
  return new LlmError('The connection to the main computer broke off before the answer was complete', 'TRANSPORT', { cause })
}
