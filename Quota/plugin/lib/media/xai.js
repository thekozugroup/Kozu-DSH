// @ts-check
/**
 * Asks xAI for images and videos on a Grok subscription.
 *
 * A generation is sent once. It moves to another account only after an answer
 * that says nothing was made; after anything else it stops, because the first
 * request may have used quota. Asking how a video is doing can be repeated.
 *
 * Endpoints, headers and bodies follow V1ki/dsh-plugin-subscriptions (MIT,
 * (c) 2026 V1ki) and opencodex's xAI clients (MIT).
 */
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * @typedef {import('../../subscriptions/contract.ts').Engine} Engine
 * @typedef {import('../../subscriptions/contract.ts').Lease} Lease
 * @typedef {import('../../subscriptions/contract.ts').Outcome} Outcome
 * @typedef {import('../../client/types.ts').UsageRecord} UsageRecord
 * @typedef {{ session?: string, signal: AbortSignal }} Call
 * @typedef {typeof globalThis.fetch} Fetch
 */

const API = 'https://api.x.ai/v1'
export const IMAGE_MODEL = 'grok-imagine-image-2.0'
export const VIDEO_MODEL = 'grok-imagine-video-1.5'

const MINUTE = 60_000
const MB = 1024 * 1024
const TIMES = { image: 4 * MINUTE, start: MINUTE, look: MINUTE / 2, download: 5 * MINUTE, poll: 3_000, wait: 10 * MINUTE }
const SIZES = { image: 70 * MB, words: MB, video: 200 * MB }
/** How often in a row xAI may fail to say how a video is doing, or to hand it over. */
const LOOKS = 10

/** `message` is written for the person and the model. */
export class MediaError extends Error {
  /**
   * @param {'offline' | 'unsure' | 'unauthorized' | 'limited' | 'refused' | 'unknown_job' | 'busy' | 'failed' | 'timeout' | 'account'} code
   * @param {string} message
   * @param {number | null} [retryAt] - epoch ms, when a limit ends.
   */
  constructor(code, message, retryAt = null) {
    super(message)
    this.name = 'MediaError'
    this.code = code
    this.retryAt = retryAt
  }
}

const UNSURE = 'It may have been made and counted all the same, so Quota did not send it again.'

/** @param {{ engine: Engine, record: (use: UsageRecord) => unknown, fetch?: Fetch, times?: Partial<typeof TIMES>, sizes?: Partial<typeof SIZES> }} options */
export function xai({ engine, record, fetch = globalThis.fetch, ...own }) {
  const times = { ...TIMES, ...own.times }
  const sizes = { ...SIZES, ...own.sizes }

  /** @param {string} model @param {Call} call @param {string[]} exclude */
  async function take(model, { session, signal }, exclude) {
    signal.throwIfAborted()
    try {
      return await engine.lease('grok', { model, signal, exclude, ...session === undefined ? {} : { session } })
    } catch (error) {
      signal.throwIfAborted()
      throw noAccount(error)
    }
  }

  /**
   * Sends one generation, and gives back xAI's answer with the lease still open.
   * @param {string} path @param {string} model @param {object} body @param {Call} call @param {number} ms @param {number} size
   * @returns {Promise<{ answer: any, lease: Lease }>}
   */
  async function submit(path, model, body, call, ms, size) {
    /** @type {string[]} */
    const exclude = []
    /** @type {MediaError | undefined} */
    let rejection
    for (;;) {
      /** @type {Lease} */
      let lease
      try {
        lease = await take(model, call, exclude)
      } catch (error) {
        call.signal.throwIfAborted()
        throw rejection ?? error
      }
      try {
        return { answer: await send(path, model, body, lease, call.signal, ms, size), lease }
      } catch (error) {
        lease.done(outcome(error, model, call.signal))
        if (!(error instanceof MediaError) || (error.code !== 'unauthorized' && error.code !== 'limited')) throw error
        rejection = error
        exclude.push(lease.accountId)
      }
    }
  }

  /** @param {string} path @param {string} model @param {object} body @param {Lease} lease @param {AbortSignal} signal @param {number} ms @param {number} size */
  async function send(path, model, body, { accountId, accessToken }, signal, ms, size) {
    signal.throwIfAborted()
    const count = () => {
      record({ source: 'grok', name: 'Grok', kind: 'subscription', model, account: accountId, tokens: null, price: null })
    }
    const limit = AbortSignal.any([signal, AbortSignal.timeout(ms)])
    /** @type {Response} */
    let response
    try {
      response = await fetch(API + path, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: limit,
      })
    } catch (error) {
      if (neverSent(error)) throw new MediaError('offline', 'xAI could not be reached. Check the internet connection, then try again.')
      count()
      if (signal.aborted) throw stopped(`Stopped. ${UNSURE}`)
      throw new MediaError('unsure', `xAI did not answer. ${UNSURE}`)
    }
    if (!response.ok) {
      const error = await rejection(response, accessToken, limit)
      if (error.code === 'unsure') count()
      throw error
    }
    count()
    try {
      return JSON.parse((await read(response, size)).toString())
    } catch {
      if (signal.aborted) throw stopped('Stopped. xAI had already accepted the request, so it counts against the quota.')
      throw new MediaError('unsure', `xAI’s answer could not be read. ${UNSURE}`)
    }
  }

  /**
   * @param {string} prompt
   * @param {{ images?: string[], aspectRatio?: string, quality?: string }} options - `images` are data URLs to edit.
   * @param {Call} call
   * @returns {Promise<Buffer>}
   */
  async function image(prompt, { images = [], aspectRatio, quality }, call) {
    const sources = images.map(url => ({ type: 'image_url', url }))
    const { answer, lease } = await submit(sources.length === 0 ? '/images/generations' : '/images/edits', IMAGE_MODEL, {
      model: IMAGE_MODEL, prompt, response_format: 'b64_json', aspect_ratio: aspectRatio, quality,
      ...sources.length === 0 ? {} : sources.length === 1 ? { image: sources[0] } : { images: sources },
    }, call, times.image, sizes.image)
    const base64 = answer?.data?.[0]?.b64_json
    if (typeof base64 !== 'string' || base64 === '') {
      lease.done({ kind: 'failed' })
      throw new MediaError('refused', 'xAI sent no image back. Its safety filter may have held it. Change the prompt before you try again.')
    }
    lease.done({ kind: 'ok' })
    return Buffer.from(base64, 'base64')
  }

  /**
   * @param {string} prompt
   * @param {{ image?: string, duration?: number, aspectRatio?: string, resolution?: string }} options - `image` is a data URL of the first frame.
   * @param {Call} call
   */
  async function video(prompt, { image: first, duration, aspectRatio, resolution }, call) {
    const { answer, lease } = await submit('/videos/generations', VIDEO_MODEL, {
      model: VIDEO_MODEL, prompt, duration, resolution, aspect_ratio: aspectRatio, image: first === undefined ? undefined : { url: first },
    }, call, times.start, sizes.words)
    const job = answer?.request_id ?? answer?.id
    if (typeof job !== 'string' || job === '') {
      lease.done({ kind: 'failed' })
      throw new MediaError('unsure', `xAI accepted the video without a job id, so it cannot be fetched. ${UNSURE}`)
    }
    return await collect(job, call, lease)
  }

  /**
   * Waits for a video and brings it here. Only the account that asked for it can see it: that is the one of `owner`,
   * or without it whichever account knows the job.
   * @param {string} job @param {Call} call @param {Lease} [owner]
   */
  async function collect(job, call, owner) {
    const until = Date.now() + times.wait
    const model = VIDEO_MODEL
    /** @type {string[]} */
    const exclude = []
    const refused = new Set()
    for (let next = owner; ; next = undefined) {
      /** @type {Lease} */
      let lease
      try {
        lease = next ?? await take(model, call, exclude)
      } catch (error) {
        if (owner === undefined && exclude.length > 0 && !call.signal.aborted) throw unknownJob(job)
        throw later(error, job, call.signal)
      }
      if (owner !== undefined && lease.accountId !== owner.accountId) {
        lease.done({ kind: 'aborted' })
        exclude.push(lease.accountId)
        continue
      }
      try {
        const found = await follow(job, lease.accessToken, call.signal, until)
        lease.done({ kind: 'ok' })
        return found
      } catch (error) {
        const code = error instanceof MediaError ? error.code : undefined
        const foreign = owner === undefined && code === 'unknown_job'
        lease.done(foreign ? { kind: 'aborted' } : outcome(error, model, call.signal))
        if (code === 'unauthorized' && !refused.has(lease.accountId)) refused.add(lease.accountId)
        else if (foreign || (owner === undefined && code === 'unauthorized')) exclude.push(lease.accountId)
        else throw later(error, job, call.signal)
      }
    }
  }

  /**
   * @param {string} job @param {string} token @param {AbortSignal} signal @param {number} until
   * @returns {Promise<Buffer>}
   */
  async function follow(job, token, signal, until) {
    for (let misses = 0; ;) {
      try {
        const state = await look(job, token, signal)
        if (state?.status === 'done') {
          const { url, respect_moderation: respected } = state.video ?? {}
          if (respected === false || typeof url !== 'string' || url === '') {
            throw new MediaError('refused', 'xAI made the video, but its safety filter held it back. Change the prompt before you try again.')
          }
          return await download(url, signal)
        }
        if (state?.status === 'failed' || state?.status === 'expired') throw failedVideo(state, token)
        misses = 0
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof MediaError) || error.code !== 'busy' || ++misses >= LOOKS) throw error
      }
      if (Date.now() + times.poll > until) {
        throw new MediaError('timeout', `The video was not ready after ${Math.round(times.wait / MINUTE)} minutes.`)
      }
      await sleep(times.poll, undefined, { signal })
    }
  }

  /** @param {string} job @param {string} token @param {AbortSignal} signal @returns {Promise<any>} */
  async function look(job, token, signal) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(times.look)])
    /** @type {Response} */
    let response
    try {
      response = await fetch(`${API}/videos/${encodeURIComponent(job)}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'manual', signal: limit,
      })
      if (response.status === 202) {
        // Not yet. xAI need not send words with it.
        await response.body?.cancel()
        return {}
      }
      if (response.ok) return JSON.parse((await read(response, sizes.words)).toString())
    } catch {
      throw new MediaError('busy', 'xAI stopped answering.')
    }
    if (response.status === 404) throw new MediaError('unknown_job', `xAI does not know the video job “${job}”.`)
    const error = await rejection(response, token, limit)
    if (response.status === 429 || error.code === 'unsure') throw new MediaError('busy', 'xAI stopped answering.')
    throw error
  }

  /** The address is xAI's own and signed, so the token stays here. @param {string} address @param {AbortSignal} signal */
  async function download(address, signal) {
    const url = URL.canParse(address) ? new URL(address) : null
    if (url === null || url.protocol !== 'https:' || url.port !== '' || !/(^|\.)(x\.ai|grok\.com)$/.test(url.hostname)) {
      throw new MediaError('failed', 'xAI pointed to a place Quota does not download from.')
    }
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(times.download)]) })
      if (response.ok) return await read(response, sizes.video)
      await response.body?.cancel()
    } catch (error) {
      if (error instanceof MediaError) throw error
    }
    throw new MediaError('busy', 'The finished video could not be downloaded.')
  }

  return { image, video, collect }
}

/** Reads a body, and stops when it is larger than it may be. @param {Response} response @param {number} max */
async function read(response, max) {
  const chunks = []
  let size = 0
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (response.body ?? []))) {
    size += chunk.byteLength
    if (size > max) throw new MediaError('failed', `xAI sent more than the ${Math.round(max / MB)} MB Quota accepts.`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** The connection was never made, so xAI has not seen the request. @param {any} error */
function neverSent(error) {
  const code = error?.cause?.code ?? error?.cause?.errors?.[0]?.code
  return ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
    || /^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO)/.test(code ?? '')
}

const REFUSED = 'Grok did not accept this account’s sign-in. Sign in to it again in Quota.'

/** What an answer other than success means. @param {Response} response @param {string} token @param {AbortSignal} signal */
async function rejection(response, token, signal) {
  const { status } = response
  /** @type {any} */
  let body
  let words = ''
  try {
    words = (await read(response, MB)).toString()
    signal.throwIfAborted()
    body = JSON.parse(words)
    words = [body?.error?.message, body?.error, body?.message].find(text => typeof text === 'string') ?? ''
  } catch {
    words = ''
  }
  const said = quote(words, token)
  if (status === 401 || ([400, 403].includes(status) && /api key|access token|credentials|unauthenticated/i.test(words))) return new MediaError('unauthorized', REFUSED)
  if (status === 429 || status === 402 || (status === 403 && /quota|credit|limit|exhausted/i.test(words))) {
    const at = retryAt(response, body)
    return new MediaError('limited', limitWords(at), at)
  }
  if ([400, 403, 422].includes(status) && /moderat|safety|content polic|violat/i.test(words)) {
    return new MediaError('refused', `xAI refused this prompt. Change it before you try again.${said}`)
  }
  if (status === 403) return new MediaError('failed', `This Grok plan does not allow that.${said}`)
  if (status === 408 || status >= 500) return new MediaError('unsure', `xAI had a problem (${status}). ${UNSURE}`)
  return new MediaError('failed', `xAI did not accept the request (${status}).${said}`)
}

/** @param {any} state @param {string} token */
function failedVideo({ status, error }, token) {
  if (status === 'expired') return new MediaError('failed', 'xAI no longer has this video.')
  const said = quote(typeof error?.message === 'string' ? error.message : '', token)
  return /moderat|safety|content polic|violat/i.test(said)
    ? new MediaError('refused', `xAI refused this prompt. Change it before you try again.${said}`)
    : new MediaError('failed', `xAI could not make the video.${said}`)
}

/** xAI's own words, short and without the token. @param {string} words @param {string} token */
function quote(words, token) {
  const line = words.replaceAll(token, '…').replace(/\s+/g, ' ').trim()
  return line === '' ? '' : ` It said: ${line.length > 300 ? `${line.slice(0, 299)}…` : line}`
}

/** @param {number | null} at */
const limitWords = at => `The Grok quota is used up.${at === null ? '' : ` It starts again ${new Date(at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}.`}`

/** xAI's `x-ratelimit-reset-*` headers also name limits that still have room, so they say nothing. @param {Response} response @param {any} body */
function retryAt(response, body) {
  const now = Date.now()
  const about = { ...body, ...body?.error }
  const wait = Number(response.headers.get('retry-after') ?? about.retry_after ?? about.retry_after_seconds ?? NaN)
  if (wait > 0) return now + wait * 1000
  const at = about.resets_at ?? about.reset_at
  const time = typeof at === 'number' ? (at < 1e12 ? at * 1000 : at) : Date.parse(at ?? '')
  return time > now ? time : null
}

/** @param {any} error */
function noAccount(error) {
  /** @type {Record<string, string>} */
  const words = {
    no_account: 'No Grok account is connected. Connect one in Quota.',
    all_paused: 'Every Grok account is paused. Resume one in Quota.',
    needs_login: 'Grok needs you to sign in again. Do it in Quota.',
    limited: limitWords(error?.resetsAt ?? null),
  }
  return new MediaError(error?.code === 'limited' ? 'limited' : 'account', words[error?.code] ?? 'Quota could not use your Grok account.', error?.resetsAt ?? null)
}

/** @param {unknown} error @param {string} model @param {AbortSignal} signal @returns {Outcome} */
function outcome(error, model, signal) {
  // Chat goes to another host of xAI, which may well accept the sign-in this one refuses.
  if (signal.aborted || (error instanceof MediaError && error.code === 'unauthorized')) return { kind: 'aborted' }
  if (error instanceof MediaError && error.code === 'limited') return { kind: 'rate_limited', model, retryAt: error.retryAt }
  return { kind: 'failed' }
}

/** @param {string} job */
const unknownJob = job => new MediaError('unknown_job', `None of the Grok accounts Quota can use now knows the video job “${job}”. xAI keeps a finished video only for a short time.`)

/** DSH shows the words of an error with this name when a call was stopped. @param {string} message */
const stopped = message => Object.assign(new Error(message), { name: 'AbortError' })

/** Says how to get a video that may still be coming. @param {any} error @param {string} job @param {AbortSignal} signal */
function later(error, job, signal) {
  const how = `xAI may still finish it. To fetch it without making it again, call this tool with job_id "${job}".`
  if (signal.aborted) return stopped(`Stopped waiting for the video. ${how}`)
  if (!(error instanceof MediaError) || ['refused', 'failed', 'unknown_job'].includes(error.code)) return error
  return new MediaError(error.code, `${error.message} ${how}`, error.retryAt)
}
