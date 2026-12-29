// Lets DSH use the models of one subscription service, on whichever account of the pool can answer.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/providers/codex.ts, src/providers/grok.ts.
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { attributionHeaders, LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { priceOf } from '../../lib/prices.js'
import type { UsageRecord } from '../../client/types'
import { LeaseError } from '../contract'
import type { Engine, Lease, Outcome, Tokens } from '../contract'
import { Answer } from './answer'
import { Catalogue } from './catalogue'
import { cutOff, refused, unanswered, UpstreamError } from './failure'
import { imageTarget, readImages, systemPrompt, toInput } from './history'
import { sessionOf } from './services'
import type { Model, Service } from './services'
import { events } from './sse'
import { wireName } from './tools'

const MODELS_MS = 20_000

/** What DSH may send again by itself: only what was refused, failed for certain, or never left. */
const RETRY = resolveRetryPolicy({ mode: 'normal', retryableCodes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TRANSPORT'] }, 'dsh-quota')

/** One request upstream, on one account. */
interface Call {
  lease: Lease
  signal: AbortSignal
  /** Ends the request when a wait for the service takes too long. */
  wait: <T>(promise: Promise<T>) => Promise<T>
  /** Encrypted reasoning may go along. */
  withReasoning: boolean
  /** The model may have worked on it, so it counts as usage. */
  sent: boolean
  /** Reports how it went, the first time it is called. */
  settle: (outcome: Outcome, tokens?: Tokens | null) => void
}

export interface AdapterOptions {
  service: Service
  engine: Engine
  record?: (usage: UsageRecord) => unknown
  /** Keeps the list of models. */
  file: string
  fetch: typeof fetch
  /** The longest silence of a service. */
  idleMs: number
  attachments: () => AttachmentStore | undefined
  /** Where tools find a file of the host. */
  hostPath: (path: string) => string | undefined
  modelsChanged: () => void
  warn: (message: string) => void
}

export class SubscriptionAdapter extends LlmAdapter {
  private readonly catalogue: Catalogue

  constructor(private readonly options: AdapterOptions) {
    super()
    this.catalogue = new Catalogue(options.file, () => this.loadModels(), options.modelsChanged, options.warn)
  }

  override providerInfo(provider: string) { return { id: provider, name: this.options.service.name } }
  override providerRetryPolicy() { return RETRY }
  override imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) { return imageTarget(image) }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    return (await this.catalogue.list()).map(model => this.info(provider, model))
  }

  override async resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
    const model = await this.catalogue.find(id)
    if (!model) throw new LlmError(`${this.options.service.name} does not offer the model ${id}.`, 'UNKNOWN_MODEL')
    const { contextWindow, efforts, defaultEffort } = model
    return {
      ...this.info(provider, model),
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
      ...efforts.length === 0 ? {} : { reasoning: { efforts, ...defaultEffort === undefined ? {} : { defaultEffort } } },
    }
  }

  private info(provider: string, { id, name, description, images }: Model): LlmModelInfo {
    return { provider, id, name, ...description === undefined ? {} : { description }, inputModalities: images ? ['text', 'image'] : ['text'] }
  }

  /** The higher speed of a model, if it has one. */
  fast(id: string) { return this.catalogue.known(id)?.fast }

  private async loadModels(): Promise<Model[]> {
    const { name, modelsUrl, models } = this.options.service
    const load = this.onAnyAccount('', undefined, new AbortController().signal, MODELS_MS, async function* (this: SubscriptionAdapter, call: Call) {
      const response = await this.request(modelsUrl, call, undefined)
      const found = models(await call.wait(response.json()).catch(() => undefined))
      if (found.length === 0) throw new UpstreamError(`${name} sent no list of models.`, 'INVALID_RESPONSE')
      call.settle({ kind: 'ok' })
      yield found
    })
    try {
      for await (const found of load) return found
      throw cutOff(name)
    } catch (error) {
      this.options.warn(`the models of ${name} could not be read: ${(error as Error).message}`)
      throw error
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // A reader that leaves while it waits for a chunk must not leave the request running.
    const left = new AbortController()
    const chunks = this.chunks(options, options.signal ? AbortSignal.any([options.signal, left.signal]) : left.signal)
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => chunks.next(),
        return: () => {
          left.abort()
          return chunks.return(undefined)
        },
      }),
    }
  }

  private async* chunks(options: GenerateOptions, signal: AbortSignal): AsyncGenerator<StreamChunk, undefined> {
    const { service, attachments, hostPath } = this.options
    const { name, responsesUrl, repeats, systemRole } = service
    const { tools = [] } = options
    const offered = this.catalogue.known(options.model)
    const { model } = options
    if (options.stop?.length) throw new LlmError(`${name} cannot stop at given words.`, 'UNSUPPORTED_OPTION')
    const [system, conversation] = systemPrompt(options.system, options.messages)
    const { messages, images } = await readImages(conversation, attachments(), hostPath, signal).catch((error) => {
      if (signal.aborted) throw aborted(name)
      throw error
    })
    const toolNames = new Map(tools.map(tool => [wireName(tool.name), tool.name]))

    yield* this.onAnyAccount(model, options.sessionId, signal, this.options.idleMs, async function* (this: SubscriptionAdapter, call: Call) {
      const { lease, wait, withReasoning } = call
      const owner = { account: lease.accountId, model }
      const answer = new Answer({
        name, owner, toolNames, repeats,
        refused: event => refused({ name, secret: lease.accessToken, payload: event }),
      })
      const body = JSON.stringify(service.body(options, system, toInput(messages, images, owner, withReasoning, systemRole), offered, lease.fast))
      call.sent = true
      const response = await this.request(responsesUrl, call, options.sessionId, body)
      for await (const event of events(name, response.body!, call.signal, wait)) {
        const chunks = answer.push(event)
        // Before the last chunk: DSH may not come back after it.
        if (answer.ended) call.settle({ kind: 'ok' }, answer.tokens)
        yield* chunks
        if (answer.ended) return
      }
      throw cutOff(name)
    })
  }

  private async request(url: string, { lease, signal, wait }: Call, session: string | undefined, body?: string): Promise<Response> {
    const { service: { name, headers }, fetch } = this.options
    const response = await wait(fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...headers(lease, sessionOf(session)),
        authorization: `Bearer ${lease.accessToken}`,
        accept: body === undefined ? 'application/json' : 'text/event-stream',
        ...body === undefined ? {} : { 'content-type': 'application/json' },
        ...attributionHeaders(),
      },
      ...body === undefined ? {} : { body },
      // The token goes to this host and to no other.
      redirect: 'manual',
      signal,
    })).catch((error) => {
      signal.throwIfAborted()
      throw unanswered(name, error)
    })
    if (response.ok) return response
    const answer = await wait(response.text()).catch(() => '')
    let payload: unknown
    try {
      payload = JSON.parse(answer)
    } catch {
      // A page of some gateway: the status says enough.
    }
    throw refused({ name, secret: lease.accessToken, status: response.status, headers: response.headers, payload })
  }

  /**
   * Runs `send` on an account of the pool, and on another one when the service refuses the first.
   * Once something has been handed on, or when it is unclear what became of the request, there is no second try.
   */
  private async* onAnyAccount<T>(
    model: string,
    session: string | undefined,
    outer: AbortSignal,
    patienceMs: number,
    send: (this: SubscriptionAdapter, call: Call) => AsyncGenerator<T>,
  ): AsyncGenerator<T, undefined> {
    const { service: { provider, name }, engine } = this.options
    const exclude: string[] = []
    const refusedLogins = new Set<string>()
    let withReasoning = true
    let last: UpstreamError | undefined
    let soonest: number | null = null
    for (;;) {
      const lease = await engine.lease(provider, { model, ...session === undefined ? {} : { session }, exclude: [...exclude], signal: outer })
        .catch((error) => { throw outer.aborted ? aborted(name) : unavailable(name, error, last, soonest) })
      const { accountId } = lease
      const slow = new AbortController()
      let settled = false
      let started = false
      const call: Call = {
        lease,
        signal: AbortSignal.any([outer, slow.signal]),
        wait: async (promise) => {
          const timer = setTimeout(() => {
            slow.abort(new UpstreamError(`${name} has not answered for ${Math.round(patienceMs / 1000)} seconds.`, 'TIMEOUT'))
          }, patienceMs)
          try { return await promise } finally { clearTimeout(timer) }
        },
        withReasoning,
        sent: false,
        settle: (outcome, tokens = null) => {
          if (settled) return
          settled = true
          lease.done(outcome)
          if (call.sent) void this.count(accountId, model, tokens)
        },
      }
      try {
        outer.throwIfAborted()
        for await (const value of send.call(this, call)) {
          started = true
          yield value
        }
        return
      } catch (thrown) {
        if (outer.aborted) {
          call.settle({ kind: 'aborted' })
          throw aborted(name)
        }
        const error: unknown = slow.signal.aborted ? slow.signal.reason : thrown
        if (!(error instanceof UpstreamError)) {
          call.settle({ kind: 'failed' })
          throw error
        }
        const { refusal, retryAt, tokens, failure: { status = 500 } } = error
        if (error.code === 'TRANSPORT') call.sent = false
        call.settle(
          refusal === 'limited' ? { kind: 'rate_limited', model, retryAt } : refusal === 'unauthorized' ? { kind: refusal } : { kind: 'failed' },
          // Refused before it began, it cost nothing; otherwise nobody knows what it cost.
          tokens ?? (!started && (refusal !== undefined || status < 500) ? NOTHING : null),
        )
        if (started || refusal === undefined) throw error
        if (refusal === 'reasoning') {
          if (!withReasoning) throw error
          withReasoning = false
          continue
        }
        last = error
        if (retryAt !== null) soonest = Math.min(soonest ?? Infinity, retryAt)
        // A refused login gets one more try, because the pool may have renewed it.
        if (refusal !== 'unauthorized' || refusedLogins.has(accountId)) exclude.push(accountId)
        refusedLogins.add(accountId)
      } finally {
        // Every other end has been reported by now, so the reader has left.
        call.settle({ kind: 'aborted' })
      }
    }
  }

  private async count(account: string, model: string, tokens: Tokens & { cacheWriteTokens?: number } | null): Promise<void> {
    const { service: { provider, name, pricedAs }, record, warn } = this.options
    if (record === undefined) return
    try {
      const price = await priceOf({ provider: pricedAs, model, inputTokens: tokens?.inputTokens ?? 0 })
      await record({
        source: provider,
        name,
        kind: 'subscription',
        model,
        account,
        tokens: tokens && {
          input: tokens.inputTokens,
          output: tokens.outputTokens,
          cached: tokens.cachedTokens,
          cacheWrite: tokens.cacheWriteTokens ?? 0,
          total: tokens.totalTokens,
        },
        price,
      })
    } catch (error) {
      warn(`a request to ${name} is missing from the usage: ${(error as Error).message}`)
    }
  }
}

const NOTHING: Tokens = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 }

const aborted = (name: string) => new LlmError(`The request to ${name} was stopped.`, 'ABORTED')

const clock = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** Why no account can take the request. DSH has fixed texts for the codes AUTH and QUOTA, which would hide these words. */
function unavailable(name: string, error: unknown, last: UpstreamError | undefined, soonest: number | null): LlmError {
  if (!(error instanceof LeaseError)) return new UpstreamError(`Quota could not get a ${name} account ready for this request.`, 'TRANSPORT')
  if (error.code !== 'limited') return new LlmError(error.message, error.code === 'needs_login' ? 'INVALID_CREDENTIAL' : 'MISSING_CREDENTIAL')
  const at = error.resetsAt ?? soonest
  if (at === null && last?.refusal === 'forbidden') return last
  if (at === null && last?.refusal === 'unauthorized') return new LlmError(`${name} refused the login. Sign in again on the Quota page.`, 'INVALID_CREDENTIAL')
  return new UpstreamError(`${error.message}${at === null ? '' : ` The next reset is ${clock.format(at)}.`}`, 'RATE_LIMIT', { refusal: 'limited', retryAt: at })
}
