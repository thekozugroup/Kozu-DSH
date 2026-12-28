/**
 * A real Linux computer as a device, from SSH to its removal. It must not have
 * dsh-remote yet, has to let this Mac in without a password, and is allowed to
 * download DSH.
 *
 *   DSH_REMOTE_LINUX        its SSH address. Without it nothing here runs
 *   DSH_REMOTE_LINUX_OLDER  the program for it with a lower version number
 *
 * DSH_REMOTE_PROGRAM has to be the one in `plugin/bin`, next to those for Linux.
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'
import { Day } from './day.mjs'
import { sleep, until } from './lab.mjs'
import { Thread } from './thread.mjs'

const ADDRESS = process.env.DSH_REMOTE_LINUX
const OLDER = process.env.DSH_REMOTE_LINUX_OLDER
const PROGRAM = '~/.local/bin/dsh-remote'
const options = { skip: ADDRESS === undefined && 'DSH_REMOTE_LINUX is not set' }
const run = promisify(execFile)

/** @type {Day} */
let day
let id
let login
/** Run a command on the device. */
const there = async (command, options = []) => (await run('ssh', [...options, ...ADDRESS.split(' '), command])).stdout.trim()
/** Leaves the question whether to trust the device to the first test. */
const UNSEEN = ['UserKnownHostsFile=/dev/null', 'StrictHostKeyChecking=no'].flatMap(option => ['-o', option])
const service = property => there(`systemctl --user show --property=${property} --value dsh-remote`)
const device = async () => (await day.laptop.state()).devices[0]
const online = (what = 'the device', wanted = () => true) => until(what, async () => { const now = await device(); return now.online && wanted(now) }, 90_000)

before(async () => {
  if (options.skip) return
  assert.equal(await there(`ls ${PROGRAM} 2>/dev/null || true`, UNSEEN), '', 'dsh-remote is installed there, and this test would replace it')
  day = await Day.begin({ device: false, variables: { PATH: process.env.PATH } })
})
after(() => { login?.kill(); return day?.end() })

test('a setup that is cancelled ends there too', options, async () => {
  const { invitation } = await day.laptop.dsh.remote('setUp', { address: ADDRESS })
  const guest = async () => (await day.laptop.state()).guests.find(guest => guest.invitation === invitation)
  const question = await until('the question', async () => (await guest()).question)
  await day.laptop.dsh.remote('reply', { invitation, question: question.id, text: 'yes' })
  await until('a download', async () => (await guest()).step?.startsWith('Downloading'))
  await day.laptop.dsh.remote('giveUp', { invitation })
  // It ends after the step that it was at.
  await until('the end there', async () => await there('pgrep -u "$(id -u)" dsh-remote || true') === '', 240_000)
  assert.equal(await there(`ls -d ${PROGRAM} ~/.dsh-remote.* ~/.local/state/dsh-remote/child/runtime* 2>/dev/null || true`), '')
})

test('SSH sets it up', options, async (context) => {
  const { device: added, error } = await day.setUp(ADDRESS, ['yes'], 900_000)
  assert.equal(error, undefined)
  await online()
  id = added
  const { platform, arch, advice = [], ...now } = await device()
  assert.equal(now.id, id)
  assert.equal(platform, 'linux')
  context.diagnostic(`${arch}; ${advice.join(' ') || 'nothing is missing'}`)
  assert.equal(await there('ls -d ~/.dsh-remote.* 2>/dev/null || true'), '', 'the download is gone')
  // Some accounts need an administrator so that a service outlives their logins.
  if (advice.some(line => line.includes('linger'))) login = spawn('ssh', [...ADDRESS.split(' '), 'cat'], { stdio: ['pipe', 'ignore', 'inherit'] })
  // It says no when something is wrong, and the page has to say the same.
  const doctor = await there(`${PROGRAM} doctor || true`)
  assert.equal(doctor.split('\n').filter(line => line.startsWith('PROBLEM')).length, advice.length, doctor)
})

test('a project works there, and only in its folder', options, async () => {
  const thread = await Thread.create(day.laptop.dsh, await day.project(id, 'First Steps'))
  const home = await there('echo ~')
  assert.match(await thread.say('RUN pwd; ulimit -n; uname', 60_000), new RegExp(`${home}/Developer/DSH/First-Steps\\n\\d{5,}\\nLinux`))
  await thread.say('RUN echo in > here.txt; echo out > ~/.outside')
  assert.equal(await there('cat ~/Developer/DSH/First-Steps/here.txt; cat ~/.outside 2>/dev/null || true'), 'in')
  thread.close()
})

test('cleaning takes the downloads of threads and spares their scratch work', options, async () => {
  const [downloads, scratch] = ['npm/x', 'scratch/First-Steps-x'].map(folder => `~/.cache/dsh-remote/${folder}`)
  await there(`mkdir -p ${downloads} ${scratch}; ${PROGRAM} clean --apply`)
  assert.match(await there(`ls -d ${downloads} ${scratch} 2>/dev/null || true`), /^\S*\/scratch\/First-Steps-x$/)
})

test('it goes on while nobody is logged in', options, async (context) => {
  if (login !== undefined) return context.skip('an administrator has to allow that there')
  const earlier = await service('MainPID')
  // systemd ends the services of an account 10 seconds after its last login.
  await sleep(20_000)
  assert.ok((await device()).online)
  assert.equal(await service('MainPID'), earlier)
})

test('the command for a terminal sets it up again and keeps everything', options, async () => {
  const { command } = await day.laptop.dsh.remote('invite')
  assert.match(await there(command), /Ready\./)
  await online()
  assert.deepEqual((await day.laptop.state()).devices.map(device => device.id), [id])
  assert.deepEqual((await day.workspaces()).items.map(item => item.title), ['First Steps'])
})

test('an older one gets the version of the main device by itself', { skip: options.skip || (OLDER === undefined && 'DSH_REMOTE_LINUX_OLDER is not set') }, async () => {
  const { version } = await device()
  const copy = spawn('ssh', [...ADDRESS.split(' '), `rm ${PROGRAM}; cat > ${PROGRAM}; chmod 755 ${PROGRAM}; ${PROGRAM} --version; systemctl --user restart dsh-remote`], { stdio: ['pipe', 'pipe', 'inherit'] })
  createReadStream(OLDER).pipe(copy.stdin)
  const [[said]] = await Promise.all([once(copy.stdout, 'data'), once(copy, 'close')])
  assert.ok(!String(said).includes(version))
  await online('the old version', now => now.version !== version)
  await online('the new version', now => now.version === version)
  assert.equal(await there(`${PROGRAM} --version`), `dsh-remote ${version}`)
  assert.equal((await device()).id, id)
})

test('it stops, starts and comes back after a crash', options, async () => {
  await there(`${PROGRAM} stop`)
  await until('the device to leave', async () => !(await device()).online)
  await there(`${PROGRAM} start`)
  await online()
  const earlier = await service('MainPID')
  await there(`kill -9 ${earlier}`)
  await until('another one', async () => !['0', earlier].includes(await service('MainPID')))
  await online()
})

test('removing it leaves the projects and nothing else', options, async () => {
  assert.match(await there(`${PROGRAM} uninstall --purge`), /Project folders stay in/)
  assert.equal(await there(`ls -d ${PROGRAM} ~/.config/systemd/user/dsh-remote.service ~/.local/state/dsh-remote ~/.cache/dsh-remote 2>/dev/null || true`), '')
  assert.equal(await there('ls ~/Developer/DSH; pgrep -u "$(id -u)" dsh-remote || true'), 'First-Steps')
})
