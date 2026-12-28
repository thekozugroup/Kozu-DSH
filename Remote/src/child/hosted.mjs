/**
 * AI providers that work only inside DSH on a person's main computer, for
 * example because the person signed in to them there.
 *
 * dsh-remote puts this plugin into the DSH it runs on a device. A model call
 * goes to the main computer as a whole, and what the model says comes back
 * piece by piece. Its other half is `hosted.js` of the DSH plugin.
 */
import { LlmAdapter, LlmError, resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'

export const name = 'dsh-remote-hosted'
export const inject = ['llm', 'attachments']

/** Failures that DSH may answer with another try. */
const CODES = new Map([[401, 'INVALID_CREDENTIAL'], [404, 'UNKNOWN_MODEL'], [503, 'SERVER']])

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

class Hosted extends LlmAdapter {
  /** The size in which a model wants an image. An image never changes. @type {Map<string, any>} */
  #sizes = new Map()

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

  async* stream({ signal, provider, ...request }) {
    const images = await this.#images(provider, request, signal)
    const answer = await this.#ask(provider, 'stream', { request, images }, signal)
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
  async #images(provider, { model, messages }, signal) {
    const { attachments } = this.ctx
    const blocks = messages.flatMap(message => message.content).filter(block => block.type === 'image')
    const refs = new Map(blocks.map(({ attachment }) => [attachment.attachmentId, attachment]))
    const seen = new Set(blocks.filter(block => block.offloaded !== true).map(({ attachment }) => attachment.attachmentId))
    const sizeOf = id => JSON.stringify([provider, model, id])
    const unknown = [...seen].filter(id => !this.#sizes.has(sizeOf(id)))
    if (unknown.length > 0) {
      const answer = await this.#ask(provider, 'sizes', { model, images: unknown.map(id => refs.get(id)) }, signal)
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

  async #ask(provider, what, body, signal) {
    const answer = await fetch(`${this.providers.get(provider).address}/${what}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    }).catch((error) => {
      signal?.throwIfAborted()
      throw lost(error)
    })
    if (answer.ok) return answer
    const said = await answer.json().catch(() => undefined)
    throw new LlmError(said?.error?.message || `The main computer answered with status ${answer.status}`, CODES.get(answer.status) ?? `HTTP_${answer.status}`, { status: answer.status })
  }
}

/** The model may have worked on it, and nobody knows how far. */
function lost(cause) {
  return new LlmError('The connection to the main computer broke off before the answer was complete', 'TRANSPORT', { cause })
}
