#!/usr/bin/env node
// Publishes one packed plugin: node publish.mjs <package>.tgz
//
// The branch `plugins` on GitHub holds the built plugins, a folder for each, index.json, which DSH reads, and
// install.sh. This changes the folder and the entry of the one plugin. It works beside the checkout: no branch, file
// or staged change of yours is touched.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPOSITORY = 'https://github.com/thekozugroup/Kozu-DSH'
const BRANCH = 'refs/heads/plugins'
const DSH = '/Applications/DeepSeek Harness.app/Contents'
// Else git makes an address up from the name of this Mac.
const AUTHOR = { NAME: 'thekozugroup', EMAIL: '265635778+thekozugroup@users.noreply.github.com' }

const fail = (why) => { throw new Error(why) }
const temporary = mkdtempSync(join(tmpdir(), 'kozu-publish-'))
try {
  const file = process.argv[2] ?? fail('Usage: node publish.mjs <package>.tgz')
  const env = {
    ...process.env, GIT_DIR: execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(),
    GIT_WORK_TREE: temporary, GIT_INDEX_FILE: join(temporary, 'staged'),
    GIT_AUTHOR_NAME: AUTHOR.NAME, GIT_AUTHOR_EMAIL: AUTHOR.EMAIL, GIT_COMMITTER_NAME: AUTHOR.NAME, GIT_COMMITTER_EMAIL: AUTHOR.EMAIL,
  }
  const git = (args, input) => execFileSync('git', args, { cwd: temporary, env, input, encoding: 'utf8', maxBuffer: 1e9 }).trim()

  execFileSync('tar', ['-xzf', resolve(file), '-C', temporary])
  const inside = path => join(temporary, 'package', path)
  const read = path => existsSync(inside(path)) ? JSON.parse(readFileSync(inside(path), 'utf8')) : {}
  const { name, version, description, main, exports = {}, icon = exports['./icon'], engines, dsh } = read('package.json')
  const { title = name, description: about = description } = read('locale/en.json').meta ?? {}
  if (dsh?.bundle?.patch === undefined) fail(`${name} is not a DSH plugin: its package.json has no dsh.bundle.patch.`)
  for (const path of [main, icon, dsh.bundle.patch, ...Object.values(exports)]) {
    if (typeof path === 'string' && !path.includes('*') && !existsSync(inside(path))) fail(`${path} is missing from the package. Build it first.`)
  }
  // The folder is named after the package and never changes: DSH updates a plugin only from the folder it came from.
  const folder = name.split('/').at(-1)

  const tip = git(['ls-remote', 'origin', BRANCH]).split('\t')[0]
  if (tip !== '') git(['fetch', '--quiet', '--no-write-fetch-head', 'origin', BRANCH])
  const index = tip === '' ? { format: 1, title: 'Kozu-DSH', plugins: [] } : JSON.parse(git(['show', `${tip}:index.json`]))
  let plugin = index.plugins.find(entry => entry.name === name)
  if (plugin === undefined) index.plugins.push(plugin = { name, versions: [] })
  if (plugin.versions.some(entry => entry.version === version)) fail(`${name} ${version} is already published. Raise the version in its package.json, and pack it again.`)

  const commit = (message, parent) => git(['commit-tree', git(['write-tree']), ...parent === '' ? [] : ['-p', parent], '-m', message])
  git(['read-tree', ...tip === '' ? ['--empty'] : [tip]])
  renameSync(inside('.'), join(temporary, folder))
  git(['add', '--force', '--all', '--', folder])
  const built = commit(`${title} ${version}`, tip)

  Object.assign(plugin, { title, description: about, icon: icon && `data:image/svg+xml;base64,${readFileSync(join(temporary, folder, icon), 'base64')}` })
  plugin.versions.unshift({
    version, publishTimestamp: Math.floor(Date.now() / 1000), engines: { dsh: engines?.dsh },
    source: { type: 'git', url: REPOSITORY, commit: built, path: folder },
  })
  const text = `${JSON.stringify(index, null, 2)}\n`
  // One bad entry makes DSH refuse the whole index, so DSH itself reads it first.
  execFileSync(`${DSH}/MacOS/DeepSeek Harness`, ['--input-type=module', '--eval', `
    const { parseMarketIndex } = await import(${JSON.stringify(`file://${encodeURI(DSH)}/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-plugin-market-index/lib/index.js`)})
    parseMarketIndex(JSON.parse(await new Response(process.stdin).text()), 'git+${REPOSITORY}.git')`], { input: text, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  const put = (path, content) => git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '--stdin'], content)},${path}`])
  put('index.json', text)
  put('install.sh', readFileSync(join(import.meta.dirname, 'install.sh')))

  // Refused when someone else published meanwhile. Then nothing has changed, and running this again is enough.
  git(['push', '--quiet', 'origin', `${commit(`List ${title} ${version}`, built)}:${BRANCH}`])
  console.log(`Published ${name} ${version}.`)
} catch (error) {
  console.error(error.stderr?.toString().trim() || error.message)
  process.exitCode = 1
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
