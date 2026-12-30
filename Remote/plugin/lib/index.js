// @ts-check
/**
 * The Host half of dsh-remote: projects and threads on other devices become
 * part of this DSH.
 *
 * The connections themselves are kept by a program of their own, see hub.js.
 */
import { accessSync, chmodSync, constants, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import { failed, remoteError } from './failure.js'
import { Federation } from './federation.js'
import { federate, incompatibility } from './gateway.js'
import { Hosted } from './hosted.js'
import { Hub } from './hub.js'
import { Models } from './models.js'
import { Phones } from './phones.js'
import { qr } from './qr.js'
import { serveFiles } from './routes.js'
import { Rules } from './rules.js'
import { Store } from './store.js'
import { pause } from './time.js'

export const name = 'dsh-remote'
export const inject = [
  'agentDefaultModel', 'configEditor', 'connection', 'connection:authentication', 'credentials', 'llm', 'settings',
  'typertGateway', 'webServer',
]

const CHANNEL = '/dsh-remote'
const PROGRAM = fileURLToPath(new URL('../bin/dsh-remote', import.meta.url))
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
/** How long DSH's first requests wait for the devices of the last run. */
const START_MS = 2000
const ANNOUNCE_MS = 50
const PROJECT_MS = 10_000
/** How soon a device hears that the instructions for agents changed. */
const RULES_MS = 30_000
/** More than one can be on its way, while each of them still downloads. */
const GUESTS = 8

/** @param {any} ctx */
export function apply(ctx) {
  const unsupported = incompatibility(ctx.typertGateway)
  if (unsupported !== undefined) {
    const problem = `dsh-remote ${VERSION} does not work with DeepSeek Harness ${APP_IDENTITY.version}: ${unsupported}`
    ctx.logger.warn(problem)
    answer(ctx, { state: () => ({ computer: '', mark: '', version: VERSION, dshVersion: APP_IDENTITY.version, problem, providers: [], guests: [], devices: [], phones: [] }) })
    return
  }

  /**
   * What the user decided per device, and whether our keys are on it.
   * @type {Record<string, { trusted?: boolean, keys?: 'sent' | 'stored' }>}
   */
  let choices = {}
  /** Devices that follow an invitation, newest last. @type {Map<number, import('./hub.js').Guest>} */
  const guests = new Map()
  /** @type {Store | undefined} */
  let store
  let computer = ''
  /** What a device knows this computer by, whatever its name is. */
  let mark = ''

  const log = (/** @type {string} */ text) => {
    ctx.logger.warn(text)
    hub.tell({ op: 'log', text })
  }
  const federation = new Federation({ log, changed: () => { announce() } })
  const phones = new Phones(ctx)
  /** Until DSH listens, there is nothing to tell. */
  const introduce = () => {
    if (ctx.webServer.port === undefined) return
    try {
      hub.tell({ op: 'host', ...phones.host })
    } catch (error) {
      log(`phones cannot connect: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** @type {Hub} */
  const hub = new Hub({
    command: PROGRAM,
    log,
    ready: ({ folder, ...own }) => {
      computer = own.name
      mark = own.mark
      // A new run counts its invitations from the start.
      guests.clear()
      if (store === undefined) {
        store = new Store(folder, log)
        choices = store.load('choices') ?? {}
      }
      // The hub reports its devices right after this, before any waiting request goes on.
      federation.begin(store)
      introduce()
    },
    phones: (known) => {
      phones.update(known)
      announce()
    },
    changed: (device) => {
      federation.update(device)
      models.update(device)
      void rules.update(device)
      announce()
    },
    forgotten: (id) => {
      federation.remove(id)
      models.forget(id)
      rules.forget(id)
      delete choices[id]
      store?.save('choices', choices)
      announce()
    },
    invited: (guest) => {
      guests.delete(guest.invitation)
      guests.set(guest.invitation, guest)
      for (const old of [...guests.keys()].slice(0, -GUESTS)) guests.delete(old)
      announce()
    },
    uninvited: (invitation) => {
      // One that is paired is worth showing until the dialog closes.
      if (guests.get(invitation)?.device !== undefined || !guests.delete(invitation)) return
      announce()
    },
    trouble: () => {
      if (hub.problem !== undefined) federation.begin()
      announce()
    },
    credentials: provider => models.upstream(provider),
  })
  const rules = new Rules(log)
  /** @type {Models} */
  const models = new Models({
    ctx, log, hosted: new Hosted({ ctx, log }),
    notice: (text) => { federation.notice(text) },
    devices: () => hub.devices.values(),
    trusted: id => choices[id]?.trusted === true,
    passes: id => choices[id]?.passes ?? {},
    holding: (id, keys, ends) => {
      const known = { keys: undefined, passes: {}, ...choices[id] }
      const passes = ends === undefined ? known.passes : Object.fromEntries(Object.keys(known.passes).map(provider => [provider, ends[provider] ?? 0]))
      // What is there stays there while something newer is on its way.
      if ((keys === 'sent' && known.keys === 'stored') || isDeepStrictEqual({ ...known, keys, passes }, known)) return
      choices[id] = { ...known, keys, passes }
      store?.save('choices', choices)
      announce()
    },
    changed: () => { announce() },
  })
  federation.created = (device, sessionId, signal) => models.choose(device, sessionId, signal)
  federation.preset = () => ctx.get('agentPresets')?.defaultId
  federation.chosen = (selection) => { models.chosen(selection) }

  // ---- What the UI shows ----

  const state = () => ({
    computer, mark, version: VERSION, dshVersion: APP_IDENTITY.version, problem: hub.problem, providers: models.providers,
    guests: [...guests.values()], phones: phones.state.phones, phoneProblem: phones.state.problem,
    devices: [...hub.devices.values()].map(device => ({
      ...device.info, id: device.id, online: device.online, linked: device.linked, addresses: device.snapshot.addresses,
      problem: device.snapshot.problem, updateProblem: device.snapshot.updateProblem?.message, trusted: choices[device.id]?.trusted === true, keys: choices[device.id]?.keys,
      passes: choices[device.id]?.passes ?? {},
      ...federation.places(device.id),
    })),
  })
  let announced = ''
  /** @type {NodeJS.Timeout | undefined} */
  let announcing
  function announce() {
    announcing ??= setTimeout(() => {
      announcing = undefined
      try {
        const next = state()
        const text = JSON.stringify(next)
        if (text === announced) return
        announced = text
        federation.emit('dshRemote/state', [next])
      } catch (error) {
        log(`cannot describe the devices: ${error instanceof Error ? error.stack : String(error)}`)
      }
    }, ANNOUNCE_MS)
    announcing.unref()
  }

  // ---- What the UI can ask for ----

  const deviceOf = (/** @type {unknown} */ id) => {
    const device = hub.devices.get(String(id))
    if (device === undefined) throw remoteError('dshRemote/unknown-device', 'This device is no longer paired')
    return device
  }
  /** @type {Record<string, (args: any, signal: AbortSignal) => unknown>} */
  const actions = {
    state,
    // Heard only by windows whose event stream runs through here.
    echo: () => { federation.emit('dshRemote/echo', []) },
    pair: async ({ code }) => ({ device: await hub.pair(String(code).trim()) }),
    invite: ({ again }) => hub.request({ op: 'invite', again: again === true }),
    // Over SSH. What happens then is told as a guest's news.
    setUp: ({ address }) => hub.request({ op: 'setUp', address: String(address) }),
    reply: ({ invitation, question, text }) => { hub.tell({ op: 'reply', invitation: Number(invitation), question: Number(question), text: String(text) }) },
    giveUp: ({ invitation }) => hub.request({ op: 'giveUp', invitation: Number(invitation) }),
    forget: ({ device }) => hub.request({ op: 'forget', device: deviceOf(device).id }),
    invitePhone: async () => {
      introduce()
      const invitation = await hub.request({ op: 'invitePhone' })
      // Without a picture, the code can still be sent to the phone.
      return { ...invitation, picture: await qr(invitation.code).catch((error) => { log(`cannot draw a QR code: ${error.message}`) }) }
    },
    uninvitePhone: () => { hub.tell({ op: 'uninvitePhone' }) },
    forgetPhone: ({ phone }) => hub.request({ op: 'forgetPhone', phone: String(phone) }),
    retry: ({ device }) => { hub.tell({ op: 'retry', device: deviceOf(device).id }) },
    // Name and icon belong to the device: every computer it works for shows the same.
    rename: ({ device, name: next }, signal) => deviceOf(device).ask({ op: 'setDevice', name: String(next) }, signal),
    setIcon: ({ device, icon }, signal) => deviceOf(device).ask({ op: 'setDevice', icon: { name: String(icon) } }, signal),
    restartHost: ({ device }, signal) => deviceOf(device).ask({ op: 'restartHost' }, signal),
    trust: ({ device, trusted }) => {
      const { id } = deviceOf(device)
      // Only passes for the providers that the question named: the person agreed to these.
      const lent = models.providers.filter(provider => trusted === true && provider.shared && provider.lends)
      // Whatever the device had is open until it answers to this.
      choices[id] = { trusted: trusted === true, keys: choices[id]?.keys && 'sent', passes: Object.fromEntries(lent.map(provider => [provider.id, 0])) }
      store?.save('choices', choices)
      models.refresh()
      announce()
    },
    createProject: async ({ device: id, name: title, reopen }, signal) => {
      const device = deviceOf(id)
      const avoid = await federation.foldersElsewhere(device.id)
      const { workspaceId } = await device.ask({ op: 'createProject', name: String(title), reopen: reopen === true, avoid }, signal)
      // The UI can open it only once it is in the list.
      const patience = AbortSignal.any([signal, AbortSignal.timeout(PROJECT_MS)])
      while (!federation.places(device.id).workspaceIds.includes(workspaceId)) {
        if (patience.aborted) throw remoteError('dshRemote/failed', `${device.info.name} made the project, but does not list it yet`)
        await pause(50, patience)
      }
      return { workspaceId }
    },
  }
  answer(ctx, actions)
  serveFiles(ctx, federation, log)

  // ---- Start and stop ----

  ctx.effect(() => {
    const release = federate(ctx.typertGateway, federation, ctx.connection.browserPeer, (peer, endpoint) => { phones.check(peer, endpoint) })
    const late = setTimeout(() => { federation.begin() }, START_MS)
    executable(PROGRAM, log)
    hub.start()
    // DSH reads the instructions for every new session again. Devices hear of a change soon.
    const reading = setInterval(() => { for (const device of hub.devices.values()) void rules.update(device) }, RULES_MS)
    reading.unref()
    // Until all plugins run, a provider may be missing that the user has.
    const ready = ctx.get('appReady')
    const started = () => {
      models.start()
      introduce()
    }
    const cancel = ready?.onReady(started)
    if (ready === undefined) started()
    return async () => {
      cancel?.()
      clearInterval(reading)
      clearTimeout(late)
      clearTimeout(announcing)
      release()
      federation.dispose()
      models.stop()
      await hub.stop()
    }
  }, 'dsh-remote: connection to the devices')
}

/**
 * Offer actions to the UI.
 * @param {any} ctx
 * @param {Record<string, (args: any, signal: AbortSignal) => unknown>} actions
 */
function answer(ctx, actions) {
  ctx.connection.rpc.handle(CHANNEL, async (/** @type {string} */ method, /** @type {any} */ args, /** @type {AbortSignal} */ signal, /** @type {any} */ peer) => {
    try {
      if (peer.principal.kind !== 'owner') throw remoteError('dshRemote/forbidden', 'Only the owner of this DeepSeek Harness can manage devices')
      const action = Object.hasOwn(actions, method) ? actions[method] : undefined
      if (action === undefined) throw remoteError('dshRemote/unknown-action', `There is no action ${method}`)
      return { ok: true, value: await action(args ?? {}, signal) ?? null }
    } catch (error) {
      return failed(error)
    }
  })
}

/**
 * Some ways to install a package drop the permission to run its programs.
 * @param {string} path
 * @param {(message: string) => void} log
 */
function executable(path, log) {
  try {
    accessSync(path, constants.X_OK)
  } catch {
    try {
      chmodSync(path, 0o755)
    } catch (error) {
      log(`cannot make ${path} executable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
