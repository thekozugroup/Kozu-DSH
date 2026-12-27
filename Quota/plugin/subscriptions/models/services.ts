// The two services: where their models are, how a request is dressed, and what their catalogues say.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/providers/codex.ts, src/providers/grok.ts, src/providers/common.ts;
// the headers of the Grok proxy from another project named in THIRD_PARTY_NOTICES.md.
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
  /** Its higher speed, and what the service says about it. To Codex the id is a service tier, to Grok a model of its own. */
  fast?: { id: string; description?: string }
  /** What OpenAI tells a model in its persistent mode. */
  persistent?: { instructions: string; budget: string; deadline: string; seconds: number; refresh: number }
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
  body(options: GenerateOptions, system: string, input: Fields[], model: Model | undefined, fast: boolean): Fields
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

const API_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Persistent mode is an effort in the Codex app. To the API it is another word for the effort, and these texts. */
function persistentMode(messages: Fields | undefined): Model['persistent'] {
  const budget = fields(messages?.persistent_turn_budget)
  const instructions = text(messages?.persistent_instructions)
  const [told, deadline] = [text(budget?.instructions), text(budget?.deadline_template)]
  const seconds = Number(budget?.budget_seconds)
  if (!instructions || !told || !deadline || !(seconds > 0)) return undefined
  return { instructions, budget: told, deadline, seconds, refresh: Number(budget?.refresh_interval_seconds) || seconds }
}

function persistentTexts({ instructions, budget, deadline, seconds, refresh }: NonNullable<Model['persistent']>): string[] {
  // The same for hours, so that the prompt cache is not lost every turn.
  const start = Math.floor(Date.now() / 1000 / refresh) * refresh
  const until = new Date((start + seconds) * 1000).toISOString()
  return [`<persistent_mode>\n${instructions.trim()}\n</persistent_mode>`, `${budget}\n\n${deadline.replace('{{ deadline }}', until)}`]
}

export const codex: Service = {
  provider: 'codex',
  id: 'quota-codex',
  name: 'Codex',
  pricedAs: 'openai-codex',
  responsesUrl: 'https://chatgpt.com/backend-api/codex/responses',
  // OpenAI leaves out models that are newer than this version of its own client, so this is one no release will reach.
  modelsUrl: 'https://chatgpt.com/backend-api/codex/models?client_version=99.0.0',
  systemRole: 'developer',
  repeats: false,
  headers: ({ upstreamAccountId }, session) => ({
    ...upstreamAccountId === null ? {} : { 'chatgpt-account-id': upstreamAccountId },
    originator: 'codex_cli_rs',
    'session-id': session ?? randomUUID(),
  }),
  // It has no way to limit the output or set the temperature.
  body: (options, system, input, model, fast) => {
    const persistent = options.reasoningEffort === 'persistent' ? model?.persistent : undefined
    const effort = persistent ? 'disabled' : options.reasoningEffort
    // In front of the conversation and not in `instructions`: newer models put those behind it, and the prompt cache is lost every turn.
    const told = [...system === '' ? [] : [system], ...persistent ? persistentTexts(persistent) : []]
    return {
      ...common(options, [...told.map(text => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })), ...input]),
      ...fast && model?.fast ? { service_tier: model.fast.id } : {},
      reasoning: { ...effort === undefined ? {} : { effort }, summary: 'auto' },
    }
  },
  models: payload => once(objects(fields(payload)?.models)
    .filter(entry => text(entry.slug) && entry.visibility !== 'hide' && entry.visibility !== 'none')
    .sort((a, b) => Number(a.priority ?? Infinity) - Number(b.priority ?? Infinity) || 0)
    .map((entry): Model => {
      const persistent = persistentMode(fields(entry.model_messages))
      // shortcut: one switch, so a second speed such as "ultrafast" is not offered; make it a menu when more models have one.
      const faster = objects(entry.service_tiers).find(({ id }) => text(id))
      return {
        id: entry.slug as string,
        name: text(entry.display_name) ?? entry.slug as string,
        ...said(entry.description),
        ...size(entry.context_window ?? entry.max_context_window),
        images: Array.isArray(entry.input_modalities) ? entry.input_modalities.includes('image') : true,
        // The Codex app has modes among the efforts that the API refuses. "ultra" is "max" and more use of other agents.
        ...efforts(objects(entry.supported_reasoning_levels)
          .filter(({ effort }) => API_EFFORTS.includes(effort as string) || (effort === 'persistent' && persistent))
          .map(({ effort, description }) => ({ id: effort as string, name: titled(effort as string), ...said(description) })), entry.default_reasoning_level),
        ...persistent ? { persistent } : {},
        ...faster ? { fast: { id: faster.id as string, ...said(faster.description) } } : {},
      }
    })),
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
  body: (options, system, input, model, fast) => ({
    ...common(options, input),
    ...fast && model?.fast ? { model: model.fast.id } : {},
    ...system === '' ? {} : { instructions: system },
    ...options.reasoningEffort === undefined ? {} : { reasoning: { effort: options.reasoningEffort } },
    ...options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
  }),
  models: payload => foldFast(once(objects(fields(payload)?.data)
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
    })))),
}

/** "Grok 4.7 Fast" is listed beside "Grok 4.7". Here it is that model's higher speed. */
function foldFast(models: Model[]): Model[] {
  const fastOf = ({ name }: Model) => models.find(other => other.name === `${name} Fast`)
  const folded = new Set(models.map(fastOf))
  return models.filter(model => !folded.has(model)).map((model) => {
    const faster = fastOf(model)
    return faster === undefined ? model : { ...model, fast: { id: faster.id, ...said(faster.description) } }
  })
}
