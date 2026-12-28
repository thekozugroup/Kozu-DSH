// @ts-check
/**
 * Google's Decisions API, in the terms of `classify` in pi-ai:
 * https://ai.google.dev/gemini-api/docs/decisions
 *
 * shortcut: its two models by hand, until pi-ai's catalogue has them.
 */
const TIMEOUT_MS = 60_000

export const GOOGLE = [2, 1].map(version => ({
  id: `gemini-decision-${version}`,
  name: `Gemini Decision ${version}`,
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  input: ['text', 'image'],
  cost: { input: 0.1, output: 0, cacheRead: 0.1, cacheWrite: 0 },
  classify,
}))

/** @param {any} model @param {any} context @param {{ apiKey: string, signal?: AbortSignal }} options */
async function classify(model, { state, images = [], questions }, { apiKey, signal }) {
  let usage
  try {
    const response = await fetch(`${model.baseUrl}/decisions`, {
      method: 'POST',
      // Another address must not get the key.
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...signal ? [signal] : []]),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        model: model.id,
        input: [
          { type: 'text', text: JSON.stringify(state) },
          ...images.map((/** @type {any} */ { data, mimeType }) => ({ type: 'image', data, mime_type: mimeType })),
        ],
        questions: each(questions, asked),
      }),
    })
    const body = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(`Google answered ${response.status}: ${body?.error?.message ?? 'no reason given'}`)
    const input = body?.usage?.total_input_tokens
    // Before the answers: a request with broken ones was still billed.
    if (Number.isFinite(input)) usage = { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input }
    return { answers: each(questions, (question, id) => answered(question, body?.answers?.[id], id)), usage, stopReason: 'stop' }
  } catch (error) {
    return { answers: {}, usage, stopReason: signal?.aborted ? 'aborted' : 'error', errorMessage: error instanceof Error ? error.message : String(error) }
  }
}

/** @param {Record<string, any>} questions @param {(question: any, id: string) => unknown} turn */
const each = (questions, turn) => Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, turn(question, id)]))

/** Google calls yes/no questions `noul`. @param {any} question */
const asked = ({ type, instructions, criteria }) => type === 'bool'
  ? { type: 'noul', instructions, ...criteria && { criteria: { true_description: criteria.true, false_description: criteria.false } } }
  : { type, instructions, criteria }

/** @param {any} question @param {any} answer @param {string} id */
function answered({ type }, answer, id) {
  const number = (/** @type {string} */ field) => {
    if (!Number.isFinite(answer?.[field])) throw new Error(`Google did not answer ${id}`)
    return answer[field]
  }
  if (type === 'bool') return { type, probability: number('noul') }
  if (type === 'score') return { type, score: number('score'), confidence: number('confidence') }
  if (typeof answer?.choice !== 'string') throw new Error(`Google did not answer ${id}`)
  return { type, choice: answer.choice, probabilities: answer.probabilities, confidence: number('confidence') }
}
