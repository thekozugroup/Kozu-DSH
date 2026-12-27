// A DSH conversation as Responses input items.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/translate/responses.ts, src/translate/resolved.ts, src/providers/replay.ts.
import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { LlmError, offloadedImageText, projectOffloadedImages, requestImageHandleText, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import { requestImageBudgetFailure, uniqueRequestImageRefs } from '@deepseek-ai/dsh-llm/message'
import { fields } from './json'
import type { Fields as Item } from './json'
import { hash, PLAIN, wireName } from './tools'

/** Whose answer it was. Encrypted reasoning means nothing to another account or model. */
export interface Owner { account: string; model: string }

/** What an answer needs back next turn, kept with DSH's message: one entry per block. */
export interface Kept { reasoning?: { summary: unknown[]; encrypted_content: string }; phase?: string }

// DSH's own limits for a request.
const IMAGE_PIXELS = 2048 * 2048
const IMAGE_BYTES = 1024 * 1024
const ALL_IMAGE_BYTES = 20 * 1024 * 1024
const MOST_IMAGES = 50

export function imageTarget({ width, height }: ImageAttachmentRef): ImageRequestTarget {
  const scale = Math.min(1, Math.sqrt(IMAGE_PIXELS / (width * height)))
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    maxImageBytes: IMAGE_BYTES,
    imageTargetBytes: IMAGE_BYTES,
  }
}

type Images = Map<string, { text: string; url: string }>

/** Reads the images of a conversation from DSH, once per request. */
export async function readImages(
  messages: readonly RequestMessage[],
  attachments: AttachmentStore | undefined,
  hostPath: (path: string) => string | undefined,
  signal: AbortSignal,
): Promise<{ messages: readonly RequestMessage[]; images: Images }> {
  const access = (ref: ImageAttachmentRef) => attachments && resolveImageAttachmentAccess(attachments, hostPath, ref)
  const refs = uniqueRequestImageRefs(messages)
  if (refs.length > 0 && !attachments) throw new LlmError('This DeepSeek Harness cannot read the images of the conversation.', 'UNSUPPORTED_CONTENT')
  const read = new Map<ImageAttachmentRef['attachmentId'], RequestImageAttachment>()
  await Promise.all(refs.map(async (ref) => { read.set(ref.attachmentId, await attachments!.readImageRequest(ref, imageTarget(ref), signal)) }))
  const tooMuch = requestImageBudgetFailure(messages, read, { representation: 'base64', maxBytes: ALL_IMAGE_BYTES, maxImages: MOST_IMAGES }, 'The conversation has too many images for one request.')
  if (tooMuch) throw LlmError.fromFailure(tooMuch)
  return {
    messages: projectOffloadedImages(messages, ref => offloadedImageText(ref, access(ref))),
    images: new Map(refs.map((ref) => {
      const image = read.get(ref.attachmentId)!
      return [ref.attachmentId, {
        text: requestImageHandleText(ref, image, access(ref)),
        url: `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`,
      }]
    })),
  }
}

const written = (content: readonly ContentBlock[]) =>
  content.flatMap(block => block.type === 'text' && block.text !== '' ? [block.text] : []).join('\n\n')

function parts(content: readonly ContentBlock[], images: Images): Item[] {
  return content.flatMap((block): Item[] => {
    if (block.type === 'text' && block.text !== '') return [{ type: 'input_text', text: block.text }]
    const image = block.type === 'image' ? images.get(block.attachment.attachmentId) : undefined
    return image ? [{ type: 'input_text', text: image.text }, { type: 'input_image', image_url: image.url }] : []
  })
}

/** Splits off the system prompt a conversation begins with. */
export function systemPrompt(system: string | undefined, messages: readonly RequestMessage[]): [string, readonly RequestMessage[]] {
  const first = messages.findIndex(message => message.role !== 'system')
  const end = first === -1 ? messages.length : first
  return [[system, ...messages.slice(0, end).map(message => written(message.content))].filter(Boolean).join('\n\n'), messages.slice(end)]
}

function keptOf(message: RequestMessage, owner: Owner): { mine: boolean; blocks: Kept[] } | undefined {
  const state = fields(message.role === 'assistant' ? message.source.replayState : undefined)
  const from = fields(state?.response)
  const blocks = state?.blocks
  if (from?.model !== owner.model || !Array.isArray(blocks) || blocks.length !== message.content.length) return undefined
  return { mine: from.account === owner.account, blocks: blocks.map(block => fields(block) ?? {}) }
}

/**
 * @param owner - the account and model the request goes to. Reasoning of any other stays behind; texts and tool calls go along.
 * @param role - what this API calls a system message inside the conversation.
 */
export function toInput(messages: readonly RequestMessage[], images: Images, owner: Owner, withReasoning: boolean, role: 'developer' | 'system'): Item[] {
  const input: Item[] = []
  const used = new Set<string>()
  const callId = (id: string) => {
    // Some providers count their calls anew in every answer.
    const wire = PLAIN.test(id) && !used.has(id) ? id : `call_${hash(`${used.size} ${id}`).slice(0, 32)}`
    used.add(wire)
    return wire
  }
  messages.forEach((message, at) => {
    if (message.role === 'user') {
      const content = parts(message.content, images)
      if (content.length > 0) input.push({ type: 'message', role: 'user', content })
    } else if (message.role === 'system' || message.role === 'developer') {
      const said = written(message.content)
      if (said !== '') input.push({ type: 'message', role, content: [{ type: 'input_text', text: said }] })
    } else if (message.role === 'assistant') {
      const kept = keptOf(message, owner)
      const calls: [id: string, wire: string][] = []
      // Reasoning goes only in front of what came of it; alone it is refused.
      let thoughts: Item[] = []
      message.content.forEach((block, index) => {
        const { reasoning, phase } = kept?.blocks[index] ?? {}
        if (block.type === 'reasoning' && reasoning && kept?.mine && withReasoning) thoughts.push({ type: 'reasoning', ...reasoning })
        if (block.type === 'text' && block.text !== '') {
          input.push(...thoughts, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: block.text }], ...phase ? { phase } : {} })
          thoughts = []
        }
        if (block.type === 'tool-call') {
          const wire = callId(block.id)
          calls.push([block.id, wire])
          input.push(...thoughts, { type: 'function_call', call_id: wire, name: wireName(block.name), arguments: block.arguments.trim() || '{}' })
          thoughts = []
        }
      })
      if (calls.length > 0) input.push(...results(messages, at, calls, images))
    }
    // A tool's result goes right behind its call, where both APIs want it.
  })
  return input
}

const UNKNOWN_RESULT = 'The tool call has no recorded result. Its outcome is unknown; check the state of things before repeating anything that may have side effects.'

/** One output for every call, and the images among them, which outputs cannot carry everywhere, as a message behind. */
function results(messages: readonly RequestMessage[], at: number, calls: [string, string][], images: Images): Item[] {
  const next = messages.findIndex((message, index) => index > at && message.role === 'assistant')
  const answers = messages.slice(at + 1, next === -1 ? undefined : next)
  const pictures: Item[] = []
  const outputs = calls.map(([id, wire]) => {
    const answer = answers.find(message => message.role === 'tool' && message.toolCallId === id)
    const shown = answer?.content.some(block => block.type === 'image') ? parts(answer.content.filter(block => block.type === 'image'), images) : []
    if (shown.length > 0) pictures.push({ type: 'input_text', text: `Images from tool result ${wire}:` }, ...shown)
    const said = answer ? written(answer.content) || (shown.length > 0 ? '(the images follow)' : '(no output)') : UNKNOWN_RESULT
    return { type: 'function_call_output', call_id: wire, output: said }
  })
  return pictures.length > 0 ? [...outputs, { type: 'message', role: 'user', content: pictures }] : outputs
}
