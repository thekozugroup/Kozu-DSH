// The two services: where their models are, how a request is dressed, and what their catalogues say.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/providers/codex.ts, src/providers/grok.ts, src/providers/common.ts;
// and from opencodex (c) 2026 opencodex contributors, MIT: src/providers/xai-transport.ts (headers of the Grok proxy).
import { createHash, randomUUID } from 'node:crypto'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SubscriptionProvider } from '../../client/types'
import type { Lease } from '../contract'
import { fields, objects, text } from './json'
import type { Fields } from './json'
import { hash, wireTools } from './tools'

export interface Model {
  id: string
  name: string
  description?: string
  contextWindow?: number
  images: boolean
  efforts: { id: string; name: string; description?: string }[]
  defaultEffort?: string
}

export interface Service {
  provider: SubscriptionProvider
  /** The provider's id in DSH. */
  id: string
  name: string
  /** DSH's own provider with the same models, whose list prices are used. */
  pricedAs: string
  responsesUrl: string
  modelsUrl: string
  /** What the API calls a system message inside the conversation. */
  systemRole: 'developer' | 'system'
  repeats: boolean
  headers(lease: Lease, session: string | undefined): Record<string, string>
  body(options: GenerateOptions, system: string, input: Fields[]): Fields
  models(payload: unknown): Model[]
}

/** The id a conversation has upstream. It is the same every time, and not DSH's own unless that is a UUID anyway. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export function sessionOf(id: string | undefined): string | undefined {
  if (id === undefined || UUID.test(id)) return id
  const bytes = createHash('sha256').update(id).digest().subarray(0, 16)
  bytes[6] = bytes[6]! & 0x0f | 0x80
  bytes[8] = bytes[8]! & 0x3f | 0x80
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

const common = ({ model, tools = [], sessionId }: GenerateOptions, input: Fields[]): Fields => ({
  model,
  input,
  ...tools.length > 0 ? { tools: wireTools(tools), tool_choice: 'auto', parallel_tool_calls: true } : {},
  include: ['reasoning.encrypted_content'],
  ...sessionId === undefined ? {} : { prompt_cache_key: sessionOf(sessionId) },
  store: false,
  stream: true,
})

const size = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 ? { contextWindow: value as number } : {}
const said = (value: unknown) => text(value) ? { description: value as string } : {}
const once = <T extends { id: string }>(list: T[]) => list.filter((entry, index) => list.findIndex(({ id }) => id === entry.id) === index)
const titled = (effort: string) => effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1)

function efforts(list: Model['efforts'], preferred: unknown): Pick<Model, 'efforts' | 'defaultEffort'> {
  const found = list.find(({ id }) => id === preferred)
  return { efforts: once(list), ...found ? { defaultEffort: found.id } : {} }
}

export const codex: Service = {
  provider: 'codex',
  id: 'quota-codex',
  name: 'Codex',
  pricedAs: 'openai-codex',
  responsesUrl: 'https://chatgpt.com/backend-api/codex/responses',
  // shortcut: OpenAI leaves out models that are newer than this version of its own client; raise it when one is missing.
  modelsUrl: 'https://chatgpt.com/backend-api/codex/models?client_version=0.153.4',
  systemRole: 'developer',
  repeats: false,
  headers: ({ upstreamAccountId }, session) => ({
    ...upstreamAccountId === null ? {} : { 'chatgpt-account-id': upstreamAccountId },
    originator: 'codex_cli_rs',
    'session-id': session ?? randomUUID(),
  }),
  // It has no way to limit the output or set the temperature.
  body: (options, system, input) => ({
    // In front of the conversation and not in `instructions`: newer models put those behind it, and the prompt cache is lost every turn.
    ...common(options, system === '' ? input : [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: system }] }, ...input]),
    reasoning: { ...options.reasoningEffort === undefined ? {} : { effort: options.reasoningEffort }, summary: 'auto' },
  }),
  models: payload => once(objects(fields(payload)?.models)
    .filter(entry => text(entry.slug) && entry.visibility !== 'hide' && entry.visibility !== 'none')
    .sort((a, b) => Number(a.priority ?? Infinity) - Number(b.priority ?? Infinity) || 0)
    .map(entry => ({
      id: entry.slug as string,
      name: text(entry.display_name) ?? entry.slug as string,
      ...said(entry.description),
      ...size(entry.context_window ?? entry.max_context_window),
      images: Array.isArray(entry.input_modalities) ? entry.input_modalities.includes('image') : true,
      // "ultra" is a mode of the Codex app, and the API refuses it.
      ...efforts(objects(entry.supported_reasoning_levels)
        .filter(({ effort }) => text(effort) && effort !== 'ultra')
        .map(({ effort, description }) => ({ id: effort as string, name: titled(effort as string), ...said(description) })), entry.default_reasoning_level),
    }))),
}

const WEAKEST_FIRST = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// The proxy of the Grok CLI and not api.x.ai: it is what a subscription pays for.
const GROK = 'https://cli-chat-proxy.grok.com/v1'

export const grok: Service = {
  provider: 'grok',
  id: 'quota-grok',
  name: 'Grok',
  pricedAs: 'xai',
  responsesUrl: `${GROK}/responses`,
  modelsUrl: `${GROK}/models`,
  systemRole: 'system',
  repeats: true,
  headers: (_lease, session) => {
    const conversation = session === undefined ? undefined : hash(session).slice(0, 32)
    return {
      'x-grok-client-identifier': 'dsh-quota',
      'x-grok-client-version': '1.0.46',
      'x-xai-token-auth': 'xai-grok-cli',
      'x-authenticateresponse': 'authenticate-response',
      'x-grok-req-id': randomUUID(),
      ...conversation ? { 'x-grok-conv-id': conversation, 'x-grok-session-id': conversation } : {},
    }
  },
  body: (options, system, input) => ({
    ...common(options, input),
    ...system === '' ? {} : { instructions: system },
    ...options.reasoningEffort === undefined ? {} : { reasoning: { effort: options.reasoningEffort } },
    ...options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
  }),
  models: payload => once(objects(fields(payload)?.data)
    .filter(({ id }) => text(id) && !/imagine|image-|video|embed/i.test(id as string))
    .map(entry => ({
      id: entry.id as string,
      name: text(entry.name) ?? entry.id as string,
      ...said(entry.description),
      ...size(entry.context_window),
      images: !/code/i.test(entry.id as string),
      ...efforts(entry.supports_reasoning_effort === true
        ? objects(entry.reasoning_efforts)
          .filter(({ value }) => text(value))
          .map(({ value, label, description }) => ({ id: value as string, name: text(label) ?? titled(value as string), ...said(description) }))
          .sort((a, b) => WEAKEST_FIRST.indexOf(a.id) - WEAKEST_FIRST.indexOf(b.id))
        : [], entry.reasoning_effort),
    }))),
}
