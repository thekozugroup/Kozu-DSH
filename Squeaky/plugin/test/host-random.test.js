// Whatever Squeaky relies on fails now and then, while a person and DSH do one thing after the other. Then DSH is
// started again. The order is random, but the same each time. To try others: SEEDS=100-200 node --test host-random.test.js
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { at, pause, read, until, write } from './setup.js'
import { Dsh, refusal, report } from './fakes.js'
const { apply, Config } = await import('../lib/index.js')

const NAMES = ['a', 'b', 'c', 'd', 'e', 'f']
const THREADS = NAMES.flatMap(name => [`${name}0`, `${name}1`])
const DAY = 86_400_000
const FAULTS = [
  new Error('odd'), refusal('internal', 'odd'), refusal('core_unavailable'), Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError' }),
  Object.assign(new Error('active'), { name: 'WorkspaceActiveSessionsError' }), 'a text', undefined, null,
]

function setup(seed) {
  let state = seed * 7919 + 1
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
  const pick = list => list[Math.floor(random() * list.length)]
  let faults = 0.15
  const sometimes = work => async (...args) => {
    if (random() < 0.4) await pause(random() * 6)
    if (random() < faults) throw pick(FAULTS)
    return work(...args)
  }
  const channels = {}
  const chosen = { ...Object.fromEntries(Object.entries(Config).map(([key, { value }]) => [key, value])), scrubMode: true, scripts: true, cleanup: 'daily', threadsAfter: 1, projectsAfter: 1, cachesAfter: 1 }
  const dsh = new Dsh({
    connection: { rpc: { handle: (channel, handler) => { channels[channel] = handler } } }, webServer: {}, settings: { configure: () => () => {} },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }), registerWritableRoot: () => { if (random() < faults) throw new Error('odd'); return () => {} } },
    shellEnv: { register() {} }, systemPrompt: { context() {}, getContextOrder: () => 1 },
  })
  for (const name of NAMES) {
    mkdirSync(at('work', name), { recursive: true })
    dsh.project(name, at('work', name))
  }
  for (const id of THREADS) dsh.thread(id, at('work', id[0]), { archived: random() < 0.6 })
  write(at('data', 'squeaky', 'archived.json'), { threads: Object.fromEntries(THREADS.map(id => [id, Date.now() - 5 * DAY])) })

  const { engine, workspaceRegistry: registry } = dsh
  const { deleteSession } = registry
  /** What was moved to the Trash. One that the test damaged and nobody has written since is as good as none. */
  const removed = () => {
    try {
      return read(at('data', 'squeaky', 'removed.json')).filter(entry => entry !== null)
    } catch {
      return []
    }
  }
  const wrong = []
  for (const name of ['create', 'delete', 'archiveSession', 'unarchiveSession', 'archiveAllSessions']) registry[name] = sometimes(registry[name])
  const deletes = sometimes(deleteSession)
  registry.deleteSession = async (id) => {
    if (!dsh.archived.includes(id)) wrong.push(`${id} was deleted, and it was not archived`)
    if (removed().some(({ done, title }) => done && title === id[0] && !existsSync(at('work', title)))) wrong.push(`${id} was deleted, and its project is in the Trash`)
    return deletes(id)
  }
  registry.environments.setResources = sometimes(registry.environments.setResources)
  dsh.sessionController.list = sometimes(dsh.sessionController.list)
  dsh.services.schedule.catalog = sometimes(dsh.services.schedule.catalog)
  const inTrash = path => at('trash', path.split('/').at(-1))
  mkdirSync(at('trash'))
  engine.answers.remove = ({ path }) => { renameSync(path, inTrash(path)); return { trash: inTrash(path), inode: null, freed: 5, trashed: 100, at: 77, report: report(path) } }
  engine.answers.restore = ({ from, to }) => { renameSync(from, to); return null }
  engine.request = sometimes(engine.request.bind(engine))

  const pending = new Set()
  return {
    dsh, random, pick, chosen, removed, wrong, pending,
    start: () => { apply(dsh.ctx, Object.fromEntries(Object.keys(chosen).map(key => [key, { get: () => chosen[key] }]))) },
    heal: () => { faults = 0; squeakyTest.full = false },
    call: (method, params = {}) => {
      const answer = channels['/squeaky'](method, params, new AbortController().signal, { principal: { kind: 'owner' } })
      pending.add(answer)
      void answer.finally(() => pending.delete(answer))
      return answer
    },
  }
}

const [from, to] = (process.env.SEEDS ?? '1-6').split('-').map(Number)
for (let seed = from; seed <= to; seed++) {
  test(`whatever fails, no project is lost, and nobody waits for ever (${seed})`, async () => {
    const { dsh, random, pick, chosen, removed, wrong, pending, start, heal, call } = setup(seed)
    const { workspaceRegistry: registry } = dsh
    start()
    let seen = { projects: [], removed: [] }
    /** Projects that Squeaky no longer knows about, because somebody or a damaged file said so. */
    const forgotten = new Set()
    const session = id => ({ agent: { session: { header: { id, cwd: at('work', 'a') } } } })
    const does = {
      view: async () => { const { ok, value } = await call('view', { looking: random() < 0.5, open: random() < 0.5 }); if (ok) seen = value },
      check: ({ id }) => { void call('check', { ids: [id] }) },
      remove: () => { void call('remove', { items: seen.projects.filter(() => random() < 0.4).map(({ id, report }) => ({ id, seen: report?.seen ?? 'x' })) }) },
      restore: () => { void call('restore', { ids: seen.removed.map(({ id }) => id) }) },
      dismiss: () => { const entry = pick(seen.removed); if (entry !== undefined && random() < 0.3) { forgotten.add(entry.title); void call('dismiss', { id: entry.id }) } },
      tidy: ({ id }) => { void call(pick(['clear', 'discard']), { id, names: ['tmp.py'] }) },
      caches: () => { void call('caches.clear', { ids: seen.projects.map(({ id }) => id) }) },
      cleanUp: async () => { const { ok, value } = await call('cleanup.preview'); if (ok) void call('cleanup.use', { ticket: value.ticket }) },
      temporary: () => { void call('temporary.clear') },
      archive: ({ thread }) => { void registry.archiveSession(thread).catch(() => {}) },
      unarchive: ({ thread }) => { void registry.unarchiveSession(thread).catch(() => {}) },
      turn: ({ thread }) => { for (const running of [true, false]) dsh.emit('api-session/status', thread, running) },
      work: async ({ thread }) => {
        await Promise.all(dsh.emit('agent/created', session(thread)))
        const call = { name: 'write', ...session(thread) }
        for (const result of dsh.emit('tools/pre-execute', call, async () => 'went on')) assert.equal(await result, 'went on')
        dsh.emit('tools/result', call, pick([null, {}, { value: { path: at('work', 'a', 'x.py'), operation: 'create' } }]))
      },
      damage: () => {
        const name = pick(['removed', 'reports', 'archived', 'cleanup', 'files', 'moved'])
        if (random() < 0.8) return
        if (name === 'removed') for (const title of NAMES) forgotten.add(title)
        writeFileSync(at('data', 'squeaky', `${name}.json`), pick(['', '{', 'null', '[]', '{}', '[null]', '5']))
      },
      disk: () => { squeakyTest.full = random() < 0.3 },
      set: () => { Object.assign(chosen, { cleanup: pick(['off', 'daily']), scrubMode: random() < 0.8 }); dsh.emit('loader/volatile-update', [['scrubMode'], ['cleanup']]) },
    }
    for (let step = 0; step < 90; step++) {
      await does[pick([...Object.keys(does), 'view', 'remove'])]({ id: pick(seen.projects)?.id ?? 'x', thread: pick(THREADS) })
      if (random() < 0.3) await pause(random() * 10)
    }
    // Some of it is still going on when DSH is closed.
    if (random() < 0.5) await until(() => { assert.equal(pending.size, 0) })
    await dsh.close()
    heal()
    await until(() => { assert.equal(pending.size, 0) })

    start()
    await until(async () => {
      const { ok, value, error } = await call('view')
      const known = removed()
      const gone = NAMES.filter(name => !existsSync(at('work', name)))
      assert.deepEqual({
        ok, error, running: value?.cleanup.running, doing: value?.projects.filter(({ doing }) => doing !== null),
        halfway: known.filter(({ done }) => !done).map(({ title }) => title),
        unknown: gone.filter(name => !forgotten.has(name) && !known.some(entry => entry.title === name)),
        listed: gone.filter(name => !forgotten.has(name) && dsh.titles.includes(name)),
      }, { ok: true, error: undefined, running: false, doing: [], halfway: [], unknown: [], listed: [] })
    })
    await dsh.dispose()
    assert.deepEqual(wrong, [])
  })
}
