// @ts-check
/**
 * Shortens what tools return. The engine starts as soon as a tool is done, and the result is replaced right before the
 * next request. So the chat and the log keep the original, and the model reads each result once, in its short form.
 * What a model has read is never changed: the service would have to read everything after it again.
 *
 * In PTC mode the model writes programs that call the tools. A program gets every result as it is. Only the text that
 * it shows to the model gets shorter.
 */
import { readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import { sessionDir } from '@deepseek-ai/dsh-spill-local'
import { comesFrom, commandOf, cutStreams, isCut, isKnown, kindOf, savedAt, savedBy, shownStream, textOf, withNote } from './text.js'

/** Below this many characters there is nothing to gain. */
const SMALL = 1_600
/** What a replacement has to save, in tokens. */
const GAIN = 100
/** About how many tokens are left of a long output of a command. */
const BUDGET = 4_000
/** The same for other tools, and only where DSH itself leaves something out. It would show about as much. */
const DSH_BUDGET = 12_000
/** Of a longer result DSH shows only the start and the end, together about so many characters. */
const SHOWN = 50_000
/** So long the next request may wait for the engine, in milliseconds. */
const WAIT = 2_000
/** Of a longer stream only the end is read, which DSH shows. In bytes. */
const LONGEST = 8 * 1024 * 1024

/** @typedef {import('./text.js').Kind} Kind */
/** @typedef {{ full: string, text: string, tokens: number, before: number }} Shorter - `text` takes the place of `full` */
/**
 * What is known of a finished call until its result is logged, and then until a model reads it.
 * @typedef {{ kind: Kind, isLookup: boolean, original?: string, shorter?: Promise<Shorter | undefined>, event?: any, used?: Shorter }} Call
 */
/**
 * What has come into a session since its last request: calls whose result is not logged yet, by their id, logged results,
 * and the calls of programs, by the id of the call that runs the program and by their own.
 * @typedef {{ finished: Map<string, Call>, unread: Call[], inner: Map<string, Map<string, Call>> }} News
 */

/**
 * @param {any} ctx
 * @param {{ engine: import('./engine.js').Engine, isOn: () => boolean, read: (result: { kind: Kind, isLookup: boolean, original: string, used?: Shorter }) => void }} parts - `read`
 *   gets every result that a model reads. A look-up opens a complete output that DSH saved.
 */
export function shortenResults(ctx, { engine, isOn, read }) {
  /** @type {WeakMap<object, News>} */
  const sessions = new WeakMap()
  const newIn = (/** @type {object} */ session) => {
    /** @type {News} */
    const news = sessions.get(session) ?? { finished: new Map(), unread: [], inner: new Map() }
    sessions.set(session, news)
    return news
  }
  /** Tools whose results another plugin changes. Then what DSH left out is not used, because that plugin has not seen it. @type {Set<string>} */
  const changed = new Set()

  /** @param {unknown} error */
  const warn = (error) => { ctx.logger.warn(`token: ${error}; the result stays as it is`) }

  /** Something may be left out only where the agent can open the complete output, and not while it does. @param {any} exec */
  const mayLeaveOut = ({ name, agent, host, parent, arguments: args }) => {
    const store = ctx.get('spillStore')
    const files = ctx.get('fs')
    return store?.root !== undefined && host === undefined
      // `read` opens files on the computer where the session runs.
      && (ctx.get('execHostPolicy')?.currentHost(agent.session).kind ?? 'local') === 'local'
      && (files === undefined || files.processPathFromHostPath(store.root) !== undefined)
      // A program that runs commands can open files with them.
      && (parent === undefined ? ['read', 'grep', 'bash', 'pwsh'].some(tool => ctx.tools.get(tool, agent) !== undefined) : kindOf(name) === 'commands')
      && savedBy(args) === undefined
  }

  /**
   * Whether tools have joined or left. Many services get such a change within the conversation. The first replacement
   * after it would move the change to the front of the request, and the model would read everything again.
   * @param {any} agent
   */
  const toolsChanged = (agent) => {
    const { session } = agent
    const names = (/** @type {any[]} */ tools) => tools.map(tool => tool.name)
    const sent = names(session.requestHeader()?.tools ?? [])
    const now = names(ctx.tools.getAll(agent))
    return session.toolHistory().updates.length > 0 || sent.length !== now.length || now.some(name => !sent.includes(name))
  }

  /** The text that DSH shows, with all of what it left out. @param {any} exec @param {any} result @param {string} shown */
  const complete = async ({ name, agent }, result, shown) => {
    let full = shown
    /** The file that holds exactly this text, if there is one. @type {string | undefined} */
    let file
    if (isCut(shown)) {
      file = savedAt(shown)
      // Any program can print such a notice. What DSH saved for this session lies in one folder.
      if (file === undefined || dirname(file) !== sessionDir(ctx.get('spillStore')?.root ?? '', agent.session.header.id)) return undefined
      full = await readFile(file, 'utf8')
      if (!comesFrom(shown, full)) return undefined
    }
    if (full !== textOf(result.content)) changed.add(name)
    return { full, file }
  }

  /** The same with the complete streams of a shell. @param {any} exec @param {any} result @param {{ full: string, file?: string }} text */
  const withStreams = async ({ name }, { value }, { full, file }) => {
    const streams = cutStreams(value)
    if (streams.length === 0) return { full, file, complete: true }
    let all = full
    let length = 0
    for (const stream of streams) {
      const shown = shownStream(stream)
      if (stream.spillPath === undefined || changed.has(name) || !all.includes(shown)) return { full, file, complete: false }
      length += (await stat(stream.spillPath)).size
      if (length > LONGEST) return { full, file, complete: false }
      const stored = await readFile(stream.spillPath, 'utf8')
      all = all.replace(shown, () => stored)
    }
    // Then the lines of the file have the same numbers as those of the text.
    const alone = streams.length === 1 && streams[0] === value.stdout && value.stderr?.text === ''
    return { full: all, file: alone ? streams[0].spillPath : undefined, complete: true }
  }

  /** @param {any} exec @param {any} result @param {string} shown @returns {Promise<Shorter | undefined>} */
  const shorten = async (exec, result, shown) => {
    const { name, agent, callId, arguments: args } = exec
    const found = await complete(exec, result, shown)
    if (found === undefined) return undefined
    const may = mayLeaveOut(exec)
    const text = may ? await withStreams(exec, result, found) : { ...found, complete: true }
    const budget = !may || !text.complete ? 0 : kindOf(name) === 'commands' ? BUDGET : text.full === shown ? 0 : DSH_BUDGET
    const short = await engine.shorten({ shorten: text.full, command: commandOf(name, args, result.value), budget, shown })
    if (short === undefined || short.before - short.after < GAIN) return undefined
    if (short.missing === '') return { full: found.full, text: short.text, tokens: short.after, before: short.before }
    const path = text.file ?? (await ctx.get('spillStore').saveText({
      owner: { sessionId: agent.session.header.id }, source: { kind: 'tool', toolName: name, callId, label: 'complete' },
      suggestedName: `${name}.txt`, content: text.full,
    })).locator
    const content = withNote(short, path)
    const tokens = await engine.count(content)
    return tokens === undefined || short.before - tokens < GAIN ? undefined : { full: found.full, text: content, tokens, before: short.before }
  }

  /** The value, or `undefined` when the time is over or the user stops. Never rejects. @template T @param {Promise<T>} promise @param {AbortSignal} signal @param {number} until @returns {Promise<T | undefined>} */
  const within = (promise, signal, until) => new Promise((resolve) => {
    const end = (/** @type {T | undefined} */ value) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      resolve(value)
    }
    const stop = () => { end(undefined) }
    const timer = setTimeout(stop, Math.max(0, until - Date.now()))
    signal.addEventListener('abort', stop, { once: true })
    promise.then(end, stop)
    if (signal.aborted) stop()
  })

  /**
   * What the short texts in the output of a program save. With the originals in it, DSH would have cut some outputs.
   * @param {Call[]} calls @param {string} printed @param {string} shown @param {AbortSignal} signal @returns {Promise<Shorter | undefined>}
   */
  const savedIn = async (calls, printed, shown, signal) => {
    const shorter = calls.flatMap(({ used }) => used !== undefined && printed.includes(used.text) ? used : [])
    const tokens = shorter.length === 0 ? undefined : await within(engine.count(shown), signal, Date.now() + WAIT)
    if (tokens === undefined) return undefined
    const sum = (/** @type {(one: Shorter) => number} */ of) => shorter.reduce((all, one) => all + of(one), 0)
    const length = printed.length + sum(({ full, text }) => full.length - text.length)
    const before = (tokens + sum(({ before, tokens }) => before - tokens)) * Math.min(1, SHOWN / length)
    return { full: shown, text: shown, tokens, before: Math.max(tokens, Math.round(before)) }
  }

  ctx.on('tools/post-execute', async (/** @type {any} */ exec, /** @type {any} */ result, /** @type {() => Promise<any>} */ next) => {
    const decision = await next()
    try {
      const { name, agent, callId, rootCallId, parent, signal } = exec
      const session = agent?.session
      if (session === undefined) return decision
      const blocks = decision.content ?? result.content
      const shown = textOf(blocks)
      // What a model looks up in a saved output is a cost of the short text. DSH alone cuts some outputs as well.
      const saved = isOn() ? savedBy(exec.arguments) : undefined
      const { finished, inner } = newIn(session)
      /** @type {Call} */
      const call = { kind: kindOf(saved ?? name), isLookup: saved !== undefined }
      if (parent !== undefined) {
        inner.set(rootCallId, (inner.get(rootCallId) ?? new Map()).set(callId, call))
      } else {
        finished.set(callId, call)
        // Only a program has calls of its own.
        const calls = [...inner.get(callId)?.values() ?? []]
        call.isLookup ||= calls.some(({ isLookup }) => isLookup)
        call.used = await savedIn(calls, textOf(result.content), shown, signal)
      }
      if (!isOn() || !isKnown(name) || result.isError || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')
        || shown.length < SMALL || !blocks.every((/** @type {any} */ block) => block.type === 'text')) return decision
      const shorter = shorten(exec, result, shown).catch((error) => { warn(error); return undefined })
      if (parent !== undefined || toolsChanged(agent)) {
        // Shortened before it is logged, so nothing has to be replaced. Then the chat shows the short text as well,
        // except for the calls of programs.
        const used = await within(shorter, signal, Date.now() + WAIT)
        if (used === undefined) return decision
        Object.assign(call, { original: shown, used })
        return { ...decision, content: [{ type: 'text', text: used.text }] }
      }
      call.shorter = shorter
    } catch (error) {
      warn(error)
    }
    return decision
  }, { prepend: true })

  // The chat has a card for every call of a program. It keeps the original.
  ctx.on('tools/ptc-dispatch-log', async (/** @type {any} */ { agent, exec, subCallId }, /** @type {() => Promise<any[]>} */ next) => {
    const content = await next()
    const call = agent && newIn(agent.session).inner.get(exec.rootCallId)?.get(subCallId)
    return call?.used !== undefined && textOf(content) === call.used.text ? [{ type: 'text', text: call.original }] : content
  })

  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    if (event.type === 'step/start') {
      // The request goes out now, and the model reads what is there.
      for (const call of newIn(session).unread) read({ ...call, original: call.original ?? textOf(call.event.data.message.content) })
      sessions.delete(session)
    } else if (event.type === 'tool/result' && isAppendSurfaceEvent(event)) {
      const { finished, unread } = newIn(session)
      const id = event.data.message.toolCallId
      unread.push({ kind: 'other', isLookup: false, ...finished.get(id), event })
      // Ids may come again.
      finished.delete(id)
    }
  })

  ctx.on('agent/pre-step', async (/** @type {any} */ { agent, signal }, /** @type {() => Promise<any>} */ next) => {
    try {
      const { session } = agent
      const waiting = newIn(session).unread.filter(({ shorter }) => shorter !== undefined)
      if (waiting.length > 0 && !toolsChanged(agent)) {
        const until = Date.now() + WAIT
        const texts = await Promise.all(waiting.map(({ shorter }) => within(/** @type {Promise<Shorter | undefined>} */ (shorter), signal, until)))
        const events = []
        const replaced = []
        for (const [index, call] of waiting.entries()) {
          const used = texts[index]
          const { seq, data } = call.event
          const { message } = data
          // Something else may have replaced or changed the result meanwhile.
          if (used === undefined || message.isError || !session.surface.nodes.includes(seq) || !comesFrom(textOf(message.content), used.full)) continue
          replaced.push(() => { call.used = used })
          // These two belong together: DSH subtracts the tokens of the first from its estimate, and adds the second.
          events.push(
            ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: ctx.tokenMeter.estimateMessage(message) }],
            ['tool/result', { ...data, message: freezeMessage({ ...message, content: [{ type: 'text', text: used.text }] }) }, {
              surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
            }],
          )
        }
        if (events.length > 0) {
          session.append(events)
          for (const note of replaced) note()
        }
      }
    } catch (error) {
      warn(error)
    }
    return next()
  }, { prepend: true })
}
