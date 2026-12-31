// What DSH supplies to the Host half, reduced to what it relies on. Everything on disk is in a temporary folder.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach } from 'node:test'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-squeaky-test-')))
after(() => { rmSync(root, { recursive: true }) })
let homes = 0
/** `full`: there is no space left on the disk. */
const fresh = () => { globalThis.squeakyTest = { home: join(root, `dsh-${++homes}`), full: false, revealed: [], engine: undefined } }
fresh()
afterEach(fresh)

/** A folder of this test. */
export const at = (...parts) => join(squeakyTest.home, ...parts)
export const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  return path
}
export const read = path => JSON.parse(readFileSync(path, 'utf8'))

const modules = {
  '@deepseek-ai/dsh-home-paths': `import { join } from 'node:path'
    export const dshHomePath = (...parts) => join(squeakyTest.home, ...parts)
    export const dshPath = (kind, name) => join(squeakyTest.home, kind, name)`,
  // With the same weak points: a full disk leaves an empty lock, and one of a process that runs is never taken over.
  '@deepseek-ai/dsh-atomic-write': `import { readFile, rm, writeFile } from 'node:fs/promises'
    const put = async (path, text, options) => {
      await writeFile(path, squeakyTest.full ? '' : text, options)
      if (squeakyTest.full) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    export const writeFileAtomic = async (path, text) => {
      if (squeakyTest.full) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
      await writeFile(path, text)
    }
    const runs = (pid) => { try { return process.kill(pid, 0) } catch (error) { return error.code === 'EPERM' } }
    export async function withFileLock(path, work, { waitMs = 2000 } = {}) {
      const lock = path + '.lock'
      for (const end = performance.now() + waitMs; ;) {
        try {
          await put(lock, process.pid + '\\n', { flag: 'wx' })
          break
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          const holder = Number(await readFile(lock, 'utf8').catch(() => ''))
          if (holder > 0 && !runs(holder)) { await rm(lock, { force: true }); continue }
        }
        if (performance.now() >= end) throw Object.assign(new Error('locked'), { code: 'FILE_LOCK_TIMEOUT' })
        await new Promise(resolve => { setImmediate(resolve) })
      }
      try { return await work() } finally { await rm(lock, { force: true }) }
    }`,
  '@deepseek-ai/dsh-native-command': `export const revealNativePath = async (path) => {
    if (path.endsWith('hidden')) throw new Error('the file manager does not answer')
    squeakyTest.revealed.push(path)
  }`,
  '@deepseek-ai/schemastery': `const field = () => {
      const self = { default: (value) => { self.value = value; return self } }
      for (const name of ['volatile', 'min', 'max']) self[name] = () => self
      return self
    }
    export default { object: fields => fields, boolean: field, number: field, string: field, array: field, union: field }`,
}
/** A removal gives the engine some seconds to come back. Here they pass faster. */
const FASTER = 20
const waits = `import { setTimeout as pause } from 'node:timers/promises'
  export const setTimeout = (ms, ...rest) => pause(ms / ${FASTER}, ...rest)`
// Only what lib/index.js itself loads: host-core.test.js tries the real one.
const engine = `export class Core {
  problem = null
  constructor(options) { this.options = options; squeakyTest.core = this }
  stopped = false
  woken = 0
  start() { this.started = true }
  wake() { this.woken++ }
  async stop() { this.stopped = true }
  async request(method, params = {}) {
    if (this.stopped) throw Object.assign(new Error('it has ended'), { code: 'core_unavailable' })
    return squeakyTest.engine.request(method, params)
  }
}`
registerHooks({
  resolve: (name, from, next) => {
    // A test can load a file once more with something behind a question mark.
    const by = from.parentURL?.split('/').at(-1).split('?')[0]
    const source = name === './core.js' && by === 'index.js' ? engine : name === 'node:timers/promises' && by === 'removal.js' ? waits : Object.hasOwn(modules, name) ? modules[name] : undefined
    return source === undefined ? next(name, from) : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})

// A test may replace the clock. These go on with the real one.
const { setTimeout: later } = globalThis
export const pause = ms => new Promise((resolve) => { later(resolve, ms) })
/** Waits for something that happens in its own time. */
export async function until(check) {
  for (const start = performance.now(); ;) {
    try {
      return await check()
    } catch (error) {
      if (performance.now() - start > 5000) throw error
      await pause(5)
    }
  }
}
/** Lets everything happen that is on its way: until nothing reads, writes or waits for its turn any more. */
export async function settle() {
  const start = performance.now()
  for (let quiet = 0; quiet < 10 && performance.now() - start < 1000;) {
    await new Promise((resolve) => { setImmediate(resolve) })
    quiet = process.getActiveResourcesInfo().some(name => /^(FSReq|CloseReq|Immediate)/.test(name)) ? 0 : quiet + 1
  }
}
