// @ts-check
/** What Token knows of the texts that DeepSeek Harness makes from a tool's output. */
import { hasSpillNotice } from '@deepseek-ai/dsh-spill-policy/notice'

/** The kinds of tools that the page tells apart. @typedef {'commands' | 'searches' | 'lists' | 'files' | 'web' | 'mcp' | 'other'} Kind */

/** @param {string} tool @returns {Kind} */
export const kindOf = tool => /^(?:bash|pwsh|job_output|run_code)$/.test(tool) ? 'commands'
  : tool === 'grep' ? 'searches'
    : tool === 'glob' ? 'lists'
      : tool === 'read' ? 'files'
        : /^web_/.test(tool) ? 'web'
          : tool.startsWith('mcp__') ? 'mcp' : 'other'

/**
 * Whether the engine knows the texts of a tool: what commands print, and files, of which only the line numbers get
 * shorter, and in logs the lines that differ only in values. A program that the model wrote (`run_code`) shows what the
 * model wants to read letter by letter.
 * @param {string} tool
 */
export const isKnown = tool => tool !== 'run_code' && ['commands', 'searches', 'lists', 'files', 'mcp'].includes(kindOf(tool))

/**
 * What was run, for the engine: a shell command, `read`, or the name of a tool of an MCP server. If the server got the
 * path of a file, it counts as `cat`, because whoever edits the file needs every letter of it.
 * @param {string} tool @param {any} args @param {any} value - what the tool returned
 */
export function commandOf(tool, args, value) {
  if (tool === 'job_output') return /^(?:bash|pwsh)$/.test(value?.job?.kind) ? value.job.label : ''
  if (tool === 'read') return tool
  if (!tool.startsWith('mcp__')) return String(args?.command ?? '')
  const files = Object.entries(args ?? {}).flatMap(([name, given]) => /path|file|uri/i.test(name) ? given : [])
  return files.length === 0 ? tool : `cat ${files.map(file => String(file).replace(/[^\w./-]/g, '_')).join(' ')}`
}

/** @param {readonly { type: string, text?: string }[]} blocks */
export const textOf = blocks => blocks.map(({ text = '' }) => text).join('')

// DSH keeps complete outputs in `session-0123456789ab/0123456789ab-<tool>.txt`, and complete streams of commands in
// `dsh-subprocess-…/dsh-subprocess-…-stdout.log`.
const SAVED = /[/\\]dsh-(?:spill|subprocess)-|[/\\]session-[\da-f]{12}(?:[/\\]+[\da-f]{12}-(\w+))?/g

/** The tool whose complete output a call opens. `undefined` if it does not open one. @param {unknown} args */
export function savedBy(args) {
  const found = [...JSON.stringify(args ?? '').matchAll(SAVED)]
  return found.length === 0 ? undefined : found.find(([, tool]) => tool !== undefined)?.[1] ?? 'bash'
}

// A result above DSH's limit is saved, and the model gets its start, a gap, its end and this notice.
const NOTICE = /\n\n\(Omitted (\d+) bytes\. Full formatted result stored at: ([^\n]+?)\. Use read with offset\/limit, or grep this path to search within it\.\)$/
const GAP = '\n\n[...]\n\n'

/** The file that DSH's notice at the end of a text names. @param {string} shown */
export const savedAt = shown => NOTICE.exec(shown)?.[2]

export { hasSpillNotice as isCut }

/** Whether DSH made a text from the complete one, and nobody else has changed anything in it. @param {string} shown @param {string} full */
export function comesFrom(shown, full) {
  if (shown === full) return true
  const notice = NOTICE.exec(shown)
  if (notice === null) return false
  const kept = shown.slice(0, notice.index)
  const missing = Buffer.byteLength(full) - Buffer.byteLength(kept) + GAP.length
  if (missing !== Number(notice[1])) return false
  // The sign of the gap may also be part of the output.
  for (let at = kept.indexOf(GAP); at >= 0; at = kept.indexOf(GAP, at + 1)) {
    if (full.startsWith(kept.slice(0, at)) && full.endsWith(kept.slice(at + GAP.length))) return true
  }
  return false
}

/** The lines in which DSH says how a command ended. They stay last, because its terminal card looks for them there. */
const ENDING = /(?:(?:^|\n)\[(?:exit code: |killed by signal: |timed out after |stopped: |sandbox: |still running after |status: |Command finished with exit code )[^\n]*\])+$/

/** Says below a text what is missing from it, and where all of it is. @param {{ text: string, missing: string, printed: string }} short @param {string} path */
export function withNote({ text, missing, printed }, path) {
  const end = ENDING.exec(text)?.index ?? text.length
  const body = text.slice(0, end)
  return `${body}${body === '' || body.endsWith('\n') ? '' : '\n'}[left out: ${missing}. Complete original output: ${path}${printed === '' ? '' : ` (${printed})`}]${text.slice(end)}`
}

/** A stream of a shell: DSH shows the end of a long one and keeps all of it in a file. @typedef {{ text: string, truncated: boolean, spillPath?: string }} Stream */

/** The streams of a shell's result that DSH has cut. @param {any} value @returns {Stream[]} */
export const cutStreams = value => [value?.stdout, value?.stderr].filter(stream => stream?.truncated === true && typeof stream.text === 'string')

/** How a cut stream looks in the result. @param {Stream} stream */
export const shownStream = ({ text, spillPath }) => `${text}${text === '' ? '' : '\n'}[output truncated; full output: ${spillPath ?? '(unavailable)'}]`
