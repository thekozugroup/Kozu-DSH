/**
 * Several computers on one Mac: Parents run the real DSH Host with this plugin,
 * Children run the real `dsh-remote serve` with a DSH of their own. Everything
 * lives in one temporary folder and only listens on 127.0.0.1.
 *
 *   DSH_REMOTE_PROGRAM  the built `dsh-remote` (required). Those for Linux may lie next to it
 *   DSH_COMMAND         the `dsh` command [default: the one in the installed app]
 *   LAB_KEEP=1          keep the folder, for a look at the logs
 */
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Dsh } from './dsh.mjs'

const run = promisify(execFile)
const PROGRAM = process.env.DSH_REMOTE_PROGRAM ?? (() => { throw new Error('set DSH_REMOTE_PROGRAM to the built dsh-remote') })()
const DSH = process.env.DSH_COMMAND ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const PLUGIN = fileURLToPath(new URL('../../plugin', import.meta.url))
const BASE = { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', SHELL: '/bin/zsh', TERM: 'dumb' }

export { sleep }

/** Wait until `check` returns something, and return that. */
export async function until(what, check, patience = 20_000) {
  const start = Date.now()
  let problem
  for (;;) {
    try {
      const value = await check()
      if (value) return value
      problem = undefined
    } catch (error) {
      problem = error
    }
    if (Date.now() - start > patience) throw new Error(`waited ${patience / 1000} s for: ${what}`, { cause: problem })
    await sleep(50)
  }
}

export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  return port
}

/** One process that can be stopped, frozen and started again. */
class Machine {
  #process

  constructor(lab, name) {
    this.lab = lab
    this.name = name
    this.folder = join(lab.folder, name)
  }

  async launch(command, args, environment) {
    const log = await open(`${this.folder}.log`, 'a', 0o600)
    this.#process = spawn(command, args, { cwd: this.folder, env: environment, stdio: ['ignore', log.fd, log.fd] })
    this.#process.once('close', () => { void log.close() })
    return this.#process
  }

  log() {
    return readFile(`${this.folder}.log`, 'utf8')
  }

  /** End it with everything it started, all at once, as when the power fails. */
  async unplug() {
    const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid='])
    const processes = stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
    const tree = pid => [pid, ...processes.filter(([, parent]) => parent === pid).flatMap(([child]) => tree(child))]
    for (const pid of tree(this.#process.pid)) process.kill(pid, 'SIGKILL')
    await this.stop()
  }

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

export class Child extends Machine {
  get state() { return join(this.folder, 'dsh remote') }
  get projects() { return join(this.folder, 'projects') }

  async prepare(settings = {}) {
    await mkdir(join(this.state, 'child'), { recursive: true, mode: 0o700 })
    this.port = await freePort()
    await writeFile(join(this.state, 'child', 'config.json'), JSON.stringify({
      name: this.name, listen: '127.0.0.1', port: this.port, projectsRoot: this.projects, stayAwake: false, dsh: DSH, ...settings,
    }))
  }

  get #environment() {
    return { ...BASE, TMPDIR: this.lab.temporary, DSH_REMOTE_HOME: this.state, DSH_REMOTE_LOG: 'debug' }
  }

  async start() {
    await this.launch(PROGRAM, ['serve'], this.#environment)
    await until(`${this.name} to run DSH`, async () => (await this.run('status')).includes(' ready'), 60_000)
    return this
  }

  /** The output of one `dsh-remote` command on this device. */
  async run(...args) {
    return (await run(PROGRAM, args, { env: this.#environment })).stdout
  }

  /** Its DSH, without the Parent in between. */
  dsh() {
    const read = name => readFileSync(join(this.state, 'child', 'run', name), 'utf8').trim()
    return new Dsh(`http://127.0.0.1:${read('dsh.port')}`, read('dsh.cookie'))
  }

  async code() {
    return (await this.run('pair')).split('\n').find(line => line.startsWith('dshr1-')).trim()
  }
}

export class Parent extends Machine {
  /** More of its environment, such as the key of a provider. */
  variables = {}

  /** Something only the person's own instructions for agents tell. */
  get cat() { return `Mittens${this.name}` }

  get #environment() {
    return {
      ...BASE, TMPDIR: this.lab.temporary, DSH_HOME: join(this.folder, 'dsh'), DSH_TELEMETRY_DISABLED: '1',
      DSH_REMOTE_HOME: join(this.folder, 'dsh remote'), DSH_REMOTE_LOG: 'debug', ...this.variables,
    }
  }

  /** @param {object[]} rows - of DSH's composition, as its settings pages save them. */
  async prepare(rows = []) {
    await mkdir(this.folder, { recursive: true, mode: 0o700 })
    this.port = await freePort()
    await run(DSH, ['plugin', '--profile', 'web', 'add', this.lab.plugin], { cwd: this.folder, env: this.#environment })
    // DSH reads YAML, and JSON is YAML.
    await writeFile(join(this.folder, 'dsh', 'profiles', 'web', 'cordis.patch.yml'), JSON.stringify(rows))
    await writeFile(join(this.folder, 'dsh', 'AGENTS.md'), `The ${this.name} calls its cat ${this.cat}.\n`)
  }

  async start() {
    const said = (await this.log().catch(() => '')).length
    await this.launch(DSH, ['web', '--no-open', '--host', '127.0.0.1', '--port', String(this.port)], this.#environment)
    this.address = await until(`${this.name} to start`, async () => /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.exec((await this.log()).slice(said))?.[0], 60_000)
    this.dsh = await Dsh.login(this.address)
    return this
  }

  async stop(signal) {
    await this.dsh?.close()
    await super.stop(signal)
  }

  state() {
    return this.dsh.remote('state')
  }

  /** What the Parent says about one device. */
  async device(name) {
    return (await this.state()).devices.find(device => device.name === name)
  }

  async pair(child) {
    const { device } = await this.dsh.remote('pair', { code: await child.code() })
    await until(`${child.name} to be online`, async () => (await this.device(child.name))?.online)
    return device
  }

  /** End the program that holds the links. The plugin starts it again. */
  async cut() {
    const { stdout } = await run('/usr/bin/pgrep', ['-f', `^${join(this.lab.plugin, 'bin', 'dsh-remote')} hub$`]).catch(() => ({ stdout: '' }))
    for (const line of stdout.split('\n').filter(Boolean)) {
      const pid = Number(line)
      const { stdout: open } = await run('/bin/ps', ['-o', 'ppid=', '-p', line])
      if (Number(open) === this.pid) process.kill(pid, 'SIGKILL')
    }
  }

  async launch(...args) {
    const child = await super.launch(...args)
    this.pid = child.pid
    return child
  }
}

export class Lab {
  #machines = []

  static async open() {
    const lab = new Lab()
    // DSH refuses to run commands in a folder it reaches through a link.
    lab.folder = await realpath(await mkdtemp(join(tmpdir(), 'dsh-remote-lab-')))
    lab.temporary = join(lab.folder, 'tmp')
    lab.plugin = join(lab.folder, 'plugin')
    await mkdir(lab.temporary)
    await cp(PLUGIN, lab.plugin, { recursive: true, dereference: true, filter: path => !path.startsWith(join(PLUGIN, 'bin')) })
    // What is on a device here is also on this Mac, and would count as its own.
    await writeFile(join(lab.plugin, 'lib', 'here.js'), 'export const isHere = async () => false\n')
    await mkdir(join(lab.plugin, 'bin'))
    await copyFile(PROGRAM, join(lab.plugin, 'bin', 'dsh-remote'))
    for (const name of await readdir(dirname(PROGRAM))) {
      if (name.startsWith('dsh-remote-linux-')) await copyFile(join(dirname(PROGRAM), name), join(lab.plugin, 'bin', name))
    }
    await chmod(join(lab.plugin, 'bin', 'dsh-remote'), 0o755)
    return lab
  }

  #add(machine) {
    this.#machines.push(machine)
    return machine
  }

  async child(name, settings) {
    const child = this.#add(new Child(this, name))
    await child.prepare(settings)
    return child
  }

  async parent(name, rows, variables = {}) {
    const parent = this.#add(new Parent(this, name))
    parent.variables = variables
    await parent.prepare(rows)
    return parent
  }

  /** A model provider that only lets requests with `token` in. */
  async model(token) {
    const machine = this.#add(new Machine(this, 'model'))
    await mkdir(machine.folder)
    await machine.launch(process.execPath, [fileURLToPath(new URL('model.mjs', import.meta.url)), '0', token], BASE)
    const port = await until('the model provider', async () => Number((await machine.log()).trim()))
    return Object.assign(machine, {
      address: `http://127.0.0.1:${port}/v1`,
      deepseek: `http://127.0.0.1:${port}/anthropic`,
      seen: async () => (await fetch(`http://127.0.0.1:${port}/seen`)).json(),
    })
  }

  async close() {
    await Promise.all(this.#machines.map(machine => machine.stop()))
    if (process.env.LAB_KEEP === '1') console.log(`kept ${this.folder}`)
    else await rm(this.folder, { recursive: true, force: true })
  }
}
