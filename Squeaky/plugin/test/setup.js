// What DSH supplies to the Host half, reduced to what it relies on. Everything on disk is in a temporary folder.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach } from 'node:test'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-squeaky-test-')))
after(() => { rmSync(root, { recursive: true }) })
let homes = 0
const fresh = () => { globalThis.squeakyTest = { home: join(root, `dsh-${++homes}`), locks: new Set(), revealed: [], engine: undefined } }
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
  '@deepseek-ai/dsh-atomic-write': `import { writeFile } from 'node:fs/promises'
    export const writeFileAtomic = (path, text) => writeFile(path, text)
    export async function withFileLock(path, work, { waitMs = 1000 } = {}) {
      for (const end = Date.now() + waitMs; squeakyTest.locks.has(path);) {
        if (Date.now() >= end) throw Object.assign(new Error('locked'), { code: 'FILE_LOCK_TIMEOUT' })
        await new Promise(resolve => { setImmediate(resolve) })
      }
      squeakyTest.locks.add(path)
      try { return await work() } finally { squeakyTest.locks.delete(path) }
    }`,
  '@deepseek-ai/dsh-native-command': 'export const revealNativePath = async (path) => { squeakyTest.revealed.push(path) }',
  '@deepseek-ai/schemastery': `const field = () => {
      const self = { default: (value) => { self.value = value; return self } }
      for (const name of ['volatile', 'min', 'max']) self[name] = () => self
      return self
    }
    export default { object: fields => fields, boolean: field, number: field, string: field, array: field, union: field }`,
}
// Only what lib/index.js itself loads: host-core.test.js tries the real one.
const engine = `export class Core {
  problem = null
  constructor(options) { this.options = options; squeakyTest.core = this }
  start() { this.started = true }
  async stop() { this.stopped = true }
  request(method, params = {}) { return squeakyTest.engine.request(method, params) }
}`
registerHooks({
  resolve: (name, from, next) => {
    const source = name === './core.js' && from.parentURL?.endsWith('/lib/index.js') ? engine : Object.hasOwn(modules, name) ? modules[name] : undefined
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
/** Lets things happen that should not. */
export const settle = () => pause(40)
