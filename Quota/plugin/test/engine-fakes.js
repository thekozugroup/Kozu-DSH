// Fakes for the engine tests: OpenAI, xAI, DSH's credential store and a home folder, all with made-up tokens.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** A process started by a test uses the folder of that test. */
export const folder = process.env.QUOTA_TEST_FOLDER ?? mkdtempSync(join(tmpdir(), 'quota-engine-'))
const running = new Set()
if (process.env.QUOTA_TEST_FOLDER === undefined) {
  after(() => {
    for (const mac of running) mac.stop?.()
    rmSync(folder, { recursive: true, force: true })
  })
}

/** The engine as DSH loads it, but without the models, which have their own tests. */
export function bundle() {
  const out = join(folder, 'engine.mjs')
  execFileSync('bun', ['-e', `
    const built = await Bun.build({
      entrypoints: [${JSON.stringify(fileURLToPath(new URL('../subscriptions/index.ts', import.meta.url)))}], target: 'node', format: 'esm',
      plugins: [{ name: 'no models', setup(build) {
        build.onResolve({ filter: /models\\/index$/ }, () => ({ path: 'models', namespace: 'none' }))
        build.onLoad({ filter: /.*/, namespace: 'none' }, () => ({ contents: 'export const applyModels = () => { throw new Error("no models here") }', loader: 'js' }))
      } }],
    })
    await Bun.write(${JSON.stringify(out)}, built.outputs[0])
  `])
  return out
}

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
let serial = 0
/** Every made-up token contains SECRET, so a leak is easy to find. */
export const codexToken = (account, user, expires, plan = 'plus') => `${part({ alg: 'none' })}.${part({
  exp: Math.floor(expires / 1000), n: ++serial, 'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_user_id: user, chatgpt_plan_type: plan }, 'https://api.openai.com/profile': { email: `${user}@example.com` },
})}.SECRET-${serial}`
export const grokToken = (subject, expires) => `${part({ alg: 'none' })}.${part({ exp: Math.floor(expires / 1000), n: ++serial, sub: subject, tier: 5, email: `${subject}@example.com` })}.SECRET-${serial}`

/** Protobuf and gRPC-web, only as much as Grok's resets need. */
const field = (number, value) => {
  const tag = number << 3 | (typeof value === 'number' ? 0 : 2)
  const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 | 128); return Buffer.from([...out, n]) }
  return typeof value === 'number' ? Buffer.concat([varint(tag), varint(value)]) : Buffer.concat([varint(tag), varint(Buffer.byteLength(value)), Buffer.from(value)])
}
const frame = (flag, data) => { const head = Buffer.alloc(5); head[0] = flag; head.writeUInt32BE(data.length, 1); return Buffer.concat([head, data]) }
export const grpc = (message, status = 0) => new Response(Buffer.concat([frame(0, message), frame(0x80, Buffer.from(`grpc-status: ${status}\r\n`))]))
export const grokResets = list => Buffer.concat(list.map(({ id, end }) => field(10, Buffer.concat([field(10, id), field(20, field(1, 1)), field(30, field(1, end / 1000))]))))

/** OpenAI and xAI. Refresh tokens work once; using one twice ends the login for good, as the real ones may do. */
export class Upstream {
  requests = []
  live = new Map() // refresh token -> make the next access token
  ended = new Set()
  usage = new Map() // account -> Response or JSON
  credits = new Map() // account -> list of { id, ... }
  redeemed = []
  /** Replace an answer: (request) => Response | undefined. */
  override = () => undefined

  constructor(now) { this.now = now }

  login(mint) {
    const refresh = `refresh-SECRET-${++serial}`
    this.live.set(refresh, mint)
    return refresh
  }
  of(path) { return this.requests.filter(({ url }) => url.includes(path)) }
  get refreshes() { return this.of('/token').filter(({ body }) => body.includes('refresh_token')) }

  fetch = async (url, init = {}) => {
    const request = { url: String(url), method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body === undefined ? '' : Buffer.from(init.body).toString('latin1') }
    if (new URL(request.url).protocol !== 'https:' || init.redirect !== 'error') throw new Error(`unsafe request to ${request.url}`)
    this.requests.push(request)
    init.signal?.throwIfAborted()
    return await this.override(request) ?? this.answer(request)
  }

  answer({ url, headers, body }) {
    const { host, pathname } = new URL(url)
    const who = () => {
      const claims = JSON.parse(Buffer.from(headers.get('authorization').split('.')[1], 'base64url'))
      if (claims.exp * 1000 <= this.now()) return null
      return claims.sub ?? `${claims['https://api.openai.com/auth'].chatgpt_account_id}/${claims['https://api.openai.com/auth'].chatgpt_user_id}`
    }
    if (pathname === '/.well-known/openid-configuration') return Response.json({ authorization_endpoint: 'https://accounts.x.ai/oauth2/authorize', token_endpoint: 'https://auth.x.ai/oauth2/token' })
    if (url === 'https://auth.openai.com/oauth/token' || url === 'https://auth.x.ai/oauth2/token') {
      const sent = body.startsWith('{') ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body))
      if (sent.grant_type === 'authorization_code') {
        const { challenge, mint } = this.code
        if (sent.code !== 'the-code' || createHash('sha256').update(sent.code_verifier).digest('base64url') !== challenge()) return Response.json({ error: 'invalid_grant' }, { status: 400 })
        return Response.json({ access_token: mint(), refresh_token: this.login(mint), expires_in: 3600 })
      }
      const mint = this.live.get(sent.refresh_token)
      if (mint === undefined) return Response.json({ error: { code: 'refresh_token_reused', message: `was ${sent.refresh_token}` } }, { status: 401 })
      this.live.delete(sent.refresh_token)
      return Response.json({ access_token: mint(), refresh_token: this.login(mint), expires_in: 3600 })
    }
    const account = who()
    if (account === null) return new Response('expired', { status: 401 })
    if (pathname === '/backend-api/wham/usage' || pathname === '/v1/billing') return Response.json(this.usage.get(account) ?? {})
    if (pathname === '/backend-api/wham/rate-limit-reset-credits') return Response.json({ credits: this.credits.get(account) ?? [] })
    if (pathname.endsWith('/consume')) {
      const { credit_id: id, redeem_request_id: request } = JSON.parse(body)
      if (this.redeemed.some(done => done.request === request)) return Response.json({ code: 'already_redeemed' })
      const credits = this.credits.get(account) ?? []
      if (!credits.some(credit => credit.id === id)) return Response.json({ code: 'no_credit' })
      this.redeemed.push({ id, request })
      this.credits.set(account, credits.filter(credit => credit.id !== id))
      return Response.json({ code: 'reset' })
    }
    if (host === 'grok.com' && pathname.endsWith('/GetRemainingResets')) return grpc(grokResets(this.credits.get(account) ?? []))
    if (host === 'grok.com' && pathname.endsWith('/RedeemReset')) {
      const id = Buffer.from(body, 'latin1').subarray(7).toString()
      this.redeemed.push({ id })
      this.credits.set(account, (this.credits.get(account) ?? []).filter(credit => credit.id !== id))
      return grpc(Buffer.alloc(0))
    }
    return new Response('', { status: 404 })
  }
}

/** Like DSH's store: one file, a lock shared by processes, atomic writes, and reads from memory that may be behind. */
export class FakeCredentials {
  constructor(file) {
    this.file = file
    this.known = this.load()
  }
  load() { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {} }
  async readRecord(key) { return this.known[key] }
  async listRecords() { return Object.keys(this.known).map(key => ({ key, kind: this.known[key].kind })) }
  /** Tests make this fail or end the process. */
  beforeWrite() {}
  afterWrite() {}
  async locked(run) {
    const lock = `${this.file}.lock`
    for (let tries = 0; ; tries++) {
      if (tries > 2000) throw new Error('the lock was never released')
      try {
        closeSync(openSync(lock, 'wx'))
        break
      } catch { await new Promise(resolve => setTimeout(resolve, 5)) }
    }
    try {
      this.known = this.load()
      return await run()
    } finally { rmSync(lock) }
  }
  write(next) {
    this.beforeWrite(next)
    writeFileSync(`${this.file}.new`, JSON.stringify(next), { mode: 0o600 })
    renameSync(`${this.file}.new`, this.file)
    this.known = next
    this.afterWrite(next)
  }
  modifyRecord(key, mutate) {
    return this.locked(async () => {
      const next = await mutate(this.known[key])
      if (next === undefined) return this.known[key]
      this.write({ ...this.known, [key]: JSON.parse(JSON.stringify(next)) })
      return next
    })
  }
  deleteRecord(key) {
    return this.locked(() => {
      const { [key]: _, ...rest } = this.known
      this.write(rest)
    })
  }
}

let homes = 0
/** A Mac with its own home, clock, providers and Quota. opencodex is stopped unless `owner` says otherwise. */
export class Mac {
  time = Date.now()
  logs = []
  answers = []
  owner = { ps: '  1 /sbin/launchd\n', launchctl: 113, health: 'refused' }

  constructor(engineFile) {
    this.engineFile = engineFile
    this.home = join(folder, `home-${++homes}`)
    this.dataDir = join(this.home, 'data')
    this.upstream = new Upstream(() => this.time)
    mkdirSync(this.home, { recursive: true })
  }

  write(path, value) {
    const file = join(this.home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
    return file
  }

  io = {
    // Any free port, so that two test runs do not meet.
    ports: { codex: [0], grok: [0] },
    env: {}, now: () => this.time,
    exec: async (program) => {
      this.checks = (this.checks ?? 0) + 1
      this.onCheck?.(this.checks)
      return program === '/bin/ps' ? { code: this.owner.ps === null ? 1 : 0, stdout: this.owner.ps ?? '' } : { code: this.owner.launchctl, stdout: '' }
    },
    fetch: async (url, init) => {
      if (!String(url).startsWith('http://127.0.0.1:')) return this.upstream.fetch(url, init)
      if (new Headers(init.headers).has('authorization')) throw new Error('a health check needs no login')
      if (this.owner.health === 'refused') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      if (this.owner.health === 'silent') throw new DOMException('timed out', 'TimeoutError')
      return Response.json(this.owner.health)
    },
  }

  store() { return new FakeCredentials(join(this.home, 'credentials.json')) }

  /** Starts Quota, as a new DSH process would. */
  async start() {
    running.add(this)
    const { applySubscriptions } = await import(pathToFileURL(this.engineFile).href)
    this.stop?.()
    this.credentials = await this.store()
    const context = {
      credentials: this.credentials, logger: { warn: text => this.logs.push(text) },
      effect: (run) => { const stop = run(); this.stop = () => { this.stop = undefined; stop() } },
    }
    const quota = applySubscriptions(context, { record: () => {}, dataDir: this.dataDir, io: { ...this.io, home: this.home } })
    this.engine = quota.engine
    this.call = async (method, params = {}) => {
      try {
        const value = await quota.call(method, params)
        this.answers.push(value)
        return value
      } catch (error) {
        this.answers.push({ error: error.message, ...error })
        throw error
      }
    }
    return this
  }

  account(view, name) { return view.pools.flatMap(pool => pool.accounts).find(account => account.name.startsWith(name)) }

  /** A Codex login kept by opencodex. */
  opencodexCodex(user, { account = `acct-${user}`, lasts = 10 * DAY, more = {} } = {}) {
    const mint = () => codexToken(account, user, this.time + lasts)
    const login = { accessToken: mint(), refreshToken: this.upstream.login(mint), expiresAt: this.time + lasts, chatgptAccountId: account, ...more }
    this.codexAccounts = { ...this.codexAccounts, [user]: { credential: login, generation: 1 } }
    this.write('.opencodex/codex-accounts.json', this.codexAccounts)
    return login
  }
  opencodexGrok(subject, lasts = 6 * HOUR) {
    const mint = () => grokToken(subject, this.time + lasts)
    const login = { access: mint(), refresh: this.upstream.login(mint), expires: this.time + lasts - 2 * MINUTE, email: `${subject}@example.com`, accountId: subject, source: 'oauth' }
    this.write('.opencodex/auth.json', { xai: { activeAccountId: 'a', accounts: [{ id: 'a', credential: login }] } })
    return login
  }
}

/** Codex's answer about usage. Each window: [seconds, used, ms until reset]. */
export const codexUsage = (now, windows, more = {}) => ({
  plan_type: 'plus',
  rate_limit: Object.fromEntries(windows.map(([seconds, used, ends], index) => [['primary_window', 'secondary_window', 'tertiary_window'][index], { used_percent: used, limit_window_seconds: seconds, reset_at: Math.floor((now + ends) / 1000) }])),
  ...more,
})
export const FIVE_HOURS = 18_000
export const WEEK = 604_800
