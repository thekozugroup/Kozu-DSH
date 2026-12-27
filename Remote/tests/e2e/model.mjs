/**
 * A model provider that costs nothing: OpenAI's Responses API over plain HTTP,
 * with replies decided by the last user message. Below /anthropic it speaks
 * DeepSeek's protocol, and only repeats the message.
 *
 *   "RUN <command>"  asks for the shell tool, then reports what it printed
 *   "ASK <command>"  the same, outside the sandbox, so the person has to approve it
 *   "CHOOSE <a> <b>" asks the person which of two they want, then reports the answer
 *   "SLOW <n>"       streams n words, a quarter second apart
 *   "KNOWS <word>"   says whether something else in the thread has the word
 *   anything else    repeats the message
 *
 * Usage: node model.mjs [port] [bearer token it requires]
 */
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

const port = Number(process.argv[2] ?? 0)
const token = process.argv[3]
/** What each request looked like, for assertions; credentials are only compared, never kept. */
const seen = []

const textOf = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/** What the person wrote last. The harness adds its own reminders and notes as user messages. */
const askedIn = messages => messages.filter(item => item.role === 'user')
  .map(item => textOf(item.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim())
  .filter(text => text !== '' && !text.startsWith('[model changed:')).at(-1) ?? ''

/** DeepSeek's protocol. */
function repeat(body, response) {
  const send = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  const usage = { input_tokens: 10, output_tokens: 5 }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  send('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `${body.model} heard: ${askedIn(body.messages).slice(-300)}` } })
  send('content_block_stop', { index: 0 })
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
  send('message_stop', {})
  response.end()
}

const server = createServer(async (request, response) => {
  if (request.url === '/seen') return response.setHeader('content-type', 'application/json').end(JSON.stringify(seen))
  const own = request.url.startsWith('/anthropic/')
  if (token !== undefined && (own ? request.headers['x-api-key'] !== token : request.headers.authorization !== `Bearer ${token}`)) {
    seen.push({ path: request.url, authorized: false })
    return response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"wrong key"}}')
  }
  if (request.method === 'GET' && request.url.endsWith('/models')) {
    return response.setHeader('content-type', 'application/json').end('{"object":"list","data":[{"id":"mock-large"},{"id":"mock-small"}]}')
  }
  let raw = ''
  for await (const chunk of request) raw += chunk
  const body = JSON.parse(raw)
  if (own) {
    seen.push({ path: request.url, authorized: true, model: body.model })
    return repeat(body, response)
  }
  const input = Array.isArray(body.input) ? body.input : [{ role: 'user', content: body.input }]
  const asked = askedIn(input)
  const last = input.at(-1)
  seen.push({ path: request.url, authorized: true, model: body.model, asked: asked.slice(-200), tools: (body.tools ?? []).map(tool => tool.name) })

  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  let sequence = 0
  const send = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`)
  const id = `resp_${randomUUID()}`
  const base = { id, object: 'response', created_at: 0, model: body.model, output: [], status: 'in_progress' }
  send('response.created', { response: base })

  const run = /(?:RUN|ASK) (.+)/.exec(asked)
  const shell = (body.tools ?? []).find(tool => /^(bash|shell|exec|terminal)/i.test(tool.name ?? ''))
  const choice = /CHOOSE (\w+) (\w+)/.exec(asked)
  const wanted = /KNOWS (\w+)/.exec(asked)?.[1]
  let item
  const call = (name, input) => {
    const args = JSON.stringify(input)
    item = { type: 'function_call', id: `fc_${randomUUID()}`, call_id: `call_${randomUUID()}`, name, arguments: args, status: 'completed' }
    send('response.output_item.added', { output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } })
    send('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: args })
    send('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: args })
  }
  if (run !== null && shell !== undefined && last?.type !== 'function_call_output') {
    const command = run[1].trim()
    const properties = shell.parameters?.properties ?? {}
    call(shell.name, {
      command,
      ...(properties.description === undefined ? {} : { description: 'Run a test command' }),
      ...(run[0].startsWith('ASK') ? { sandbox_permissions: properties.sandbox_permissions?.enum?.at(-1), justification: 'The test needs it' } : {}),
    })
  } else if (choice !== null && last?.type !== 'function_call_output') {
    call('ask_user_question', { questions: [{ id: 'which', question: 'Which one?', options: [{ label: choice[1] }, { label: choice[2] }] }] })
  } else {
    const slow = /SLOW (\d+)/.exec(asked)
    const words = last?.type === 'function_call_output' ? ['The command answered: ', textOf(last.output).slice(0, 400)]
      : slow !== null ? Array.from({ length: Number(slow[1]) }, (_, index) => `word${index + 1} `)
      : wanted !== undefined ? [raw.replaceAll(`KNOWS ${wanted}`, '').includes(wanted) ? 'known' : 'unknown']
      : [`${body.model} heard: `, asked.slice(-300)]
    item = { type: 'message', id: `msg_${randomUUID()}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: words.join(''), annotations: [] }] }
    send('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } })
    send('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    for (const word of words) {
      send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: word })
      if (slow !== null) await pause(250)
      if (response.destroyed) return
    }
    send('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: words.join('') })
    send('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] })
  }
  send('response.output_item.done', { output_index: 0, item })
  send('response.completed', { response: { ...base, status: 'completed', output: [item], usage: {
    input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
  } } })
  response.end()
})
server.listen(port, '127.0.0.1', () => { console.log(server.address().port) })
