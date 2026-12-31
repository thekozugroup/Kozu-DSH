// Draws the built page with the React, components and styles of the installed DSH, in headless Chrome.
import { execFile, execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

// Without the two Mac apps: the folder node_modules/@deepseek-ai of an installed DSH, and another Chrome.
const { DSH_PACKAGES, CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } = process.env
const DSH = '/Applications/DeepSeek Harness.app/Contents'
const PLUGIN = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const here = fileURLToPath(new URL('.', import.meta.url))
export const missing = [DSH_PACKAGES ?? DSH, CHROME, PLUGIN].find(path => !existsSync(path))

const NEEDED = ['dsh-web-frontend', 'dsh-client-ui-react', 'dsh-client-ui-primitives', 'dsh-client-ui-theme', 'dsh-client-ui-layout']
// Runs in DSH's own Electron, because only that can read the app's archive.
const COPY = `
const fs = require('fs'), path = require('path')
const [from, to, ...names] = process.argv.slice(1)
for (const name of names) {
  const folder = path.join(from, name, name === 'dsh-web-frontend' ? 'dist/assets' : 'lib')
  for (const file of fs.readdirSync(folder)) if (/^(client.*\\.js|index.*\\.css)$/.test(file)) fs.writeFileSync(path.join(to, name + '~' + file), fs.readFileSync(path.join(folder, file)))
}`

/** Builds the page in a new folder. */
export function buildPage() {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-token-page-'))
  execFileSync(DSH_PACKAGES ? process.execPath : join(DSH, 'MacOS/DeepSeek Harness'),
    ['-e', COPY, DSH_PACKAGES ?? join(DSH, 'Resources/app.asar/dsh/node_modules/@deepseek-ai'), folder, ...NEEDED], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  cpSync(PLUGIN, join(folder, 'token.js'))
  const files = readdirSync(folder)
  cpSync(join(here, 'client-harness-page.js'), join(folder, 'harness/page.js'))
  writeFileSync(join(folder, 'page.html'), `<!doctype html><meta charset="utf-8">
${files.filter(file => file.endsWith('.css')).map(file => `<link rel="stylesheet" href="${file}">`).join('\n')}
<div id="root"></div>
<script>
const fixture = ${readFileSync(join(here, 'fixtures/savings.json'), 'utf8')}, modules = new Map()
window.__ModuleLoader__ = { load: entry => { modules.set(entry.chunk ? entry.id + '/' + entry.chunk : entry.id, entry) } }
</script>
${files.filter(file => file.endsWith('.js')).map(file => `<script src="${file}"></script>`).join('\n')}
<script src="harness/page.js"></script>`)
  return { folder, remove: () => { rmSync(folder, { recursive: true, force: true }) } }
}

/** Opens the page. `query` may have a `state`, a `theme` and a `width`. Resolves to the final HTML, or takes a screenshot. */
export async function openPage(folder, query, screenshot) {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-token-chrome-'))
  try {
    const { stdout } = await promisify(execFile)(CHROME, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files', `--user-data-dir=${profile}`, '--force-device-scale-factor=2', '--force-prefers-reduced-motion',
      // A window cannot be narrower than 500 points. Below that, the page takes only a part of it.
      `--window-size=${Math.max(500, query.width ?? 1100)},900`, '--virtual-time-budget=300000', screenshot === undefined ? '--dump-dom' : `--screenshot=${screenshot}`,
      `${pathToFileURL(join(folder, 'page.html'))}?${new URLSearchParams(query)}`,
    ], { env: { ...process.env, TZ: 'America/Los_Angeles' }, maxBuffer: 2 ** 26, timeout: 60_000 })
    return stdout
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
}

/** Runs `check` in the page and resolves to what it returned. */
export async function inPage(folder, check, query = {}) {
  const html = await openPage(folder, { ...query, check: String(check) })
  const report = /<pre id="report">(.*?)<\/pre>/s.exec(html)?.[1]
  if (report === undefined) throw new Error('The page did not finish')
  const { value, error } = JSON.parse(report.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'))
  if (error !== undefined) throw new Error(error)
  return value
}
