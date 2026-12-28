// Publishes to a repository in a temporary folder. Needs the DSH app. Run: node --test publish.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('publishes one plugin and leaves the others and the checkout alone', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'kozu-publish-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const work = join(folder, 'work')
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '--quiet', '--bare', join(folder, 'origin.git')])
  execFileSync('git', ['init', '--quiet', '-b', 'mine', work])
  git('remote', 'add', 'origin', join(folder, 'origin.git'))
  writeFileSync(join(work, 'staged.txt'), 'mine')
  git('add', 'staged.txt')
  writeFileSync(join(work, 'open.txt'), 'mine')
  const status = git('status', '--short', '--branch')

  const pack = (name, version, more = {}) => {
    const root = join(folder, 'pack', 'package')
    rmSync(root, { recursive: true, force: true })
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(join(root, 'cordis.patch.yml'), '[]')
    writeFileSync(join(root, '.gitignore'), 'bin')
    writeFileSync(join(root, 'bin', version), name, { mode: 0o755 })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version, engines: { dsh: '>=0.4.0-rc.1' }, dsh: { bundle: { patch: './cordis.patch.yml' } }, ...more }))
    execFileSync('tar', ['-czf', join(folder, 'package.tgz'), '-C', join(folder, 'pack'), 'package'])
  }
  const publish = (...plugin) => {
    pack(...plugin)
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, 'publish.mjs'), join(folder, 'package.tgz')], { cwd: work, encoding: 'utf8' })
    return status === 0 ? stdout : assert.match(stderr, /\S/) ?? `refused: ${stderr}`
  }
  const tip = () => git('ls-remote', 'origin', 'refs/heads/plugins').split('\t')[0]
  const show = path => git('show', `${tip()}:${path}`)
  const files = commit => git('ls-tree', '-r', '--format=%(objectmode) %(path)', commit).split('\n')

  assert.match(publish('@kozu/one', '1.0.0'), /Published @kozu\/one 1\.0\.0/)
  const one = JSON.parse(show('index.json')).plugins[0]
  assert.match(publish('@kozu/two', '0.1.0'), /Published/)
  assert.match(publish('@kozu/two', '0.2.0'), /Published/)
  const { plugins } = JSON.parse(show('index.json'))
  assert.deepEqual(plugins[0], one, 'the other plugin keeps its entry')
  assert.deepEqual(plugins[1].versions.map(({ version }) => version), ['0.2.0', '0.1.0'])
  assert.deepEqual(files(tip()).filter(file => /bin/.test(file)), ['100755 one/bin/1.0.0', '100755 two/bin/0.2.0'], 'and its files')
  assert.ok(files(plugins[1].versions[1].source.commit).includes('100755 two/bin/0.1.0'), 'an old version stays installable')

  assert.equal(show('install.sh'), readFileSync(join(import.meta.dirname, 'install.sh'), 'utf8').trim())

  const last = tip()
  assert.match(publish('@kozu/two', '0.2.0'), /already published/)
  assert.match(publish('@kozu/two', '0.3.0', { main: './lib/index.js' }), /lib\/index\.js is missing/)
  assert.match(publish('@kozu/two', '0.3.0', { dsh: {} }), /not a DSH plugin/)
  assert.match(publish('@kozu/two', 'three'), /SemVer/, 'DSH would refuse the index')
  assert.equal(tip(), last, 'a refused one changes nothing')
  assert.equal(git('status', '--short', '--branch'), status)
  assert.equal(git('branch', '--list'), '')
})
