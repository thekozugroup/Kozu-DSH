// Moving a login from opencodex to Quota. This is the only file that reads a refresh token opencodex keeps.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { quotaError } from '../lib/failure.js'
import type { Account, Credentials, Io } from './io'
import { asRecord, type Followed, type Logins, opencodexHome, recordKey } from './logins'
import { hash } from './providers'

const SERVICE = 'com.opencodex.proxy'
// The page shows these as they are.
const RUNNING = 'opencodex is running. Stop it first.'
const RETURNS = 'opencodex is set to start by itself. Run “ocx service uninstall” first.'
/** What starts opencodex again after it was stopped. Each goes away with its own command only. */
const starters = (io: Io) => [
  [join(io.home, `Library/LaunchAgents/${SERVICE}.plist`), RETURNS],
  [join(io.home, 'Library/LaunchAgents/OpenCodex.plist'), 'The OpenCodex app is set to open at login. Turn that off in the app first.'],
  [join(opencodexHome(io), 'codex-shim.json'), 'opencodex starts whenever you run “codex”. Run “ocx codex-shim uninstall” first.'],
] as const
const UNSURE = 'Quota cannot tell whether opencodex has stopped.'

/** null only when opencodex has certainly stopped and nothing will start it again by itself. Otherwise why not. */
export async function opencodexRunning(io: Io): Promise<string | null> {
  for (const [file, reason] of starters(io)) {
    try {
      lstatSync(file)
      return reason
    } catch (error: any) {
      if (error?.code !== 'ENOENT') return UNSURE
    }
  }
  const files: Record<string, any> = {}
  for (const name of ['ocx.pid', 'runtime-port.json', 'config.json']) {
    try {
      files[name] = JSON.parse(readFileSync(join(opencodexHome(io), name), 'utf8'))
    } catch (error: any) {
      if (error?.code !== 'ENOENT') return UNSURE
    }
  }
  const pids = [files['ocx.pid'], files['runtime-port.json']?.pid].filter(pid => pid !== undefined).map(String)
  const processes = await io.exec('/bin/ps', ['-axo', 'pid=,command='])
  if (processes.code !== 0 || processes.stdout.trim() === '') return UNSURE
  for (const line of processes.stdout.split('\n')) {
    const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? []
    if (command === undefined) continue
    // A pid file can be older than the process that has the number now.
    if (/(opencodex\S*\/cli\/index\.\w+|\bocx(\.\w+)?)\s+start\b|opencodex-desktop/.test(command) || (pids.includes(pid!) && /opencodex|\bocx\b/i.test(command))) return RUNNING
  }
  for (const domain of ['gui', 'user']) {
    const { code } = await io.exec('/bin/launchctl', ['print', `${domain}/${process.getuid!()}/${SERVICE}`])
    if (code === 0) return RETURNS
    if (code !== 113) return UNSURE // 113: there is no such service
  }
  const ports = new Set([files['runtime-port.json']?.port, files['config.json']?.port ?? 10100].filter(port => port !== undefined))
  for (const port of ports) {
    try {
      const answer = await io.fetch(`http://127.0.0.1:${port}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(2_000) })
      const { service } = await answer.json().catch(() => ({})) as { service?: unknown }
      return service === 'opencodex' ? RUNNING : UNSURE
    } catch (error: any) {
      if (error?.cause?.code !== 'ECONNREFUSED') return UNSURE
    }
  }
  return null
}

/** Makes Quota the one that renews this login. Nothing is renewed yet, and opencodex's files stay as they are. */
export async function move(io: Io, credentials: Credentials, logins: Logins, { id, name }: Account, stillThere: () => boolean) {
  // The record is the whole move: before it is written the login is followed, afterwards it is Quota's.
  await credentials.modifyRecord(recordKey(id), async (current) => {
    if (current !== undefined) return undefined // another Quota got here first
    await mustBeStopped(io)
    const held = logins.followed('opencodex').get(id)
    if (held === undefined || held.borrowed) throw quotaError('invalid', `opencodex has no login of its own for ${name}. Sign in through Quota.`)
    const refresh = takeRefreshToken(held)
    // opencodex may have started, and renewed, while the file was read.
    await mustBeStopped(io)
    if (!stillThere()) throw quotaError('invalid', 'Quota has no such account.')
    return asRecord({ access: held.access, refresh, expires: held.expires, renewedAt: 0, moved: hash(held.access) })
  })
}

async function mustBeStopped(io: Io) {
  const running = await opencodexRunning(io)
  if (running !== null) throw quotaError('owner_running', running)
}

function takeRefreshToken({ at, access }: Followed): string {
  let login: any
  try {
    login = at.path.reduce((value, key) => value?.[key], JSON.parse(readFileSync(at.file, 'utf8')))
  } catch { /* the same answer as below */ }
  const refresh = login?.refreshToken ?? login?.refresh
  if ((login?.accessToken ?? login?.access) !== access || typeof refresh !== 'string' || refresh === '') {
    throw quotaError('upstream_failed', 'The login in opencodex could not be read. Try again.')
  }
  return refresh
}
