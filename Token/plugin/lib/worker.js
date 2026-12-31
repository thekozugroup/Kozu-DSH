// @ts-check
/** The engine's thread. An error here ends it, and engine.js starts a new one for the next job. */
import { parentPort, workerData } from 'node:worker_threads'

/** The memory of an instance never shrinks. Above this size a new one takes over. */
const LARGE = 32 * 1024 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder()
/** @type {any} */
let engine

/** Puts texts into the engine, one after the other. @param {...string} texts @returns the bytes of the first */
function give(...texts) {
  const parts = texts.map(text => encoder.encode(text))
  const length = parts.reduce((sum, part) => sum + part.length, 0)
  // Making room can move the memory, so it comes first.
  const place = engine.room(length)
  const input = new Uint8Array(engine.memory.buffer, place, length)
  let at = 0
  for (const part of parts) {
    input.set(part, at)
    at += part.length
  }
  return parts[0].length
}

/** @param {string} text @returns {number} */
function count(text) {
  give(text)
  return engine.count()
}

/** @param {import('./engine.js').ShortenJob} job @returns {import('./engine.js').Short | undefined} */
function shorten({ shorten: output, command, budget, shown }) {
  const length = engine.shorten(give(command, output), budget)
  if (length === 0) return undefined
  const answer = decoder.decode(new Uint8Array(engine.memory.buffer, engine.answer(), length))
  // The first line has the tokens before and after, what is missing, and how the lines of the output look.
  const [{ length: end }, before, after, missing, printed] = /** @type {RegExpExecArray} */ (/^(\d+) (\d+) ([^\t]*)\t([^\n]*)\n/.exec(answer))
  return { text: answer.slice(end), missing, printed, before: shown === output ? Number(before) : count(shown), after: Number(after) }
}

parentPort?.on('message', (/** @type {any} */ job) => {
  engine ??= new WebAssembly.Instance(workerData, {}).exports
  const answer = 'count' in job ? count(job.count) : shorten(job)
  if (engine.memory.buffer.byteLength > LARGE) engine = undefined
  parentPort?.postMessage(answer)
})
