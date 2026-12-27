// @ts-check
/**
 * What DSH reaches through opencodex today and can reach by itself: API keys
 * and servers that need none. Subscriptions are not here. Reads one file of
 * opencodex and never writes.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** @type {Record<string, import('../client/types.ts').ApiKind>} */
const KINDS = { 'openai-chat': 'openai-completions', 'openai-responses': 'openai-responses', anthropic: 'anthropic-messages', google: 'google-generative-ai' }
/** Not one that names a key kept elsewhere or stands in for one, nor what DSH would refuse as a key. */
const KEY = /^(?!\$|keychain:|gcp-sa:|<|N\/A$)(?![A-Z][A-Z0-9_]*=[^=])(?!(["'`]).*\1$)[\x21-\x7E]+$/
/** @type {Record<string, string>} */
const NAMES = {
  'api.openai.com': 'OpenAI', 'api.anthropic.com': 'Claude', 'openrouter.ai': 'OpenRouter', 'generativelanguage.googleapis.com': 'Gemini',
}

/**
 * @typedef {object} Found
 * @property {string} id
 * @property {string} name
 * @property {import('../client/types.ts').ApiKind} kind
 * @property {string} baseUrl
 * @property {string | null} key - secret; null for a server that needs none.
 * @property {string[]} headers - the names of the custom headers opencodex sends.
 * @property {any[]} models - as DSH's settings describe them.
 */

/**
 * @param {any[]} inDsh - the models of the row opencodex has in DSH's settings, named `<provider>/<model>`.
 * @returns {Promise<Found[]>}
 */
export async function findInOpencodex(inDsh) {
  /** @type {Record<string, any>} */
  let providers
  try {
    const folder = process.env.OPENCODEX_HOME?.trim().replace(/^~(?=\/|$)/, homedir()) || join(homedir(), '.opencodex')
    providers = JSON.parse(await readFile(join(folder, 'config.json'), 'utf8')).providers ?? {}
  } catch {
    // Not there, or not readable. The reason is not passed on: it can quote the file.
    return []
  }
  return Object.entries(providers).flatMap(([provider, config]) => {
    const kind = KINDS[config?.adapter]
    const url = typeof config?.baseUrl === 'string' ? URL.parse(config.baseUrl) : null
    if (kind === undefined || config.disabled === true || ['oauth', 'forward'].includes(config.authMode)) return []
    // DSH keeps addresses readable, so one with a password in it stays out.
    if (url === null || !['http:', 'https:'].includes(url.protocol) || url.username + url.password + url.search !== '') return []
    const models = modelsOf(provider, config, inDsh)
    if (models.length === 0) return []
    // opencodex and DSH disagree on whether the version belongs to the address.
    const address = config.baseUrl.replace(/\/+$/, '')
    const shared = {
      kind,
      baseUrl: kind === 'google-generative-ai' ? `${address}/v1beta` : kind === 'anthropic-messages' ? address.replace(/\/v1(\/messages)?$/, '') : address,
      headers: Object.keys(config.headers ?? {}),
      models,
    }
    const base = NAMES[url.hostname] ?? provider

    const pool = (config.apiKeyPool ?? []).filter((/** @type {any} */ entry) => typeof entry?.key === 'string')
    // The key in use is normally one of the pool.
    if (typeof config.apiKey === 'string' && !pool.some((/** @type {any} */ entry) => entry.key === config.apiKey)) pool.unshift({ id: 'active', key: config.apiKey })
    const keys = pool.filter((/** @type {any} */ entry) => KEY.test(entry.key.trim()))
    if (pool.length === 0 && (config.authMode === 'local' || config.keyOptional === true)) return [{ ...shared, id: provider, name: base, key: null }]
    return keys.map((/** @type {any} */ entry, /** @type {number} */ index) => ({
      ...shared,
      id: `${provider}/${entry.id}`,
      name: keys.length === 1 ? base : `${base} ${entry.label || index + 1}`,
      key: entry.key.trim(),
    }))
  })
}

/** @param {string} provider @param {any} config @param {any[]} inDsh */
function modelsOf(provider, config, inDsh) {
  const prefix = `${provider}/`
  const rows = inDsh.filter(model => model.id.startsWith(prefix)).map(model => ({ ...model, id: model.id.slice(prefix.length) }))
  const listed = rows.length > 0 ? rows : (config.selectedModels ?? config.models ?? [config.defaultModel])
    .filter((/** @type {unknown} */ id) => typeof id === 'string').map((/** @type {string} */ id) => ({ id }))
  return listed.map((/** @type {any} */ row) => {
    const { id } = row
    const wire = { ...config.reasoningEffortMap, ...config.modelReasoningEffortMap?.[id] }
    const levels = row.reasoningEfforts ?? Object.fromEntries((config.modelReasoningEfforts?.[id] ?? []).map((/** @type {string} */ level) => [level, level]))
    const efforts = Object.entries(levels).flatMap(([level, value]) => {
      const sent = wire[/** @type {string} */ (value)] ?? value
      // `ultra` is a word between Codex and opencodex; __omit__ means that the level sends nothing.
      return !['low', 'medium', 'high', 'xhigh', 'max'].includes(level) || sent === '__omit__' ? [] : [[level, sent === 'ultra' ? 'max' : sent]]
    })
    const input = (row.input ?? config.modelInputModalities?.[id] ?? []).filter((/** @type {string} */ kind) => kind === 'text' || kind === 'image')
    return defined({
      id,
      name: row.name?.replace(` (${provider})`, ''),
      contextWindow: row.contextWindow ?? config.modelContextWindows?.[id] ?? config.contextWindow,
      maxTokens: row.maxTokens ?? config.modelMaxOutputTokens?.[id] ?? config.defaultMaxOutputTokens,
      input: input.length > 0 ? input : undefined,
      reasoningEfforts: efforts.length > 0 ? Object.fromEntries(efforts) : undefined,
    })
  })
}

/** Without the fields that are undefined: DSH's settings do not take them. @param {Record<string, any>} fields @returns {any} */
export const defined = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
