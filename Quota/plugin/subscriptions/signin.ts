// Signing in through Quota: OAuth with PKCE and state, answered on this Mac only.
// Adapted from dsh-plugin-subscriptions (c) 2026 V1ki, MIT.
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { LoginFlow, SubscriptionProvider } from '../client/types'
import { quotaError } from '../lib/failure.js'
import type { Io } from './io'
import { authorizeUrl, CALLBACKS, exchange, NAMES } from './providers'

const LASTS = 5 * 60_000
const random = () => randomBytes(32).toString('base64url')

interface Flow extends LoginFlow { provider: SubscriptionProvider; end(state: LoginFlow['state'], message: string | null): void }
type Tokens = Awaited<ReturnType<typeof exchange>>

export class SignIn {
  private readonly flows = new Map<string, Flow>()
  private last: Promise<unknown> = Promise.resolve()

  /** `save` stores the login, unless `cancelled` by then; the browser and the page only hear "done" after it. */
  constructor(private readonly io: Io, private readonly save: (provider: SubscriptionProvider, tokens: Tokens, cancelled: AbortSignal) => Promise<void>) {}

  /** One after the other: two at once would want the same port. */
  start(provider: SubscriptionProvider): Promise<LoginFlow> {
    const started = this.last.then(() => this.begin(provider))
    this.last = started.catch(() => {})
    return started
  }

  private async begin(provider: SubscriptionProvider): Promise<LoginFlow> {
    for (const flow of this.flows.values()) if (flow.provider === provider) flow.end('failed', 'A newer sign-in replaced this one.')
    const [state, verifier] = [random(), random()]
    const { host, path } = CALLBACKS[provider]
    const ports = this.io.ports[provider]
    const server = createServer()
    const stop = new AbortController()
    const flow: Flow = {
      flowId: random(), provider, url: '', state: 'waiting', message: null,
      end: (state, message) => {
        if (flow.state !== 'waiting') return
        Object.assign(flow, { state, message })
        clearTimeout(timer)
        stop.abort()
        server.close()
        // Lets the answer to the browser out first.
        setTimeout(() => server.closeAllConnections(), 1_000).unref()
      },
    }
    const timer = setTimeout(() => flow.end('expired', 'The sign-in took too long.'), LASTS)
    timer.unref()
    // A finished flow is kept until the next one, so the page can ask how it went.
    for (const [id, old] of this.flows) if (old.provider === provider) this.flows.delete(id)
    this.flows.set(flow.flowId, flow)

    let port: number | null = null
    for (const candidate of ports) {
      port ??= await listen(server, candidate)
    }
    if (port === null) {
      flow.end('failed', `Another app is using port ${ports.join(' and ')}, which signing in to ${NAMES[provider]} needs. Finish or close other sign-ins, then try again.`)
      return view(flow)
    }
    const redirectUri = `http://${host}:${port}${path}`
    let used = false
    server.on('request', async (request, response) => {
      const answer = (status: number, words: string) => {
        response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        response.end(`<!doctype html><meta name="color-scheme" content="light dark"><title>Quota</title><body style="font:15px system-ui;margin:20vh auto;max-width:28em;text-align:center">${words}`)
      }
      const url = URL.parse(request.url ?? '/', redirectUri)
      if (request.method !== 'GET' || url?.pathname !== path) return answer(404, 'Not found.')
      // Any page can send the browser here, so a wrong state must not end the real sign-in.
      if (url.searchParams.get('state') !== state || used) return answer(400, 'This is not the sign-in Quota is waiting for.')
      used = true
      const code = url.searchParams.get('code')
      if (code === null) {
        answer(200, 'You are not signed in. You can close this window.')
        return flow.end('failed', `${NAMES[provider]} did not allow the sign-in.`)
      }
      try {
        const tokens = await exchange(this.io, provider, code, verifier, redirectUri, stop.signal)
        await this.save(provider, tokens, stop.signal)
        answer(200, 'You are signed in. You can close this window and go back to DeepSeek Harness.')
        flow.end('done', null)
      } catch (error: any) {
        answer(200, 'Signing in did not work. Go back to DeepSeek Harness to see why.')
        flow.end('failed', error?.isQuotaError === true ? error.message : 'The login could not be saved.')
      }
    })
    try {
      const url = await authorizeUrl(this.io, provider, { redirectUri, state, challenge: createHash('sha256').update(verifier).digest('base64url'), nonce: random() })
      if (flow.state === 'waiting') flow.url = url
    } catch (error: any) {
      flow.end('failed', error.message)
    }
    return view(flow)
  }

  status(flowId: string): LoginFlow {
    const flow = this.flows.get(flowId)
    if (flow === undefined) throw quotaError('invalid', 'This sign-in is over. Start again.')
    return view(flow)
  }

  cancel(flowId: string) {
    this.flows.get(flowId)?.end('failed', 'The sign-in was cancelled.')
  }

  close() {
    for (const flow of this.flows.values()) flow.end('failed', 'Quota was closed.')
  }
}

const view = ({ flowId, url, state, message }: Flow): LoginFlow => ({ flowId, url, state, message })

/** The port, or null when another program has it. */
const listen = (server: Server, port: number) => new Promise<number | null>((resolve) => {
  const failed = () => resolve(null)
  server.once('error', failed)
  server.listen(port, '127.0.0.1', () => {
    server.off('error', failed)
    resolve((server.address() as AddressInfo).port)
  })
})
