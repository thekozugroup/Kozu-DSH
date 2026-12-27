// DSH's tools in the shape the Responses APIs of OpenAI and xAI accept.
// Adapted from opencodex (c) 2026 opencodex contributors, MIT: src/adapters/responses-tool-schema.ts, src/adapters/xai-tool-schema.ts.
import { createHash } from 'node:crypto'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { fields } from './json'
import type { Fields as Schema } from './json'

export const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** Names and call ids both APIs take: letters, digits, _ and -, at most 64. */
export const PLAIN = /^[\w-]{1,64}$/

/** The same name always maps to the same one, so a conversation keeps its cache. */
export const wireName = (name: string) => PLAIN.test(name) ? name : `${name.replace(/[^\w-]/g, '_').slice(0, 51)}_${hash(name).slice(0, 12)}`

/** Keywords whose value maps names to schemas, and keywords whose value is plain data. */
const NAMED = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'])
const DATA = new Set(['const', 'default', 'enum', 'examples', 'required'])

/** OpenAI refuses a whole request over a pattern with \p{…} or \0, even in a tool that is not strict. */
function clean(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(clean)
  if (!fields(schema)) return schema
  return Object.fromEntries(Object.entries(schema as Schema).flatMap(([key, value]) => {
    if (key === 'pattern' && typeof value === 'string') return UNICODE.test(value) ? [] : [[key, value.replace(NUL, '$1\\x00')]]
    if (DATA.has(key)) return [[key, value]]
    const named = NAMED.has(key) ? fields(value) : undefined
    if (!named) return [[key, clean(value)]]
    const kept = Object.entries(named).filter(([name]) => key !== 'patternProperties' || !UNICODE.test(name))
    return [[key, Object.fromEntries(kept.map(([name, inner]) => [name, clean(inner)]))]]
  }))
}
const UNICODE = /(?<!\\)(?:\\\\)*\\[pP]\{/
const NUL = /(?<!\\)((?:\\\\)*)\\0(?!\d)/g

/** Both APIs want one plain object at the top. Alternatives become one looser object, so no tool is lost. */
function parameters(schema: unknown): Schema {
  const { oneOf, anyOf, allOf, $ref, not: _not, enum: _enum, ...root } = (fields(clean(schema)) ?? {}) as Schema
  const resolve = (part: unknown): Schema[] => {
    const branch = fields(part)
    const name = typeof branch?.$ref === 'string' ? /^#\/(\$defs|definitions)\/([^/]+)$/.exec(branch.$ref) : null
    const target = name ? fields(fields(root[name[1]!])?.[name[2]!]) ?? branch : branch
    return target ? [target] : []
  }
  const list = (value: unknown) => Array.isArray(value) ? value.flatMap(resolve) : []
  const either = [list(oneOf), list(anyOf)]
  const all = [...list(allOf), ...$ref === undefined ? [] : resolve({ $ref })]

  const properties: Schema = { ...fields(root.properties) }
  for (const branch of [...either.flat(), ...all]) {
    for (const [name, value] of Object.entries(fields(branch.properties) ?? {})) {
      if (!Object.hasOwn(properties, name)) properties[name] = value
      else if (JSON.stringify(properties[name]) !== JSON.stringify(value)) properties[name] = { anyOf: [properties[name], value] }
    }
  }
  const required = (branch: Schema) => Array.isArray(branch.required) ? branch.required as unknown[] : []
  const needed = new Set([...required(root), ...all.flatMap(required)])
  for (const branches of either) {
    for (const name of branches[0] ? required(branches[0]) : []) {
      if (branches.every(branch => required(branch).includes(name))) needed.add(name)
    }
  }
  const { required: _required, additionalProperties, ...rest } = root
  return {
    ...rest,
    type: 'object',
    properties,
    ...needed.size > 0 ? { required: [...needed] } : {},
    // Said about the properties at the top alone, it would forbid those of the alternatives.
    ...additionalProperties !== undefined && either.flat().length + all.length === 0 ? { additionalProperties } : {},
  }
}

/** `strict: false` is said out loud: without it OpenAI holds every schema to its strict subset and refuses the request. */
export const wireTools = (tools: readonly ToolSchema[]) => tools.map(tool => ({
  type: 'function',
  name: wireName(tool.name),
  description: tool.description,
  parameters: parameters(tool.parameters),
  strict: false,
}))
