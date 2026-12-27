// Server-sent events. Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT: src/translate/sse.ts.
import { cutOff, UpstreamError } from './failure'
import { fields } from './json'
import type { Fields } from './json'

/**
 * The JSON events of a response. An event that was cut off is dropped.
 * @param wait - sees every wait for more bytes, and may end it.
 */
export async function* events(
  name: string,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  wait: <T>(promise: Promise<T>) => Promise<T>,
): AsyncGenerator<Fields> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const cancel = () => { reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  let pending = ''
  let data: string[] = []
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await wait(reader.read()).catch(() => {
        signal.throwIfAborted()
        throw cutOff(name)
      })
      signal.throwIfAborted()
      if (done) return
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n')
      pending = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        if (line !== '' || data.length === 0) continue
        const event = data.join('\n')
        data = []
        if (event === '[DONE]') continue
        let parsed
        try {
          parsed = fields(JSON.parse(event))
        } catch {
          throw new UpstreamError(`${name} sent an answer that could not be read.`, 'MALFORMED_RESPONSE')
        }
        if (parsed) yield parsed
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    // The last event can come before the end of the connection.
    cancel()
  }
}
