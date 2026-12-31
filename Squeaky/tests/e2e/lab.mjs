/**
 * A DeepSeek Harness with Squeaky in it, sample projects, a Git server and a
 * model. Everything lives in one temporary folder and only listens on 127.0.0.1.
 * On a Mac, what the tests remove goes to your own Trash, and is taken out again.
 *
 *   SQUEAKY_PACKAGE   the file pack.sh made, or the address DSH installs a published one from, or
 *   DSH_SQUEAKY_CORE  the built `dsh-squeaky`, to use with the files of this folder
 *   DSH_COMMAND       the `dsh` command [default: the one in the installed app]
 *   LAB_KEEP=1        keep the folder, for a look at the logs
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Dsh } from '../../../Remote/tests/e2e/dsh.mjs'
import { Thread } from '../../../Remote/tests/e2e/thread.mjs'
import { serveGit } from './git-server.mjs'

const run = promisify(execFile)
const PACKED = process.env.SQUEAKY_PACKAGE
const PROGRAM = process.env.DSH_SQUEAKY_CORE
const DSH = process.env.DSH_COMMAND ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const PLUGIN = fileURLToPath(new URL('../../plugin', import.meta.url))
const MODEL = fileURLToPath(new URL('../../../Remote/tests/e2e/model.mjs', import.meta.url))
const BIN = process.platform === 'darwin' ? 'dsh-squeaky' : `dsh-squeaky-linux-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`
const KEY = 'lab-key'

/** Wait until `check` returns something, and return that. */
export async function until(what, check, patience = 20_000) {
  const start = Date.now()
  for (;;) {
    let problem
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      problem = error
    }
    if (Date.now() - start > patience) throw new Error(`waited ${patience / 1000} s for: ${what}`, { cause: problem })
    await sleep(50)
  }
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  return port
}

/** One program that writes to a log. */
class Program {
  #process

  constructor(log) { this.path = log }

  async start(command, args, options) {
    const log = await open(this.path, 'a', 0o600)
    this.#process = spawn(command, args, { ...options, stdio: ['ignore', log.fd, log.fd] })
    this.#process.once('close', () => { void log.close() })
  }

  log() { return readFile(this.path, 'utf8') }

  async stop(signal = 'SIGTERM') {
    const child = this.#process
    this.#process = undefined
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
    child.kill(signal)
    const late = setTimeout(() => { child.kill('SIGKILL') }, 15_000)
    await once(child, 'close')
    clearTimeout(late)
  }
}

export class Lab {
  /** @param {object} [settings] - of the plugin. */
  static async open(settings = {}) {
    const lab = new Lab()
    try {
      await lab.#prepare(settings)
      return lab
    } catch (error) {
      await lab.close()
      throw error
    }
  }

  async #prepare(settings) {
    // DSH refuses to run commands in a folder it reaches through a link.
    this.folder = await realpath(await mkdtemp(join(tmpdir(), 'dsh-squeaky-lab-')))
    const at = (...parts) => join(this.folder, ...parts)
    this.home = at('home')
    this.projects = at('home', 'Developer')
    this.env = {
      HOME: this.home, DSH_HOME: at('dsh'), TMPDIR: at('tmp'), LANG: 'en_US.UTF-8', SHELL: '/bin/bash', TERM: 'dumb', DSH_TELEMETRY_DISABLED: '1',
      // DSH from npm is a script for the Node.js that is found first.
      PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    }
    for (const folder of [this.projects, at('tmp'), at('server', 'alex'), at('dsh')]) await mkdir(folder, { recursive: true })
    this.git = await serveGit(at('server'), this.env)
    // To Git the lab's own server is GitHub.
    const server = `github.com:${this.git.port}`
    await writeFile(join(this.home, '.gitconfig'), `[user]\n\tname = Alex Rivera\n\temail = alex@example.com\n[init]\n\tdefaultBranch = main\n[credential]\n\thelper =\n`
      + `[url "http://${server}/"]\n\tinsteadOf = https://github.com/\n[http]\n\tcurloptResolve = ${server}:127.0.0.1\n`)

    this.model = new Program(at('model.log'))
    await this.model.start(process.execPath, [MODEL, '0', KEY], { env: this.env })
    const port = await until('the model', async () => Number((await this.model.log()).trim()))

    // DSH from npm needs a pnpm, and that may have to reach the registry.
    const network = Object.fromEntries(Object.entries(process.env).filter(([name]) => /proxy$|ca_?certs?$|^ssl_cert/i.test(name)))
    await run(DSH, ['plugin', '--profile', 'web', 'add', PACKED === undefined ? await this.#plugin(at('plugin')) : existsSync(PACKED) ? resolve(PACKED) : PACKED], { cwd: this.folder, env: { ...network, ...this.env, PATH: `${this.env.PATH}:${process.env.PATH}` }, timeout: 120_000 })
    this.patch = at('dsh', 'profiles', 'web', 'cordis.patch.yml')
    // DSH reads YAML, and JSON is YAML.
    await writeFile(this.patch, JSON.stringify([
      { id: 'llm-pi-ai', config: { providers: { mock: {
        displayName: 'Lab', api: 'openai-responses', baseURL: `http://127.0.0.1:${port}/v1`, headers: { Authorization: `Bearer ${KEY}` },
        models: [{ id: 'mock-large', name: 'Lab Large', input: ['text'], contextWindow: 200_000, maxTokens: 8000 }],
      } } } },
      { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-large' } },
      { id: 'dsh-squeaky', config: settings },
    ]))
    this.web = new Program(at('dsh.log'))
    this.port = await freePort()
  }

  /** The plugin from this folder, with the built program in it. */
  async #plugin(to) {
    if (PROGRAM === undefined) throw new Error('set SQUEAKY_PACKAGE or DSH_SQUEAKY_CORE')
    if (!existsSync(join(PLUGIN, 'lib', 'client.js'))) throw new Error('run `npm run build` in plugin first')
    await cp(PLUGIN, to, { recursive: true, filter: path => !['bin', 'node_modules', 'test'].some(name => path === join(PLUGIN, name)) })
    await mkdir(join(to, 'bin'))
    await copyFile(PROGRAM, join(to, 'bin', BIN))
    await chmod(join(to, 'bin', BIN), 0o755)
    return to
  }

  /** @param {number} [ahead] - so many milliseconds the clock of DSH is ahead. */
  async start(ahead = 0) {
    const said = (await this.web.log().catch(() => '')).length
    const clock = `const now = Date.now; Date.now = () => now() + ${ahead}; globalThis.Date = class extends Date { constructor(...at) { super(...at.length === 0 ? [Date.now()] : at) } }`
    const env = ahead === 0 ? this.env : { ...this.env, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(clock)}` }
    await this.web.start(DSH, ['web', '--no-open', '--host', '127.0.0.1', '--port', String(this.port)], { cwd: this.folder, env })
    this.address = await until('DSH to start', async () => /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.exec((await this.web.log()).slice(said))?.[0], 60_000)
    await this.login()
  }

  async login() {
    await this.dsh?.close()
    this.dsh = await Dsh.login(this.address)
  }

  async stop(signal) {
    await this.dsh?.close()
    this.dsh = undefined
    await this.web?.stop(signal)
  }

  async close() {
    await this.stop()
    await this.model?.stop()
    await this.git?.leave().catch(() => {})
    if (process.platform === 'darwin') for (const { trash, inode } of await this.kept('removed.json').catch(() => [])) {
      // Another lab can have put something else there under the same name.
      const there = trash === null ? undefined : await stat(trash, { bigint: true }).catch(() => undefined)
      if (there !== undefined && String(there.ino) === inode) await rm(trash, { recursive: true, force: true }).catch(() => {})
    }
    if (process.env.LAB_KEEP === '1') console.log(`kept ${this.folder}`)
    else await rm(this.folder, { recursive: true, force: true })
  }

  /** What the page of Squeaky asks for. */
  async ask(method, payload = {}) {
    const response = await this.dsh.fetch(`/squeaky/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
    })
    const { result } = await response.json()
    if (!result.ok) throw Object.assign(new Error(`${method}: ${result.error.code}: ${result.error.message}`), result.error)
    return result.value
  }

  /** What Squeaky keeps in a file. */
  async kept(name) {
    return JSON.parse(await readFile(join(this.env.DSH_HOME, 'data', 'squeaky', name), 'utf8'))
  }

  /** The view, once nothing is going on any more. */
  view(what = 'Squeaky to be done') {
    return until(what, async () => {
      const view = await this.ask('view')
      return view.checking === null && !view.cleanup.running && view.projects.every(({ doing, report, problem }) => doing === null && (report ?? problem) !== null) && view
    }, 60_000)
  }

  /** One project of the view. */
  async project(title) {
    const found = (await this.view()).projects.find(project => project.title === title)
    if (found === undefined) throw new Error(`${title} is not in the list`)
    return found
  }

  async thread(project, title, words = title) {
    const { workspace } = await this.dsh.call('workspace/create', { request: { path: join(this.projects, project) } })
    const thread = await Thread.create(this.dsh, workspace.workspaceId)
    await thread.say(words)
    await this.dsh.call('session/rename', { request: { sessionId: thread.id, title } })
    return thread
  }

  /** The projects in the sidebar, and which threads are archived. */
  async sidebar() {
    const { value } = await this.dsh.first('workspace/follow')
    return { projects: value.items.map(item => item.title), archived: value.archivedSessionIds }
  }

  archive(thread, on = true) {
    return this.dsh.call(`workspace/${on ? 'archive' : 'unarchive'}Session`, { request: { sessionId: thread.id } })
  }

  /** Run Git in a sample project, at some time. */
  async run(project, args, ago = 0) {
    const date = new Date(Date.now() - ago).toISOString()
    return (await run('git', args, { cwd: join(this.projects, project), env: { ...this.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).stdout.trim()
  }

  /** Files in a sample project. A number is that many bytes of noise. */
  async write(project, files) {
    for (const [name, content] of Object.entries(files)) {
      const path = join(this.projects, project, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, typeof content === 'number' ? randomBytes(content) : content)
    }
  }

  /** A sample project with one commit. `pushed`: it is on the server. */
  async sample(name, { files = {}, pushed = true, ago = 0 } = {}) {
    await mkdir(join(this.projects, name), { recursive: true })
    await this.run(name, ['init', '-q'])
    await this.write(name, { 'README.md': `# ${name}\n`, 'src/index.js': `export const name = '${name}'\n`, '.gitignore': 'node_modules/\ntarget/\n.next/\n.venv/\n.env\n*.pem\n', ...files })
    await this.commit(name, `Start ${name}`, ago)
    if (pushed) await this.publish(name, ago)
  }

  /** Put it on the server for the first time. */
  async publish(name, ago = 0) {
    const place = join(this.folder, 'server', 'alex', `${name}.git`)
    await run('git', ['init', '-q', '--bare', place], { env: this.env })
    await run('git', ['--git-dir', place, 'config', 'http.receivepack', 'true'], { env: this.env })
    await this.run(name, ['remote', 'add', 'origin', `https://github.com/alex/${name}.git`])
    await this.run(name, ['push', '-q', '-u', 'origin', 'main'], ago)
  }

  async commit(name, subject, ago = 0) {
    await this.run(name, ['add', '-A'], ago)
    await this.run(name, ['commit', '-q', '-m', subject], ago)
  }
}
