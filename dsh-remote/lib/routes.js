// @ts-check
/**
 * Files of sessions on devices.
 *
 * The UI loads images, uploads and exports with plain HTTP requests that never
 * pass the API gateway. The ones about a device are answered from there.
 */
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { failed } from './failure.js'

const READ = ['GET', 'HEAD']
const FILE = '/api/file'
/** What a device answers, by method. */
const THERE = new Map([
  ['/api/session/uploadFileBinary', ['POST']],
  ['/api/session.export', READ],
  ['/api/session.markdown', READ],
  ['/api/changes.summary', READ],
  ['/api/changes.diff', READ],
  [FILE, READ],
])
/** What opens a file on the screen of the machine that answers. */
const ON_SCREEN = new Set(['/api/present.open', '/api/changes.open'])
/** Opens a folder in an app. Its path is in the body, which has the same limit here as in DSH. */
const OPEN_IN_APP = '/open-in-app/open'
const OPEN_IN_APP_LIMIT = 64 * 1024

const ASKED = new Set(['accept', 'content-type', 'if-modified-since', 'if-none-match', 'if-range', 'range'])
const ANSWERED = new Set([
  'accept-ranges', 'cache-control', 'content-disposition', 'content-range', 'content-type', 'etag', 'last-modified', 'location', 'vary',
])
/** A page of a device must never run here, whatever type the device claims. DSH sends the same with its own files. */
const HARMLESS = { 'content-security-policy': "sandbox; default-src 'none'", 'x-content-type-options': 'nosniff' }

/**
 * @typedef {import('node:http').IncomingMessage} IncomingMessage
 * @typedef {import('node:http').ServerResponse} ServerResponse
 * @typedef {import('./hub.js').RemoteDevice} RemoteDevice
 */

/**
 * @param {any} ctx
 * @param {import('./federation.js').Federation} federation
 * @param {(message: string) => void} log
 */
export function serveFiles(ctx, federation, log) {
  ctx.on('connection/request', async (
    /** @type {IncomingMessage} */ request, /** @type {ServerResponse} */ response, /** @type {() => Promise<void>} */ next,
  ) => {
    const url = new URL(request.url ?? '/', 'http://dsh.internal')
    const there = THERE.get(url.pathname)?.includes(request.method ?? 'GET') === true
    if (!there && !ON_SCREEN.has(url.pathname)) return next()
    // DSH itself refuses everyone but the owner.
    if (ctx.connection.admit(request).peer?.principal.kind !== 'owner') return next()
    const device = /** @type {RemoteDevice | undefined} */ (await federation.requested(url, url.pathname === FILE ? has : undefined))
    if (device === undefined) return next()
    if (!there) {
      // With any other method, DSH only looks for the apps that it can offer.
      refuse(response, 409, federation.elsewhere(device, request.method === 'POST').message)
      return
    }
    try {
      await forward(device, request, `${url.pathname}${url.search}`, response)
    } catch (error) {
      if (response.destroyed) return
      log(`${device.info.name}: ${url.pathname} failed: ${error instanceof Error ? error.stack : String(error)}`)
      if (response.headersSent) response.destroy()
      else if (request.method === 'POST') refuse(response, 200, JSON.stringify(failed(error)), 'application/json')
      else refuse(response, 503, failed(error).error.message)
    }
  })
  ctx.on('webserver/request', async (
    /** @type {IncomingMessage} */ request, /** @type {ServerResponse} */ response, /** @type {() => Promise<void>} */ next,
  ) => {
    if (request.url !== OPEN_IN_APP || request.method !== 'POST') return next()
    if (ctx.connection.admit(request).peer?.principal.kind !== 'owner') return next()
    const device = await federation.holder(pathIn(await peek(request, OPEN_IN_APP_LIMIT)))
    if (device === undefined) return next()
    refuse(response, 409, JSON.stringify({ code: 'elsewhere', message: federation.elsewhere(device).message }), 'application/json')
  })
}

/**
 * Read a request's body and put it back, for the route that comes next.
 * @param {IncomingMessage} request
 * @param {number} limit
 * @returns {Promise<Buffer | undefined>} nothing when the size is not known or over the limit.
 */
export async function peek(request, limit) {
  const size = Number(request.headers['content-length'] ?? 0)
  if (!(size > 0 && size <= limit)) return undefined
  const parts = []
  for (let read = 0; read < size;) {
    const part = request.read()
    if (part === null) {
      if (request.destroyed || request.readableEnded) return undefined
      const settled = new AbortController()
      try {
        await Promise.race([once(request, 'readable', { signal: settled.signal }), once(request, 'close', { signal: settled.signal })])
      } finally {
        settled.abort()
      }
      continue
    }
    parts.push(part)
    read += part.length
  }
  const body = Buffer.concat(parts)
  request.unshift(body)
  return body
}

/**
 * @param {Buffer | undefined} body
 * @returns {unknown}
 */
function pathIn(body) {
  try {
    return JSON.parse(body?.toString('utf8') ?? 'null')?.path
  } catch {
    // Not for us. The route itself refuses what it cannot read.
    return undefined
  }
}

/**
 * @param {RemoteDevice} device
 * @param {IncomingMessage} request
 * @param {string} target
 * @param {ServerResponse} response
 */
async function forward(device, request, target, response) {
  const gone = new AbortController()
  response.once('close', () => { gone.abort() })
  const answer = await device.fetch({
    method: request.method ?? 'GET', target, body: request, signal: gone.signal,
    headers: Object.entries(request.headers).flatMap(([name, value]) =>
      typeof value === 'string' && (ASKED.has(name) || name.startsWith('x-dsh-')) ? [[name, value]] : []),
  })
  const headers = answer.headers.filter(([name, value]) => ANSWERED.has(name) && (name !== 'location' || value.startsWith('?')))
  response.writeHead(answer.status, { ...Object.fromEntries(headers), ...HARMLESS })
  await pipeline(Readable.from(answer.body), response)
}

/**
 * Whether a device has a file at a path.
 * @param {any} device
 * @param {string} path
 * @param {AbortSignal} signal
 */
async function has(device, path, signal) {
  const answer = await device.fetch({ method: 'HEAD', target: `${FILE}?${new URLSearchParams({ path })}`, headers: [], signal })
  // The channel stays open until everything was read.
  for await (const _ of answer.body);
  // DSH sends whoever does not know the current version of a file there.
  return answer.status === 200 || answer.status === 302
}

/**
 * @param {ServerResponse} response
 * @param {number} status
 * @param {string} body
 * @param {string} [type]
 */
function refuse(response, status, body, type = 'text/plain') {
  response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', ...HARMLESS })
  response.end(body)
}
