#!/usr/bin/env node
// Stands in for bin/dsh-quota. The method says what to do; `state.json` in the data folder is what it knows.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const file = name => join(process.env.QUOTA_DATA_DIR, name)
const answer = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const read = () => existsSync(file('state.json')) ? JSON.parse(readFileSync(file('state.json'), 'utf8')) : { limits: {}, spent: {} }
// Two of these can run at once.
const save = (state) => {
  writeFileSync(file(`state.${process.pid}`), JSON.stringify(state))
  renameSync(file(`state.${process.pid}`), file('state.json'))
}
appendFileSync(file('journal'), `start ${JSON.stringify(process.env)}\n`)
if (existsSync(file('damaged'))) {
  process.stderr.write('dsh-quota: settings.json is damaged\n')
  process.exit(1)
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(file('journal'), `${method} ${JSON.stringify(params)}\n`)
  const value = value => answer({ id, ok: true, value })
  const state = read()
  if (method === 'usage') value({ range: params.range, note: 'a\u2028b' })
  else if (method === 'slow') setTimeout(value, 60, 'late')
  else if (method === 'refuse') answer({ id, ok: false, error: { code: 'invalid', message: 'no good' } })
  else if (method === 'record') {
    if (params.model === 'unanswered') return
    // `refusing` holds the code the core refuses a record with.
    if (existsSync(file('refusing'))) return answer({ id, ok: false, error: { code: readFileSync(file('refusing'), 'utf8'), message: 'not stored' } })
    if (params.price && params.tokens) {
      state.spent[params.source] = (state.spent[params.source] ?? 0) + params.tokens.input * params.price.input / 1e6
      save(state)
    }
    value(null)
  } else if (method === 'limit.set') {
    if (params.monthlyUsd === null) delete state.limits[params.source]
    else state.limits[params.source] = params.monthlyUsd
    save(state)
    value(null)
  } else if (method === 'spend') {
    value({ monthStartsAt: 5, sources: [...new Set([...Object.keys(state.spent), ...Object.keys(state.limits)])].map((source) => {
      const usd = state.spent[source] ?? 0
      const limit = state.limits[source] ?? null
      return { source, spentThisMonth: { usd, partial: false }, monthlyLimitUsd: limit, blocked: limit !== null && usd >= limit }
    }) })
  } else if (method === 'garbage') process.stdout.write('not json\n')
  else if (method === 'crash') { process.stderr.write('it broke\n'); process.exit(3) }
}).on('close', () => {
  appendFileSync(file('journal'), 'end\n')
  if (process.env.LANG === 'stubborn') setInterval(() => {}, 1000)
})
