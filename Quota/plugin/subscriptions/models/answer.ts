// One answer of a Responses API, from its events to DSH's chunks.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/translate/responses.ts; and from
// opencodex (c) 2026 opencodex contributors, MIT: src/server/grok-upstream-envelope-echo.ts (repeated text of the Grok proxy).
import type { BuiltinLlmFailureCode, ContentBlock, FinishReason, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Tokens } from '../contract'
import { UpstreamError } from './failure'
import type { Kept, Owner } from './history'
import { fields, objects, text } from './json'
import type { Fields } from './json'

interface Block {
  index: number
  type: 'text' | 'reasoning' | 'tool-call'
  text: string
  /** The part of the item that is being written, so that a new one starts a paragraph. */
  part?: string
  callId: string
  name: string
  /** All its text has arrived. */
  whole: boolean
  closed: boolean
}

const count = (value: unknown) => typeof value === 'number' && value > 0 ? value : 0

export class Answer {
  /** The answer is complete, and its last chunks are out. */
  ended = false
  tokens: (Tokens & { cacheWriteTokens: number }) | null = null
  /** By type and place in the answer. */
  private readonly blocks = new Map<string, Block>()
  /** Items that got arguments without having been announced. */
  private readonly unknown = new Set<string>()
  private readonly kept: (Kept | null)[] = []

  constructor(private readonly options: {
    name: string
    owner: Owner
    /** The names the tools have in DSH. */
    toolNames: ReadonlyMap<string, string>
    /** The Grok proxy can send a text again from its beginning. */
    repeats: boolean
    refused: (event: Fields) => UpstreamError
  }) {}

  push(event: Fields): StreamChunk[] {
    const item = fields(event.item)
    const key = String(event.output_index ?? event.item_id ?? item?.id)
    const out: StreamChunk[] = []
    switch (event.type ?? (event.error ? 'error' : undefined)) {
      case 'response.output_item.added':
        if (item?.type === 'function_call' && text(item.call_id) && text(item.name)) this.open(key, 'tool-call', out, item)
        break
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        this.grow(this.open(key, 'text', out), event.delta, out)
        break
      case 'response.reasoning_summary_text.delta':
        this.grow(this.open(key, 'reasoning', out), event.delta, out, `summary ${event.summary_index}`)
        break
      case 'response.reasoning_text.delta':
        this.grow(this.open(key, 'reasoning', out), event.delta, out, `text ${event.content_index}`)
        break
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        const call = this.blocks.get(`tool-call ${key}`)
        if (!call) this.unknown.add(key)
        else if (event.type === 'response.function_call_arguments.delta') this.grow(call, event.delta, out)
        else {
          this.complete(call, text(event.arguments), out)
          call.whole = true
        }
        break
      }
      case 'response.output_item.done':
        if (item) this.finishItem(key, item, out)
        break
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
        this.end(event, out)
        break
      case 'response.failed':
      case 'error': {
        this.count(fields(event.response)?.usage)
        const error = this.options.refused(event)
        error.tokens = this.tokens
        throw error
      }
    }
    return out
  }

  private fail(message: string, code: BuiltinLlmFailureCode): never {
    throw new UpstreamError(message, code, { tokens: this.tokens })
  }

  private open(key: string, type: Block['type'], out: StreamChunk[], item?: Fields): Block {
    const known = this.blocks.get(`${type} ${key}`)
    if (known) return known
    const wireName = text(item?.name) ?? ''
    const block: Block = {
      index: this.blocks.size,
      type,
      text: '',
      callId: text(item?.call_id) ?? '',
      name: this.options.toolNames.get(wireName) ?? wireName,
      whole: false,
      closed: false,
    }
    this.blocks.set(`${type} ${key}`, block)
    this.unknown.delete(key)
    this.kept.push(null)
    out.push({ type: 'block-start', index: block.index, blockType: type })
    if (type === 'tool-call') out.push({ type: 'tool-call-delta', index: block.index, id: block.callId, name: block.name, argumentsDelta: '' })
    return block
  }

  private grow(block: Block, delta: unknown, out: StreamChunk[], part?: string): void {
    if (typeof delta !== 'string' || delta === '' || block.closed) return
    let added = delta
    // A short text can also repeat by itself; the finished item puts that right.
    if (this.options.repeats && block.type === 'text' && added.startsWith(block.text)) added = added.slice(block.text.length)
    if (added === '') return
    if (part !== block.part && block.text !== '') added = `\n\n${added}`
    block.part = part
    block.text += added
    const { index } = block
    if (block.type === 'tool-call') out.push({ type: 'tool-call-delta', index, id: block.callId, argumentsDelta: added })
    else out.push({ type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: added })
  }

  /** The finished text counts, whatever was streamed; what the stream left out is sent after it. */
  private complete(block: Block, final: string | undefined, out: StreamChunk[]): void {
    if (final === undefined || block.closed) return
    if (final.startsWith(block.text)) {
      const { index } = block
      const rest = final.slice(block.text.length)
      if (rest !== '' && block.type === 'tool-call') out.push({ type: 'tool-call-delta', index, id: block.callId, argumentsDelta: rest })
      else if (rest !== '') out.push({ type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: rest })
    }
    block.text = final
  }

  private close(block: Block, out: StreamChunk[]): void {
    if (block.closed) return
    block.closed = true
    const content: ContentBlock = block.type === 'tool-call'
      ? { type: 'tool-call', id: block.callId, name: block.name, arguments: block.text.trim() || '{}' }
      : { type: block.type, text: block.text }
    out.push({ type: 'block-end', index: block.index, block: content })
  }

  private finishItem(key: string, item: Fields, out: StreamChunk[]): void {
    if (item.type === 'message') {
      const said = objects(item.content).flatMap(part => part.type === 'refusal' ? part.refusal : part.type === 'output_text' ? part.text : [])
      if (!said.every(part => typeof part === 'string') || (said.length === 0 && !this.blocks.has(`text ${key}`))) return
      const block = this.open(key, 'text', out)
      this.complete(block, said.length > 0 ? said.join('') : undefined, out)
      if (text(item.phase)) this.kept[block.index] = { phase: item.phase as string }
      this.close(block, out)
    } else if (item.type === 'reasoning') {
      const thought = [item.summary, item.content].map(parts => objects(parts).flatMap(part => text(part.text) ?? []).join('\n\n')).find(Boolean)
      const encrypted = text(item.encrypted_content)
      if (!thought && !encrypted && !this.blocks.has(`reasoning ${key}`)) return
      const block = this.open(key, 'reasoning', out)
      this.complete(block, thought, out)
      if (encrypted) this.kept[block.index] = { reasoning: { summary: objects(item.summary), encrypted_content: encrypted } }
      this.close(block, out)
    } else if (item.type === 'function_call') {
      if (!text(item.call_id) || !text(item.name)) this.fail(`${this.options.name} called a tool without saying which.`, 'MALFORMED_RESPONSE')
      const block = this.open(key, 'tool-call', out, item)
      this.complete(block, text(item.arguments), out)
      this.close(block, out)
    }
  }

  private count(value: unknown): void {
    const usage = fields(value)
    if (!usage) return
    const input = fields(usage.input_tokens_details)
    const inputTokens = count(usage.input_tokens)
    const outputTokens = count(usage.output_tokens)
    const cachedTokens = Math.min(count(input?.cached_tokens), inputTokens)
    this.tokens = {
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens: Math.min(count(input?.cache_write_tokens), inputTokens - cachedTokens),
      totalTokens: count(usage.total_tokens) || inputTokens + outputTokens,
    }
  }

  private end(event: Fields, out: StreamChunk[]): void {
    const { name, owner } = this.options
    const response = fields(event.response) ?? {}
    this.count(response.usage)
    const has = (type: Block['type'], callId?: unknown) => [...this.blocks.values()].some(block => block.type === type && (callId === undefined || block.callId === callId))
    // Items the stream did not deliver one by one.
    objects(response.output).forEach((item, index) => {
      if (item.type === 'function_call' ? !has('tool-call', item.call_id) : item.type === 'message' && !has('text')) this.finishItem(`end ${index}`, item, out)
    })

    const cut = event.type === 'response.incomplete' || response.status === 'incomplete'
    const why = text(fields(response.incomplete_details)?.reason)
    if (cut && why === 'content_filter') this.fail(`${name} stopped the answer because of its content rules.`, 'CONTENT_REFUSED')
    if (cut && why !== 'max_output_tokens') this.fail(`${name} stopped before the answer was complete${why ? ` (${why})` : ''}.`, 'MALFORMED_RESPONSE')
    for (const block of this.blocks.values()) {
      if (block.type !== 'tool-call' || block.whole) this.close(block, out)
      // DSH drops the calls of an answer that was cut off.
      if (cut || block.type !== 'tool-call') continue
      if (!block.closed) this.fail(`${name} did not finish a tool call.`, 'MALFORMED_RESPONSE')
      try {
        JSON.parse(block.text.trim() || '{}')
      } catch {
        this.fail(`${name} called the tool ${block.name} with arguments that are not JSON.`, 'INVALID_TOOL_ARGUMENTS')
      }
    }
    if (!cut && this.unknown.size > 0) this.fail(`${name} did not finish a tool call.`, 'MALFORMED_RESPONSE')
    if (!cut && !has('text') && !has('tool-call')) this.fail(`${name} sent an empty answer.`, 'EMPTY_RESPONSE')

    if (this.tokens) {
      const { inputTokens, outputTokens, cachedTokens, cacheWriteTokens, totalTokens } = this.tokens
      out.push({
        type: 'usage',
        usage: {
          // DSH counts cached input apart.
          inputTokens: inputTokens - cachedTokens - cacheWriteTokens,
          outputTokens,
          totalTokens,
          ...cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {},
          ...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
        },
      })
    }
    const reason: FinishReason = cut ? { kind: 'max-tokens' } : { kind: has('tool-call') ? 'tool-calls' : 'stop' }
    out.push({
      type: 'finish',
      reason,
      ...this.kept.some(Boolean) ? { replayState: { response: owner, blocks: this.kept } } : {},
    })
    this.ended = true
  }
}
