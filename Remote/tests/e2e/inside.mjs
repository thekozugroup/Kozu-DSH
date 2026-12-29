/**
 * An AI provider that works only inside the DSH it is loaded into, like one the
 * person signed in to. Its replies are decided by the last user message.
 *
 *   an image         says what the model gets to see, and where the file is
 *   "RUN <command>"  asks for the shell tool, then reports what it printed
 *   "SLOW"           says a word, and then nothing until somebody gives up
 *   "PAUSE"          says a word, and the rest six seconds later
 *   "BUSY"           fails for now
 *   "LEARN"          offers one more model from now on
 *   "ENDED"          says that a loan no longer works
 *   anything else    repeats the message
 *
 * What it was asked is in the file `inside.log` next to it, one line for each call.
 *
 * It lends itself to other computers, the way Quota does.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { LlmAdapter, LlmError, requestImageHandleText, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'

export const name = 'inside'
export const inject = ['llm', 'attachments']

const LOG = new URL('inside.log', import.meta.url)
const note = said => appendFileSync(LOG, `${JSON.stringify(said)}\n`)
const textOf = content => content.map(block => block.text ?? '').join('')
const MODELS = [
  {
    id: 'inner-large', name: 'Inner Large', inputModalities: ['text', 'image'], context: { contextWindow: 200_000 },
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
  },
  { id: 'inner-small', name: 'Inner Small', inputModalities: ['text'], context: { contextWindow: 50_000 } },
]

export function apply(ctx) {
  ctx.llm.registerAdapter(['inside'], new Inside(ctx))
  const until = Date.now() + 3600_000
  ctx.provide('quotaLoans', {
    providers: ['inside'],
    lend: async () => ({ until, module: readFileSync(new URL(import.meta.url), 'utf8'), data: { token: 'lent-token', long: 'x'.repeat(100_000) } }),
    onChange: () => {},
  })
}

export const borrow = (ctx, { token }) => new Inside(ctx, token)

class Inside extends LlmAdapter {
  constructor(ctx, token) {
    super()
    this.ctx = ctx
    this.token = token
  }

  providerInfo(id) { return { id, name: 'Inside' } }
  imageRequestTarget() { return { width: 8, height: 8, maxImageBytes: 100_000, imageTargetBytes: 100_000 } }
  async listModels(provider) { return MODELS.map(({ context, reasoning, ...model }) => ({ ...model, provider })) }
  async resolveModel(provider, id) { return { ...MODELS.find(model => model.id === id), provider } }

  async* stream({ model, messages, reasoningEffort, sessionId, purpose, signal }) {
    const last = messages.at(-1)
    const asked = messages.filter(message => message.role === 'user')
      .map(message => textOf(message.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim())
      .filter(text => text !== '' && !text.startsWith('[model changed:')).at(-1) ?? ''
    // What the model said before is only of use to whom it belongs.
    const kept = messages.filter(message => message.source?.replayState?.response === 'mine').length
    note({ model, asked: asked.slice(-200), reasoningEffort, sessionId, purpose, kept })
    if (asked.includes('ENDED') && this.token !== undefined) throw new LlmError('This loan has ended', 'INVALID_CREDENTIAL')
    if (asked.includes('BUSY')) throw new LlmError('Too many requests for now', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 50 })

    const command = /RUN (.*)/.exec(asked)?.[1]
    if (command !== undefined && last.role !== 'tool') {
      const call = { type: 'tool-call', id: `call-${messages.length}`, name: 'bash', arguments: JSON.stringify({ command, description: 'Test' }) }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
      yield { type: 'block-end', index: 0, block: call }
      yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: 'mine' } }
      return
    }

    const { attachments } = this.ctx
    const pictures = messages.flatMap(message => message.content).filter(block => block.type === 'image' && block.offloaded !== true)
    const seen = await Promise.all(pictures.map(async ({ attachment }) => {
      const version = await attachments.readImageRequest(attachment, this.imageRequestTarget(), signal)
      return `${requestImageHandleText(attachment, version, resolveImageAttachmentAccess(attachments, path => path, attachment))} (${version.data.length} bytes)`
    }))
    const words = [
      last.role === 'tool' ? `The command answered: ${textOf(last.content)}` : `${model} heard: ${asked.slice(-300)}`,
      ...seen.map(text => ` | ${text}`),
    ]
    yield { type: 'block-start', index: 0, blockType: 'text' }
    for (const text of words) yield { type: 'text-delta', index: 0, text }
    if (asked === 'LEARN') {
      MODELS.push({ ...MODELS[1], id: 'inner-new', name: 'Inner New' })
      this.ctx.emit('llm/models-updated', 'inside')
    }
    if (asked.includes('PAUSE')) await new Promise(resolve => setTimeout(resolve, 6000))
    if (asked.includes('SLOW')) {
      await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
      note({ gaveUp: true })
      signal.throwIfAborted()
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: words.join('') } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: 'mine' } }
  }
}
