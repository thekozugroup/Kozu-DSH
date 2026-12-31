#!/usr/bin/env node
// Stands in for bin/dsh-squeaky. The method says what to do.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const note = (text) => { appendFileSync(join(process.env.SQUEAKY_WORK_DIR, 'journal'), `${text}\n`) }
const answer = (message) => { process.stdout.write(`${JSON.stringify(message)}\n`) }
note(`start ${JSON.stringify(process.env)}`)
if (process.env.LANG === 'broken') {
  process.stderr.write('dsh-squeaky: no folder\n')
  process.exit(1)
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'echo') answer({ id, ok: true, value: { ...params, note: 'a\u2028b' } })
  else if (method === 'slow') setTimeout(answer, 60, { id, ok: true, value: 'late' })
  else if (method === 'long') answer({ id, ok: true, value: 'x'.repeat(3_000_000) })
  else if (method === 'refuse') answer({ id, ok: false, error: { code: 'busy', message: 'Xcode' } })
  else if (method === 'pid') answer({ id, ok: true, value: process.pid })
  else if (method === 'odd') answer({ id, ok: 'maybe' })
  else if (method === 'garbage') { process.stdout.write('not json\n'); answer({ id, ok: true, value: 'after' }) }
  else if (method === 'crash') { process.stderr.write('it broke\n'); process.exit(3) }
  else if (method === 'quit') process.exit(4)
}).on('close', () => {
  note('end')
  if (process.env.LANG === 'stubborn') setInterval(() => {}, 1000)
})
