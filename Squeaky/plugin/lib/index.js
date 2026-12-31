// @ts-check
/**
 * The Host half of Squeaky: it starts the engine, knows which projects are
 * backed up, keeps temporary files of threads temporary, cleans up at regular
 * times, and answers the page.
 */
import { relative } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dshHomePath, dshPath } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import { Checks } from './checks.js'
import { Cleanup } from './cleanup.js'
import { Core } from './core.js'
import { failed, messageOf, squeakyError } from './failure.js'
import { hash, holds, Projects } from './projects.js'
import { Removal } from './removal.js'
import { scratchFolder, ThreadFolders } from './scratch.js'

export const name = 'dsh-squeaky'

const CHANNEL = '/squeaky'
/** A Mac runs the one for both of its kinds of processor. */
const PROGRAM = process.platform === 'darwin' ? 'dsh-squeaky' : `dsh-squeaky-linux-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`
/** The last command of a turn may still be writing. */
const SETTLED_MS = 1500

const days = () => z.number().min(0).max(3650).default(30).volatile()
/** Everything that removes something is off until somebody turns it on. */
export const Config = z.object({
  scrubMode: z.boolean().default(false).volatile(),
  ownNames: z.array(z.string()).default([]).volatile(),
  scratch: z.boolean().default(true).volatile(),
  scripts: z.boolean().default(false).volatile(),
  cleanup: z.union(['off', 'daily', 'weekly', 'monthly']).default('off').volatile(),
  threadsAfter: days(),
  projectsAfter: days(),
  cachesAfter: days(),
})

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const folder = dshPath('data', 'squeaky')
  const log = (/** @type {string} */ text) => { ctx.logger.warn(text) }
  /** @returns {import('../client/types.ts').Settings} */
  const settings = () => /** @type {any} */ (Object.fromEntries(Object.entries(config).map(([key, field]) => [key, field.get()])))

  // The page is Squeaky's own. DSH would make one from the fields above.
  ctx.inject(['settings'], (/** @type {any} */ scope) => { scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber)) })

  /** @type {(paths: string[]) => void} */
  let updated = () => {}
  ctx.on('loader/volatile-update', (/** @type {string[][]} */ paths) => { updated(paths.map(([key]) => key ?? '')) })

  // Some DSH have no projects.
  ctx.inject(['agents', 'sessionController', 'sessions', 'workspaceRegistry'], (/** @type {any} */ scope) => {
    const base = scratchFolder()
    const core = new Core({
      command: process.env.SQUEAKY_CORE_PROGRAM ?? fileURLToPath(new URL(`../bin/${PROGRAM}`, import.meta.url)),
      places: { SQUEAKY_WORK_DIR: dshPath('cache', 'squeaky'), SQUEAKY_SCRATCH_DIR: base },
      log,
    })
    const projects = new Projects(scope, folder)
    const about = async (/** @type {string} */ path) => ({
      path, own: settings().ownNames, projects: (await projects.known()).folders.map(folder => folder.path), dsh: dshHomePath(),
    })
    const checks = new Checks({ core, folder, about })
    const removal = new Removal(scope, { core, projects, checks, folder, about, log })
    /** @type {ThreadFolders | undefined} */
    let threadFolders
    const cleanup = new Cleanup(scope, { core, projects, checks, removal, scratch: () => threadFolders, settings, folder, log })

    const look = async () => {
      await removal.returned()
      if (!settings().scrubMode) return
      await checks.ready
      const { folders } = await projects.known()
      checks.look(folders.map(({ path }) => path).filter(path => !removal.busy.has(path)))
    }
    const quietly = (/** @type {() => Promise<unknown>} */ work) => { work().catch((error) => { log(messageOf(error)) }) }

    scope.effect(() => {
      core.start()
      return async () => {
        cleanup.stop()
        threadFolders?.close()
        await checks.close()
        await core.stop()
      }
    }, 'dsh-squeaky: engine')

    // What a thread did may have changed whether its project is backed up.
    /** @type {Map<string, NodeJS.Timeout>} */
    const settling = new Map()
    scope.effect(() => () => { for (const timer of settling.values()) clearTimeout(timer) }, 'dsh-squeaky: turns')
    scope.on('api-session/status', (/** @type {string} */ id, /** @type {boolean} */ running) => {
      clearTimeout(settling.get(id))
      settling.delete(id)
      if (running || !settings().scrubMode) return
      const timer = setTimeout(() => {
        settling.delete(id)
        quietly(async () => {
          const { folders } = await projects.known()
          const worked = folders.find(folder => folder.threads.some(thread => thread.id === id))
          if (worked !== undefined && !removal.busy.has(worked.path)) await checks.check([worked.path], { quick: true })
        })
      }, SETTLED_MS)
      timer.unref()
      settling.set(id, timer)
    })

    updated = (keys) => {
      if (settings().scrubMode && (keys.includes('scrubMode') || keys.includes('ownNames'))) {
        quietly(async () => {
          // A name that somebody added makes a file private, or no longer.
          if (keys.includes('ownNames')) await checks.check((await projects.known()).folders.map(({ path }) => path), { quick: true })
          else await look()
        })
      }
    }

    const begin = () => {
      quietly(() => removal.recover())
      cleanup.start()
      quietly(look)
    }
    const ready = ctx.get('appReady')
    if (ready === undefined) begin()
    else scope.effect(() => ready.onReady(begin), 'dsh-squeaky: start')

    // DSH without its usual tools has no threads that write files.
    scope.inject(['sandboxPolicy', 'shellEnv', 'systemPrompt'], (/** @type {any} */ inner) => {
      const folders = new ThreadFolders(inner, {
        core, base, folder, log,
        on: () => settings().scratch,
        leaving: async (_, made) => {
          if (!settings().scripts) return
          for (const { path } of (await projects.known()).folders) {
            const names = made.filter(file => holds(path, file)).map(file => relative(path, file))
            if (names.length > 0) await core.request('discard', { ...await about(path), names })
          }
        },
      })
      threadFolders = folders
      // These run inside the queue of DSH's registry, so nothing here may wait for it.
      inner.on('workspace/session-archived', (/** @type {{ sessionId: string }} */ { sessionId }) => { folders.leave(sessionId) })
      inner.on('workspace/session-unarchiving', (/** @type {{ sessionId: string }} */ { sessionId }) => { folders.stay(sessionId) })
      inner.on('workspace/session-deleted', (/** @type {{ sessionIds: string[] }} */ { sessionIds }) => { for (const id of sessionIds) folders.leave(id, 0) })
      quietly(async () => { await folders.sweep((await projects.known()).threads.values()) })
    })

    /** @returns {Promise<Omit<import('../client/types.ts').View, 'revision'>>} */
    const view = async () => {
      await checks.ready
      const { folders, elsewhere } = await projects.known()
      checks.keep(new Set(folders.map(({ path }) => path)))
      const [removed, state, temporary, git] = await Promise.all([
        removal.shown(), cleanup.state(),
        threadFolders?.usage().catch(() => undefined),
        core.request('about').then(({ git }) => git, () => true),
      ])
      return {
        mac: process.platform === 'darwin',
        home: homedir(),
        git,
        stopped: core.problem,
        projects: folders.map(({ id, title, path, uses, threads, usedAt, archivedAt }) => {
          const { answers: _, measuredAt: __, ...report } = checks.report(path) ?? {}
          return {
            id, title, path, usedAt, archivedAt,
            uses: uses.map(({ id, title }) => ({ id, title })),
            threads: threads.filter(thread => thread.archivedAt === null).map(thread => thread.id),
            report: 'path' in report ? /** @type {any} */ (report) : null,
            doing: removal.busy.get(path) ?? checks.doing(path),
            problem: checks.problem(path) ?? null,
          }
        }),
        elsewhere,
        checking: checks.progress,
        temporary: temporary ?? { threads: 0, bytes: 0 },
        removed,
        cleanup: state,
      }
    }

    const folderOf = async (/** @type {string} */ id) => {
      const found = await projects.folder(id)
      if (found === undefined) throw squeakyError('missing', 'This project is not in the list any more')
      return found
    }
    const reveal = async (/** @type {string} */ path) => {
      const { revealNativePath } = await import('@deepseek-ai/dsh-native-command')
      await revealNativePath(path, AbortSignal.timeout(10_000))
    }
    const revealRemoved = async (/** @type {string} */ id) => {
      const entry = (await removal.removed()).find(entry => entry.id === id)
      if (entry?.trash == null) throw squeakyError('missing', 'It is not known where in the Trash it is')
      await reveal(entry.trash)
    }

    /** What the page may ask for. @type {Record<string, (params: any) => Promise<unknown>>} */
    const actions = {
      view: async ({ seen, looking }) => {
        if (looking === true) quietly(look)
        const now = await view()
        const revision = hash(JSON.stringify(now), 16)
        return revision === seen ? { revision } : { revision, ...now }
      },
      check: async ({ ids }) => {
        const { folders } = await projects.known()
        const chosen = folders.filter(folder => (ids === undefined || texts(ids).includes(folder.id)) && !removal.busy.has(folder.path))
        // The page sees how far this is.
        quietly(() => checks.check(chosen.map(({ path }) => path), { ask: true }))
      },
      remove: ({ items }) => removal.remove(records(items).map(({ id, seen }) => ({ id: text(id), seen: text(seen) }))),
      restore: async ({ ids }) => {
        const outcome = await removal.restore(texts(ids))
        const refused = outcome.failed.find(({ code }) => code === 'refused')
        if (refused !== undefined) await revealRemoved(refused.id).catch(() => {})
        quietly(look)
        return outcome
      },
      dismiss: ({ id }) => removal.dismiss(text(id)),
      clear: ({ id, names }) => removal.tidy(text(id), 'clear', names === undefined ? undefined : texts(names)),
      discard: ({ id, names }) => removal.tidy(text(id), 'discard', texts(names)),
      reveal: async ({ id }) => reveal((await folderOf(text(id))).path),
      'reveal.removed': ({ id }) => revealRemoved(text(id)),
      'temporary.clear': async () => {
        const { threads } = await projects.known()
        return await threadFolders?.sweep(threads.values(), true) ?? { count: 0, bytes: 0 }
      },
      'cleanup.preview': () => cleanup.preview(),
      'cleanup.use': ({ ticket }) => cleanup.use(text(ticket)),
    }
    scope.inject(['connection', 'webServer'], (/** @type {any} */ inner) => {
      inner.connection.rpc.handle(CHANNEL, async (/** @type {string} */ method, /** @type {any} */ params, /** @type {AbortSignal} */ _signal, /** @type {any} */ peer) => {
        try {
          if (peer.principal.kind !== 'owner') throw squeakyError('denied', 'Only the owner of this DeepSeek Harness can clean up here')
          const action = Object.hasOwn(actions, method) ? actions[method] : undefined
          if (action === undefined) throw squeakyError('invalid', `There is no method ${method}`)
          return { ok: true, value: await action(params ?? {}) ?? null }
        } catch (error) {
          return failed(error)
        }
      })
    })
  })
}

/** @param {unknown} value @returns {string} */
function text(value) {
  if (typeof value !== 'string') throw squeakyError('invalid', 'A text is missing')
  return value
}

/** @param {unknown} value @returns {string[]} */
function texts(value) {
  if (!Array.isArray(value)) throw squeakyError('invalid', 'A list is missing')
  return value.map(text)
}

/** @param {unknown} value @returns {any[]} */
function records(value) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'object' || item === null)) throw squeakyError('invalid', 'A list is missing')
  return value
}
