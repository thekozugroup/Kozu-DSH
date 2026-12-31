// The engine's thread, the counts, the page's channel and the rules, in a real DeepSeek Harness (see dsh.js).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { calls, folder, missing, plain, says, start } from './dsh.js'
import { items, serverLog } from './samples.js'

const { Engine } = await import('../lib/engine.js')
const { Savings } = missing ? {} : await import('../lib/savings.js')
const { SHORT_ANSWERS, LESS_CODE } = await import('../lib/rules.js')

const LOG = serverLog(700)
const script = (name, source) => { const file = join(folder, `${name}.js`); writeFileSync(file, source); return new URL(`file://${file}`) }
const job = { shorten: LOG, command: 'npm start', budget: 4000, shown: LOG }

describe('the engine', () => {
  test('shortens and counts, one job after the other', async (t) => {
    const engine = new Engine({ log: assert.fail })
    t.after(() => engine.close())
    const [short, count, whole, none] = await Promise.all([engine.shorten(job), engine.count(LOG), engine.shorten({ ...job, shorten: items(300), budget: 0 }), engine.shorten({ ...job, shorten: 'short' })])
    assert.equal(engine.state, 'ready')
    assert.equal(short.before, count)
    assert.match(short.missing, /^\d+ of 700 log lines$/)
    assert.ok(await engine.count(short.text) < count / 5)
    assert.equal(whole.missing, '')
    assert.equal(whole.before, count, 'of what the model would read otherwise')
    assert.equal(none, undefined)
  })

  test('says how the lines of the output look, whatever characters they have', async (t) => {
    const engine = new Engine({ log: assert.fail })
    t.after(() => engine.close())
    for (const sign of ['', '\u2028', '\t', '\u0085']) {
      const output = JSON.stringify(Object.fromEntries(Array.from({ length: 900 }, (_, n) => [`part ${n}`, `made in ${n} ${sign}steps`])), null, 2)
      const short = await engine.shorten({ ...job, command: 'curl example.org/parts', shorten: output, shown: output })
      assert.equal(short?.printed, `with lines such as \`"part 0": "made in 0 ${sign === '\t' ? '\\t' : sign}steps",\``)
      assert.ok(short.missing.length > 10 && short.text.startsWith('{"part 0":'))
    }
  })

  test('gives the same answer after a very long text, and keeps characters of all kinds', async (t) => {
    const engine = new Engine({ log: assert.fail, limit: 20_000 })
    t.after(() => engine.close())
    const wide = items(300).replaceAll('item', '東京 🚆 ñ')
    const first = await engine.shorten({ ...job, shorten: wide })
    assert.ok(first.text.includes('東京 🚆 ñ 299'))
    assert.ok(await engine.count('x y '.repeat(3_000_000)) > 5_000_000)
    assert.deepEqual(await engine.shorten({ ...job, shorten: wide }), first)
  })

  test('gives the memory of a very long text back', async (t) => {
    // Answers how many instances of the engine there have been.
    const counting = script('counting', `const { parentPort } = require('node:worker_threads')
      const { Instance } = WebAssembly, post = parentPort.postMessage.bind(parentPort)
      let made = 0
      WebAssembly.Instance = class extends Instance { constructor(...given) { super(...given); made++ } }
      parentPort.postMessage = () => post(made)
      import(${JSON.stringify(new URL('../lib/worker.js', import.meta.url).href)})`)
    const engine = new Engine({ log: assert.fail, script: counting, limit: 20_000 })
    t.after(() => engine.close())
    assert.deepEqual([await engine.count('a'), await engine.count('x y '.repeat(10_000_000)), await engine.count('b'), await engine.count('c')], [1, 1, 2, 2])
  })

  /** Each word does something else to the thread. */
  const thread = script('thread', `const { parentPort } = require('node:worker_threads')
    parentPort.on('message', ({ count }) => {
      if (count.startsWith('late')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200)
      if (count === 'loop') for (;;);
      if (count.endsWith('crash')) throw new Error('crash')
      if (count === 'end') process.exit(1)
      if (count.startsWith('/')) setInterval(() => { require('node:fs').appendFileSync(count, '.') }, 5)
      else parentPort.postMessage(count.length)
    })`)
  test('a job that never ends, and one that ends the thread, do not hold up the others', async (t) => {
    const engine = new Engine({ log: assert.fail, script: thread, limit: 1_000 })
    t.after(() => engine.close())
    const start = Date.now()
    let ticks = 0
    const clock = setInterval(() => { ticks++ }, 20)
    assert.deepEqual(await Promise.all(['ab', 'loop', 'abc', 'crash', 'a', 'end', 'abcd'].map(text => engine.count(text))), [2, undefined, 3, undefined, 1, undefined, 4])
    clearInterval(clock)
    assert.ok(Date.now() - start < 5000 && ticks > 5, 'DSH goes on meanwhile')
    const patient = new Engine({ log: assert.fail, script: thread, limit: 60_000 })
    t.after(() => patient.close())
    assert.deepEqual([await patient.count('crash'), await patient.count('ab')], [undefined, 2], 'an error is noticed at once')
  })

  test('what comes too late from a thread is not taken for the answer to the next job', async (t) => {
    const waiting = ['late', 'late crash'].map((late) => {
      const engine = new Engine({ log: assert.fail, script: thread, limit: 1_000 })
      t.after(() => engine.close())
      return { engine, late }
    })
    await Promise.all(waiting.map(({ engine }) => engine.started))
    const answers = Promise.all(waiting.flatMap(({ engine, late }) => [engine.count(late), engine.count('ab')]))
    // This thread is busy until both the end of the time and the answer wait for it. Timers come first.
    await new Promise((resolve) => { setImmediate(() => { resolve(Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500)) }) })
    assert.deepEqual(await answers, [undefined, 2, undefined, 2])
  })

  test('a thread that took too long stops, and so does that of a closed engine', async () => {
    const engine = new Engine({ log: assert.fail, script: thread, limit: 500 })
    const works = async (file) => { const before = statSync(file).size; await sleep(200); return statSync(file).size > before }
    const [one, two] = ['one', 'two'].map(name => join(folder, `beats-${name}`))
    assert.equal(await engine.count(one), undefined)
    await sleep(50)
    assert.equal(await works(one), false)
    const last = engine.count(two)
    await sleep(200)
    assert.equal(await works(two), true)
    await engine.close()
    assert.deepEqual([await last, await works(two)], [undefined, false])
  })

  test('without its file or its thread it says so once, and answers nothing', async () => {
    for (const options of [{ module: new URL('file:///nowhere.wasm') }, { script: script('broken', 'throw new Error("no")') }]) {
      const said = []
      const engine = new Engine({ log: text => said.push(text), ...options })
      assert.deepEqual([await engine.shorten(job), await engine.count('a')], [undefined, undefined])
      assert.equal(engine.state, 'failed')
      assert.equal(said.length, 1)
      assert.match(said[0], /^token: the engine could not start/)
      await engine.close()
    }
  })

  test('closing ends every job, also while it starts', async () => {
    for (const isStarted of [false, true]) {
      const engine = new Engine({ log: assert.fail })
      if (isStarted) await engine.started
      const waiting = [engine.shorten(job), engine.count('a'), engine.count('b')]
      await Promise.resolve()
      await engine.close()
      assert.deepEqual(await Promise.all(waiting), [undefined, undefined, undefined])
      assert.equal(await engine.count('a'), undefined)
    }
  })
})

describe('the counts', { skip: missing }, () => {
  const at = (day, clock = {}) => Object.assign(clock, { now: new Date(`${day}T12:00:00`) })
  const counts = (name, clock, log = assert.fail) => new Savings({ file: join(folder, name, 'savings.json'), log, now: () => clock.now })

  test('by day and kind of tool, kept over a restart', async () => {
    const clock = at('2026-03-04')
    const one = counts('days', clock)
    assert.deepEqual(await one.report(), { since: '2026-03-04', days: [], tools: [] })
    one.add('commands', [100, 50])
    one.add('commands', [10, 5])
    one.add('files', [0, 40])
    const day = { date: '2026-03-04', left: 110, read: 95 }
    const tools = [{ id: 'commands', left: 110, read: 55 }, { id: 'files', left: 0, read: 40 }]
    assert.deepEqual(await one.report(), { since: '2026-03-04', days: [day], tools })
    await one.flush()
    at('2026-03-07', clock)
    const two = counts('days', clock)
    // A look-up in an output of an earlier day, and a result without any text.
    two.add('commands', [-20, 20])
    two.add('web', [0, 0])
    const nothing = date => ({ date, left: 0, read: 0 })
    assert.deepEqual(await two.report(), {
      since: '2026-03-04', days: [day, nothing('2026-03-05'), nothing('2026-03-06'), { date: '2026-03-07', left: -20, read: 20 }],
      tools: [{ id: 'commands', left: 90, read: 75 }, { id: 'files', left: 0, read: 40 }],
    })
    await two.flush()
    const file = join(folder, 'days/savings.json')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { since: '2026-03-04', days: { '2026-03-04': { commands: [110, 55], files: [0, 40] }, '2026-03-07': { commands: [-20, 20], web: [0, 0] } } })
  })

  test('several at once are written together, five seconds later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const one = counts('together', at('2026-03-04'))
    const flush = t.mock.method(one, 'flush')
    const writes = (time) => { t.mock.timers.tick(time); return flush.mock.callCount() }
    for (const kind of ['web', 'mcp', 'web']) one.add(kind, [1, 2])
    assert.deepEqual([writes(4_999), writes(1), writes(60_000)], [0, 1, 1])
    one.add('web', [1, 2])
    assert.equal(writes(5_000), 2)
    one.add('web', [1, 2])
    // The plugin ends, and nothing is left to do.
    await one.flush()
    assert.equal(writes(60_000), 3)
  })

  test('the page gets all of them also while they are written', async () => {
    const one = counts('during', at('2026-03-04'))
    for (let round = 1; round <= 10; round++) {
      one.add('web', [1, 2])
      void one.flush()
      await null
      assert.deepEqual((await one.report()).tools, [{ id: 'web', left: round, read: 2 * round }])
    }
  })

  test('thirty days, also over a change of the clocks', async () => {
    const clock = at('2026-03-01')
    const one = counts('month', clock)
    one.add('other', [1, 1])
    await one.flush()
    at('2026-04-02', clock)
    one.add('other', [2, 2])
    await one.flush()
    const { since, days, tools } = await one.report()
    assert.equal(since, '2026-03-01')
    assert.equal(days.length, 30)
    assert.deepEqual([days[0].date, days.at(-1)], ['2026-03-04', { date: '2026-04-02', left: 2, read: 2 }])
    assert.equal(new Set(days.map(({ date }) => date)).size, 30)
    assert.deepEqual(tools, [{ id: 'other', left: 2, read: 2 }])
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(folder, 'month/savings.json'), 'utf8')).days), ['2026-04-02'])
  })

  test('two DSH at once lose nothing', async () => {
    const clock = at('2026-03-04')
    const both = [counts('two', clock), counts('two', clock)]
    for (let round = 0; round < 10; round++) {
      for (const one of both) one.add('web', [1, 2])
      await Promise.all(both.map(one => one.flush()))
    }
    for (const one of both) assert.deepEqual((await one.report()).tools, [{ id: 'web', left: 20, read: 40 }])
  })

  test('a damaged file starts again, and a folder that cannot be written loses nothing', async () => {
    const clock = at('2026-03-04')
    mkdirSync(join(folder, 'damaged'))
    for (const text of ['{', 'null', '{"since":1}']) {
      writeFileSync(join(folder, 'damaged/savings.json'), text)
      const one = counts('damaged', clock)
      one.add('mcp', [1, 1])
      await one.flush()
      assert.deepEqual((await one.report()).tools, [{ id: 'mcp', left: 1, read: 1 }], text)
    }
    writeFileSync(join(folder, 'blocked'), 'a file')
    const said = []
    const one = counts('blocked', clock, text => said.push(text))
    one.add('mcp', [1, 1])
    const writing = one.flush()
    // The next day begins while it writes.
    await null
    at('2026-03-05', clock)
    one.add('mcp', [2, 2])
    await writing
    assert.match(said[0], /^token: could not save the counts: /)
    rmSync(join(folder, 'blocked'))
    await one.flush()
    const { since, days } = await counts('blocked', clock).report()
    assert.deepEqual([since, days], ['2026-03-04', [{ date: '2026-03-04', left: 1, read: 1 }, { date: '2026-03-05', left: 2, read: 2 }]])
  })
})

describe('in a session', { skip: missing }, () => {
  /** What every engine has been asked to count. @type {Promise<number | undefined>[]} */
  const counting = []
  const { count } = Engine.prototype
  Engine.prototype.count = function (text) { const answer = count.call(this, text); counting.push(answer); return answer }

  /** A DSH whose page is this test. Every one has its own folder. */
  const session = async (answers, options = {}) => {
    process.env.DSH_HOME = mkdtempSync(join(folder, 'home-'))
    let handler
    const dsh = await start(answers, { ...options, before: (ctx) => {
      ctx.provide('connection')
      ctx.set('connection', { rpc: { handle: (path, handle) => { assert.equal(path, '/token'); assert.ok(ctx.get('webServer'), 'as DSH demands it'); handler = handle } } })
    } })
    assert.equal(handler, undefined)
    dsh.ctx.provide('webServer')
    dsh.ctx.set('webServer', {})
    await sleep(0)
    const ask = (method = 'savings', kind = 'owner') => handler(method, {}, new AbortController().signal, { principal: { kind } })
    return { ...dsh, ask, savings: async () => { await Promise.all(counting); await sleep(0); const { ok, value, error } = await ask(); assert.ok(ok, error?.message); return value } }
  }
  const tokens = async (...texts) => { const engine = new Engine({ log: assert.fail }); const counted = await Promise.all(texts.map(text => engine.count(text))); await engine.close(); return counted }

  test('counts every result once: what the model read of it, and what was left out', async () => {
    const dsh = await session([calls(['c1', 'bash', { command: 'npm start' }], ['c2', 'read', { path: 'a.md' }]), says('done'), says('again')], { tools: { bash: LOG, read: 'Read me first.' } })
    await dsh.send('go')
    await dsh.send('more')
    const { days: [today, ...others], tools, engine } = await dsh.savings()
    const [original, short, file] = await tokens(LOG, dsh.read(1, 'c1'), 'Read me first.')
    assert.deepEqual(tools, [{ id: 'commands', left: original - short, read: short }, { id: 'files', left: 0, read: file }])
    assert.deepEqual([today.left, today.read], [original - short, short + file])
    assert.deepEqual([others, engine], [[], 'ready'])
    // What is not in the file yet is written when the plugin ends.
    await dsh.fiber.dispose()
    const { days } = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'state/token/savings.json'), 'utf8'))
    assert.deepEqual(days, { [today.date]: { commands: [original - short, short], files: [0, file] } })
  })

  test('in a program, counts what it shows of the short results', async () => {
    const program = (id, code) => calls([id, 'run_code', { code, description: 'Run it' }])
    const show = "inspect(await tools.bash({ command: 'npm start' })); "
    // The program does not show the last result, so nothing is saved by it. DSH alone would cut the output of the second
    // program, and that of the third one is too long in any case.
    for (const [code, saves] of [[show, true], [show.repeat(3), true], [`${show}console.log('to be or not '.repeat(5000)); `, false]]) {
      const options = { tools: { bash: LOG }, programs: true }
      const dsh = await session([program('c1', `${code}await tools.bash({ command: 'npm start' })`), says('done')], options)
      const alone = await start([program('c1', code), says('done')], { ...options, plugin: false })
      for (const one of [dsh, alone]) await one.send('go')
      const [read, original] = await tokens(dsh.read(1, 'c1'), alone.read(1, 'c1'))
      const { tools: [{ id, ...sum }, ...others] } = await dsh.savings()
      assert.deepEqual([id, sum.read, others], ['commands', read, []])
      assert.ok(saves ? sum.left > original / 2 : Math.abs(sum.left) < original / 5, sum.left)
      assert.ok(Math.abs(sum.left + read - original) < original * (saves ? 0.02 : 0.2), `${sum.left} and ${read} of ${original}`)
    }
  })

  test('in a program, a look-up is a cost as well', async () => {
    const dsh = await session([
      calls(['c1', 'bash', { command: 'npm start' }]),
      ({ messages }) => calls(['c2', 'run_code', { code: `inspect(await tools.read({ path: ${JSON.stringify(/output: (.+?)\]/.exec(plain(messages.at(-1).content))?.[1] ?? '/session-0123456789ab/0123456789ab-bash.txt')} }))`, description: 'Look it up' }]),
      says('done'),
    ], { tools: { bash: LOG, read: 'line 7 of the log' }, programs: true })
    await dsh.send('go')
    const [looked] = await tokens(dsh.read(2, 'c2'))
    const { tools: found } = await dsh.savings()
    assert.deepEqual(found.find(({ id }) => id === 'commands'), { id: 'commands', left: -looked, read: looked })
  })

  test('counts what the model reads where another plugin changes the short text', async () => {
    const dsh = await session([calls(['c1', 'read']), calls(['c2', 'bash']), says('done')], {
      tools: { bash: LOG, read: () => { dsh.add('late', 'x'); return '' } },
      later: ctx => ctx.on('tools/post-execute', async ({ callId }, _result, next) => { const decision = await next(); return callId === 'c2' ? { kind: 'accept', content: [{ type: 'text', text: `Seen: ${plain(decision.content)}` }] } : decision }, { prepend: true }),
    })
    await dsh.send('go')
    const [read] = await tokens(dsh.read(2, 'c2'))
    assert.deepEqual((await dsh.savings()).tools, [{ id: 'commands', left: 0, read }])
  })

  test('what the model looks up again is a cost of the result it belongs to', async () => {
    const dsh = await session([calls(['c1', 'bash', { command: 'npm start' }]), ({ messages }) => {
      const file = /Complete original output: (.+?)\]/.exec(plain(messages.at(-1).content))[1]
      return calls(['c2', 'read', { path: file }], ['c3', 'grep', { path: file }], ['c4', 'bash', { command: `cat ${file}` }])
    }, says('done')], { tools: { bash: LOG, read: LOG, grep: 'nothing' } })
    await dsh.send('go')
    const { tools } = await dsh.savings()
    const read = await tokens(...[dsh.read(1, 'c1'), ...['c2', 'c3', 'c4'].map(id => dsh.read(2, id))])
    const [original] = await tokens(LOG)
    const all = read.reduce((sum, count) => sum + count)
    assert.deepEqual(tools, [{ id: 'commands', left: original - all, read: all }], 'together they are what DSH would have sent')
    assert.ok(tools[0].left < 0, 'the model read more than the original')
    // DSH names a saved file after its tool.
    const other = await session([calls(['c1', 'mcp__shop__logs']), ({ messages }) => calls(['c2', 'read', { path: /Complete original output: (.+?)\]/.exec(plain(messages.at(-1).content))[1] }]), says('done')], { tools: { mcp__shop__logs: serverLog(3000), read: 'x' } })
    await other.send('go')
    assert.deepEqual((await other.savings()).tools.map(({ id }) => id), ['mcp'])
  })

  test('counts with the switch off as well, also what stands in a refused call', async () => {
    const saved = '/tmp/dsh-spill-AbCdEf/session-0123456789ab/0123456789ab-bash.txt'
    const dsh = await session([calls(['c1', 'bash', { command: 'npm start' }], ['c2', 'unknown', {}], ['c3', 'read', { path: saved }]), says('done')], { tools: { bash: LOG, read: 'Some lines.' }, config: { shortenResults: false } })
    await dsh.send('go')
    const { tools } = await dsh.savings()
    assert.deepEqual(tools.map(({ id, left }) => [id, left]), [['commands', 0], ['other', 0], ['files', 0]], 'DSH alone saves outputs as well, and nobody else pays for that look-up')
    assert.equal(tools[0].read, (await tokens(LOG))[0])
  })

  test('without the engine the switches and the page go on, and nothing is counted', async (t) => {
    t.mock.method(WebAssembly, 'compile', async () => { throw new Error('no WebAssembly here') })
    const dsh = await session([calls(['c1', 'bash', { command: 'npm start' }]), says('done')], { tools: { bash: LOG, read: 'x' }, config: { lessCode: true } })
    await dsh.send('go')
    assert.equal(dsh.read(1, 'c1'), LOG)
    assert.ok(JSON.stringify(dsh.requests[0]).includes(LESS_CODE.slice(0, 40)))
    assert.deepEqual(await dsh.savings(), { engine: 'failed', since: (await dsh.savings()).since, days: [], tools: [] })
  })

  test('the thread goes with the plugin', async (t) => {
    const close = t.mock.method(Engine.prototype, 'close')
    const dsh = await start([])
    assert.equal(close.mock.callCount(), 0)
    await dsh.fiber.dispose()
    assert.equal(close.mock.callCount(), 1)
  })

  test('the engine runs beside the options of the app, and neither it nor a count that waits keeps the app from ending', () => {
    const at = name => JSON.stringify(new URL(name, import.meta.url).href)
    const code = `
      const { folder } = await import(${at('./dsh.js')})
      const [{ Engine }, { Savings }] = [await import(${at('../lib/engine.js')}), await import(${at('../lib/savings.js')})]
      if (await new Engine({ log: console.error }).count('a') === undefined) process.exit(4)
      new Savings({ file: folder + '/savings.json', log: console.error }).add('web', [1, 1])
      const done = performance.now()
      process.on('exit', () => { process.exitCode = performance.now() - done < 2_000 ? 0 : 3 })`
    const first = 'import { isMainThread } from "node:worker_threads"; if (!isMainThread) throw new Error("only for the main thread")'
    const { status, stderr } = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(first)}`, '--input-type=module', '--eval', code], { timeout: 30_000, encoding: 'utf8' })
    assert.equal(status, 0, stderr)
  })

  test('a result that no model has read is not counted yet', async () => {
    const dsh = await session([calls(['c1', 'bash', { command: 'npm start' }]), says('done')], { tools: { bash: LOG }, later: ctx => ctx.on('session/event', (_session, { type }) => { if (type === 'step/end' && dsh.requests.length === 1) queueMicrotask(() => dsh.agent.cancel({ kind: 'user' })) }) })
    await dsh.send('go')
    assert.deepEqual((await dsh.savings()).tools, [])
    await dsh.send('go on')
    assert.equal((await dsh.savings()).tools.length, 1)
  })

  test('Settings of DSH does not show the switches of this page a second time', async () => {
    const configured = []
    const dsh = await start([], { before: (ctx) => { ctx.provide('settings'); ctx.set('settings', { configure: (...given) => { configured.push(given); return () => { configured.pop() } } }) } })
    assert.deepEqual(configured, [[{ auto: false }, dsh.fiber]])
    await dsh.fiber.dispose()
    assert.deepEqual(configured, [])
  })

  test('answers only the owner, and only what there is', async () => {
    const dsh = await session([says('hi')])
    assert.deepEqual(await dsh.ask('savings', 'guest'), { ok: false, error: { code: 'refused', message: 'Only the owner of this DeepSeek Harness can see this.', details: {} } })
    assert.deepEqual(await dsh.ask('delete'), { ok: false, error: { code: 'internal', message: 'There is no method delete.', details: {} } })
  })
})

describe('the rules', { skip: missing }, () => {
  const system = request => plain(request.messages.filter(({ role }) => role === 'system').flatMap(({ content }) => content))
  test('are in the first message when they are on', async () => {
    const texts = { shortAnswers: SHORT_ANSWERS, lessCode: LESS_CODE }
    for (const [on, others] of [[{ shortAnswers: true, lessCode: true }], [{ shortAnswers: true }], [{ lessCode: true }], [{}]]) {
      const dsh = await start([says('hi')], { config: on })
      await dsh.send('go')
      for (const [name, rule] of Object.entries(texts)) assert.equal(system(dsh.requests[0]).includes(rule), on[name] === true, name)
    }
  })

  test('cost little, and are read from the cache after the first request', async () => {
    const [cost] = await Promise.all([SHORT_ANSWERS + LESS_CODE].map(async (text) => { const engine = new Engine({ log: assert.fail }); const count = await engine.count(text); await engine.close(); return count }))
    assert.ok(cost <= 200, `${cost} tokens`)
    const dsh = await start([says('hi'), says('ho')], { config: { shortAnswers: true, lessCode: true } })
    await dsh.send('go')
    await dsh.send('more')
    assert.ok(dsh.keepsCache())
  })

  test('the model is told when they no longer apply, and when they do again', async () => {
    const dsh = await start(['a', 'b', 'c', 'd', 'e'].map(says), { config: { shortAnswers: true, lessCode: true } })
    const count = (text, part) => text.split(part).length - 1
    const [answers, code] = ['Final answer to the user', 'Write the least code'].map(start => `The instructions that begin with "${start}" no longer apply.`)
    /** What the last request has of each text: the rule on answers, its end, the rule on code, its end. */
    const last = async () => { await dsh.send('go'); const text = system(dsh.requests.at(-1)); return [SHORT_ANSWERS, answers, LESS_CODE, code].map(part => count(text, part)) }
    assert.deepEqual(await last(), [1, 0, 1, 0])
    dsh.change({ shortAnswers: false })
    assert.deepEqual(await last(), [1, 1, 1, 0], 'the other rule is not sent again')
    dsh.change({ shortAnswers: true })
    assert.deepEqual(await last(), [2, 1, 1, 0])
    dsh.change({ shortAnswers: false, shortenResults: false })
    assert.deepEqual(await last(), [2, 2, 1, 0])
    await dsh.fiber.dispose()
    assert.deepEqual(await last(), [2, 2, 1, 1], 'also when the plugin goes')
    assert.ok(dsh.keepsCache())
  })

  test('a preset with a prompt of its own stays as it is', async () => {
    const dsh = await start([says('hi')], { config: { shortAnswers: true, lessCode: true }, later: ctx => ctx.get('systemPrompt').section({ name: 'chat', order: 0, complete: true, text: 'Chat with the user.' }) })
    await dsh.send('go')
    assert.equal(system(dsh.requests[0]), 'Chat with the user.')
  })
})
