/**
 * What a person does on a new device: paste the one command of an invitation,
 * look at it, update it, stop it and remove it again.
 *
 * This starts a real login service on this Mac for about a minute. Its files,
 * the program and all state are in a temporary folder, so nothing starts at the
 * next login, and it refuses to run where dsh-remote is installed.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Day, refuses } from './day.mjs'
import { freePort, until } from './lab.mjs'
import { Thread } from './thread.mjs'

const run = promisify(execFile)
/** The same program with a lower version number. */
const OLDER = process.env.DSH_REMOTE_OLDER
const SERVICE = `gui/${process.getuid()}/kozu.dsh-remote`
/** What an install in the person's own home would leave. launchd gives the service that home, not the one of this test. */
const OWN = ['.local/bin/dsh-remote', 'Library/LaunchAgents/kozu.dsh-remote.plist'].map(path => join(homedir(), path))
const loaded = () => run('/bin/launchctl', ['print', SERVICE]).then(({ stdout }) => stdout, () => undefined)

/** @type {Day} */
let day
let home, environment, id
const shell = command => run('/bin/zsh', ['-c', command], { env: environment, cwd: home })
const program = (...args) => run(join(home, '.local/bin/dsh-remote'), args, { env: environment, cwd: home })
const device = async () => (await day.laptop.state()).devices[0]
/** The commands of everything that runs from there. */
const running = async () => (await run('/bin/ps', ['-axo', 'command='])).stdout.split('\n').filter(line => line.includes(home)).join('\n')
/** Out of its terminal, a command still sees the service start before it ends. */
const ended = () => until('the command to end', async () => !(await running()).includes(' setup '))
const settings = () => readFileSync(join(home, 'state/child/config.json'), 'utf8')
const pid = async () => /pid = (\d+)/.exec(await loaded() ?? '')?.[1]

/** A terminal that the person opens in a thread of the device, from afar. */
class Terminal {
  screen = ''
  #count = 0

  static async open() {
    const terminal = new Terminal()
    const [{ sessionId: agentId }] = await day.sessions()
    const id = `lab-${Date.now()}`
    await day.laptop.dsh.call('terminal/create', { agentId, request: { id, cols: 200, rows: 30 } })
    terminal.stream = day.laptop.dsh.stream('terminal/attach', { agentId, id })
    terminal.screen = (await terminal.stream.next()).value.screen
    terminal.closed = (async () => { for await (const frame of terminal.stream) if (frame.type === 'output') terminal.screen += frame.data })().catch(() => {})
    return terminal
  }

  type = data => this.stream.send({ type: 'write', sequence: ++this.#count, data })

  /** Run the installed program, which has to find this test's folders. */
  run = (...args) => this.type(`HOME='${home}' DSH_REMOTE_HOME='${environment.DSH_REMOTE_HOME}' '${join(home, '.local/bin/dsh-remote')}' ${args.join(' ')}\r`)

  /** Wait until it shows something. */
  shows = pattern => until(`the terminal to show ${pattern}`, () => pattern.exec(this.screen)).catch((error) => { throw new Error(`${error.message}, but it says: ${this.screen.slice(-800)}`) })
}

/** Wait for the device. If it stays away, its log says why. */
const online = patience => until('the device', async () => (await device())?.online, patience).catch((error) => {
  throw new Error(`${error.message}\n${readFileSync(join(home, 'state/child/logs/service.log'), 'utf8').slice(-3000)}`)
})

before(async () => {
  assert.equal(await loaded(), undefined, 'dsh-remote is installed on this Mac, and this test would replace it')
  assert.deepEqual(OWN.filter(existsSync), [], 'dsh-remote is installed on this Mac')
  day = await Day.begin({ device: false, variables: { PATH: `${fileURLToPath(new URL('bin', import.meta.url))}:/usr/bin:/bin:/usr/sbin:/sbin` } })
  home = join(day.lab.folder, 'new mac')
  await mkdir(home)
  environment = { HOME: home, DSH_REMOTE_HOME: join(home, 'state'), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: day.lab.temporary, SHELL: '/bin/zsh' }
})
after(async () => {
  if ((await loaded())?.includes(home)) await run('/bin/launchctl', ['bootout', SERVICE])
  await day?.end()
})

test('one command sets a new device up and connects it', async (context) => {
  // Another program there has the usual port already.
  const other = createServer().on('error', () => {}).listen(47_800, '0.0.0.0')
  context.after(() => other.close())
  const old = await day.laptop.dsh.remote('invite', { again: true })
  const { command, expiresAt, invitation } = await day.laptop.dsh.remote('invite', { again: true })
  await assert.rejects(shell(old.command), /no longer valid/)
  // Whoever closes the dialog and opens it again sees the same command.
  assert.equal((await day.laptop.dsh.remote('invite')).command, command)
  assert.ok(expiresAt * 1000 > Date.now())
  const { stdout } = await shell(command)
  assert.match(stdout, /Using DeepSeek Harness [\d.]+\S* \(\/Applications/)
  assert.match(stdout, /Ready\.[\s\S]*Connected to .+\. Choose this device there/)
  assert.ok(JSON.parse(settings()).port > 47_800)
  await online()
  id = (await device()).id
  assert.deepEqual((await day.laptop.state()).guests.map(guest => [guest.invitation, guest.device]), [[invitation, id]])
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('.dsh-remote')), [], 'the download is gone')
  // It worked once.
  await assert.rejects(shell(command), error => error.code === 1 && /no longer valid/.test(error.stderr))
})

test('it is installed as a service, and healthy', async () => {
  assert.equal(statSync(join(home, '.local/bin/dsh-remote')).mode & 0o777, 0o755)
  assert.match(await loaded(), /state = running/)
  const status = (await program('status')).stdout
  assert.match(status, /Harness\s+\S+ ready/)
  assert.match(status, /Paired\s+.+ \(connected\)/)
  const doctor = (await program('doctor')).stdout
  assert.ok(!doctor.includes('PROBLEM'), doctor)
  await until('the providers of the main device', () => existsSync(join(home, 'state/child/supplies.json')))
  for (const file of ['config.json', 'parents.json', 'overlay.yml', 'supplies.json']) {
    assert.equal(statSync(join(home, 'state/child', file)).mode & 0o077, 0, `${file} is private`)
  }
})

test('a project works there', async () => {
  const thread = await Thread.create(day.laptop.dsh, await day.project(id, 'First Steps'))
  assert.match(await thread.say('RUN pwd; ulimit -n'), new RegExp(`${home}/Developer/DSH/First-Steps\\n65536`))
  thread.close()
})

test('the command of a new invitation updates it and keeps everything', async () => {
  const before = settings()
  const { command } = await day.laptop.dsh.remote('invite')
  await shell(command)
  await online()
  assert.equal((await day.laptop.state()).devices.length, 1)
  assert.equal((await device()).id, id)
  assert.equal(settings(), before)
  assert.deepEqual((await day.workspaces()).items.map(item => item.title), ['First Steps'])
})

/** Set it up over SSH, and answer what ssh asks. Returns the texts of the questions, and how it ended. */
async function setUp(address, answers) {
  const { invitation } = await day.laptop.dsh.remote('setUp', { address })
  const guest = async () => (await day.laptop.state()).guests.find(guest => guest.invitation === invitation)
  const asked = []
  let question
  for (const answer of answers) {
    const last = question?.id
    question = await until('the next question', async () => { const { question } = await guest(); return question?.id === last ? undefined : question })
    asked.push([question.text, question.confirm])
    await day.laptop.dsh.remote('reply', { invitation, question: question.id, text: answer })
  }
  const end = await until('the end of the setup', async () => { const now = await guest(); return (now.device ?? now.error) && now }, 60_000)
  return { ...end, asked }
}

test('SSH sets it up again and keeps everything', async () => {
  const before = settings()
  await assert.rejects(day.laptop.dsh.remote('setUp', { address: '-oProxyCommand=x' }), refuses('dshRemote/ssh-address'))
  const refused = await setUp('me@attic', ['no'])
  assert.deepEqual([refused.name, refused.address, refused.error], ['attic', 'me@attic', 'Host key verification failed.'])
  await day.laptop.dsh.remote('giveUp', { invitation: refused.invitation })
  const locked = await setUp('me@attic', ['yes', 'a', 'b', 'c'])
  assert.equal(locked.error, 'me@attic: Permission denied (password).')
  await day.laptop.dsh.remote('giveUp', { invitation: locked.invitation })

  const { asked, device: added, error } = await setUp('me@attic', ['yes', 'wrong', 'open sesame'])
  assert.equal(error, undefined)
  assert.deepEqual(asked.map(([text, confirm]) => [text.split('\n').at(-1), confirm]), [
    ['Are you sure you want to continue connecting (yes/no/[fingerprint])?', true], ["me@attic's password:", false], ["me@attic's password:", false],
  ])
  await online()
  assert.equal(added, id)
  assert.equal(settings(), before)
  assert.deepEqual((await day.laptop.state()).devices.map(device => device.id), [id])
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('.dsh-remote')), [], 'the download is gone')
  assert.ok(!(await day.laptop.log()).includes('open sesame'))
})

test('an older one gets the version of the main device by itself, once no session works', { skip: OLDER === undefined && 'DSH_REMOTE_OLDER is not set' }, async () => {
  const [installed, ours, version] = [join(home, '.local/bin/dsh-remote'), join(day.lab.plugin, 'bin/dsh-remote'), (await device()).version]
  await rm(installed)
  await copyFile(OLDER, installed)
  await run('/usr/bin/plutil', ['-insert', 'EnvironmentVariables.HOME', '-string', home, join(home, 'Library/LaunchAgents/kozu.dsh-remote.plist')])
  // The main device has nothing to give at first, and says so.
  await rename(ours, `${ours}.away`)
  await program('stop')
  await program('start')
  await until('the reason', async () => (await device()).updateProblem, 40_000)
  await online(40_000)
  assert.notEqual((await device()).version, version)

  const thread = await Thread.create(day.laptop.dsh, (await day.workspaces()).items[0].workspaceId)
  const working = thread.say('RUN sleep 6; echo undisturbed')
  await until('the session to work', async () => (await program('status')).stdout.includes('1 working'))
  await rename(`${ours}.away`, ours)
  await day.laptop.cut()
  assert.match(await working, /undisturbed/)
  thread.close()
  await until('the new version', async () => { const now = await device(); return now.online && now.version === version }, 60_000)
  assert.equal((await device()).id, id)
  assert.deepEqual((await day.workspaces()).items.map(item => item.title), ['First Steps'])
  await until('the end of the update', () => !existsSync(join(home, 'state/child/run/dsh-remote')))
  await ended()
})

test('a terminal of its own can change it, and ends with the service', async () => {
  const terminal = await Terminal.open()
  const earlier = await pid()
  await terminal.run('setup', '--name', 'Attic')
  await until('the new name', async () => { const now = await device(); return now.online && now.name === 'Attic' }, 40_000).catch((error) => { throw new Error(`${error.message}; the terminal says: ${terminal.screen.slice(-800)}`) })
  assert.notEqual(await pid(), earlier)
  await terminal.closed
  assert.match(terminal.screen, /The rest happens without it/)
  await ended()
})

test('a new port cannot put it out of reach', async () => {
  const [earlier, before, port] = [await pid(), settings(), await freePort()]
  const terminal = await Terminal.open()
  const taken = createServer().listen(0, '0.0.0.0')
  await new Promise(resolve => taken.once('listening', resolve))
  await terminal.run('setup', '--port', taken.address().port)
  await terminal.shows(/cannot listen on 0\.0\.0\.0:\d+/)
  taken.close()

  // Whoever has second thoughts stops it, although it runs outside by now.
  await terminal.run('setup', '--port', port)
  const [, spare] = await terminal.shows(/(dshr1-\S+)[\s\S]*press Enter: /)
  await terminal.type('\x03')
  await ended()
  assert.equal(settings(), before)
  assert.equal(await pid(), earlier)

  terminal.screen = ''
  await terminal.run('setup', '--port', port)
  const [, code] = await terminal.shows(/(dshr1-\S+)[\s\S]*press Enter: /)
  assert.notEqual(code, spare)
  await terminal.type('\r')
  await terminal.closed
  await until('the device to leave', async () => !(await device()).online)
  await until('the new port', async () => JSON.parse(settings()).port === port)
  await until('the main device to reach it there', () => day.laptop.dsh.remote('pair', { code }).then(() => true, () => false), 40_000)
  await online()
  assert.deepEqual((await day.laptop.state()).devices.map(device => [device.id, device.name]), [[id, 'Attic']])
  await ended()
})

test('it stops, starts and comes back after a crash', async () => {
  await program('stop')
  assert.equal(await loaded(), undefined)
  await until('the device to leave', async () => !(await device()).online)
  assert.match((await program('status')).stdout, /not running/)
  await program('start')
  await online(40_000)
  const earlier = await pid()
  process.kill(Number(earlier), 'SIGKILL')
  await until('launchd to start it again', async () => { const next = await pid(); return next !== undefined && next !== earlier }, 30_000)
  await online(40_000)
})

test('removing it leaves the projects and nothing else', async () => {
  const { stdout } = await program('uninstall', '--purge')
  assert.match(stdout, /Project folders stay in/)
  assert.equal(await loaded(), undefined)
  assert.deepEqual(await readdir(join(home, 'Developer/DSH')), ['First-Steps'])
  for (const path of ['.local/bin/dsh-remote', 'Library/LaunchAgents/kozu.dsh-remote.plist', 'state/child', 'state/cache']) {
    assert.ok(!existsSync(join(home, path)), `${path} is gone`)
  }
  assert.equal(await running(), '', 'nothing of it runs')
  assert.deepEqual(OWN.filter(existsSync), [], 'nothing is left in the home of the person who runs this')
})
