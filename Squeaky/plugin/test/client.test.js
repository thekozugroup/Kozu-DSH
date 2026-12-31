import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, test } from 'node:test'
import { cleanUp, clearCaches, clearTemporary, discard, quietly, remove, restore } from '../client/actions.ts'
import { factsOf, partsOf } from '../client/facts.ts'
import { ago, command, day, last, listed, moment, parent, sayFor, sentences, short, size, sum } from '../client/format.ts'
import { en } from '../client/locales.ts'
import {
  backUpPrompt, cloneCommand, commonCause, exposed, groupOf, loses, matched, removable, said, statement, stays, summary, waitsFor, wrong,
} from '../client/says.ts'
import { Squeaky } from '../client/state.ts'
import { report } from './fakes.js'

const t = (key, params = {}) => {
  assert.ok(Object.hasOwn(en, key), `there are no words for ${key}`)
  return en[key].replace(/\{(\w+)\}/g, (_, name) => { assert.ok(name in params, `${key} needs ${name}`); return String(params[name]) })
}
const mac = sayFor(t, true)
const pc = sayFor(t, false)
const settle = () => new Promise((resolve) => { setImmediate(resolve) })
const plain = text => text.replace(/\s/g, ' ')

const looked = (state, reasons = [], more) => ({ ...report('/work/a', { state, reasons, cacheCount: 0, cacheBytes: 0, ...more }) })
const project = (state, reasons, more) => ({ report: looked(state, reasons, more), problem: null, doing: null, working: false, disk: null })
const waiting = { report: null, problem: null, doing: null, working: false, disk: null }
const reason = (kind, count = 1, names = []) => ({ kind, count, names })
const file = (path, bytes = 10) => ({ path, bytes, folder: false, ignored: true })
const folder = (path, bytes = 10) => ({ path, bytes, folder: true, ignored: true })
const server = more => ({ ...looked('backedUp').server, ...more })
const says = (...args) => statement(mac, looked(...args))

test('sizes read as in Finder', () => {
  assert.deepEqual([0, 1, 999, 1000, 1600, 999_499, 999_500, 48_290_000, 119_000_000, 119_420_000, 999_600_000, 1_234_000_000, 123_456_000_000, 5e15].map(size),
    ['0 bytes', '1 byte', '999 bytes', '1 KB', '2 KB', '999 KB', '1 MB', '48.3 MB', '119 MB', '119.4 MB', '1 GB', '1.23 GB', '123.46 GB', '5,000 TB'])
  assert.deepEqual([sum([]), sum([{ bytes: 1 }, { bytes: 2 }])], [0, 3])
})

test('times read as somebody would say them', () => {
  const now = new Date(2026, 11, 31, 15, 0).getTime()
  const at = (...parts) => new Date(...parts).getTime()
  assert.deepEqual([now + 5000, now - 59_000, now - 60_000, at(2026, 11, 31, 9), at(2026, 11, 30, 23), at(2026, 11, 28), at(2026, 10, 3), at(2025, 10, 3)].map(when => ago(when, now)),
    ['just now', 'just now', '1 minute ago', '6 hours ago', 'yesterday', '3 days ago', 'on Nov 3', 'on Nov 3, 2025'])
  assert.equal(ago(at(2026, 11, 31, 23, 30), at(2027, 0, 1, 0, 30)), '1 hour ago', 'and not yesterday')
  assert.deepEqual([at(2026, 11, 31, 18), at(2027, 0, 1, 9), at(2027, 0, 7, 9)].map(when => plain(moment(when, now))), ['today at 6:00 PM', 'tomorrow at 9:00 AM', 'on Jan 7, 2027 at 9:00 AM'])
  assert.deepEqual([at(2026, 11, 31, 18), at(2027, 0, 1, 0, 5), at(2027, 0, 7, 9)].map(when => day(when, now)), ['today', 'tomorrow', 'on Jan 7, 2027'])
})

test('paths, lists and sentences', () => {
  assert.deepEqual([short('/Users/alex/a', '/Users/alex'), short('/Users/alex', '/Users/alex'), short('/Users/alexa', '/Users/alex')], ['~/a', '~', '/Users/alexa'])
  assert.deepEqual([parent('/a/b'), parent('/a'), last('/a/b'), last('a/b/'), last('b'), last('')], ['/a', '/', 'b', 'b', 'b', ''])
  assert.deepEqual([listed(['a']), listed(['a', 'b']), listed(['a', 'b', 'c'])], ['a', 'a and b', 'a, b and c'])
  assert.deepEqual([mac.names(['a', 'b', 'c']), mac.names(['a', 'b', 'c'], 9), mac.names([], 4), mac.names(['a', 'b'], 1200, 2)], ['a, b, c', 'a, b and 7 more', '', 'a and 1,199 more'])
  assert.deepEqual([sentences('a', false, '', null, 'b.', undefined, 'c'), sentences('a'), sentences('Well…', 'b'), sentences(false)], ['a. b. c', 'a', 'Well… b', ''])
  assert.equal(command('git', 'clone', 'https://x.example/a.git', '/Users/al ex/it\'s', '$(rm)'), 'git clone https://x.example/a.git \'/Users/al ex/it\'\\\'\'s\' \'$(rm)\'')
})

test('the words fit the computer', () => {
  assert.deepEqual([mac('reveal'), pc('reveal')], ['Show in Finder', 'Show in the file manager'])
  assert.match(wrong(mac, { code: 'unreadable', message: '' }), /System Settings/)
  for (const key of Object.keys(en).filter(key => key.endsWith('.mac'))) assert.ok(Object.hasOwn(en, key.replace(/mac$/, 'pc')), key)
  for (const key of Object.keys(en).filter(key => key.endsWith('.one'))) assert.ok(Object.hasOwn(en, key.replace(/one$/, 'other')), key)
  // Whoever has no Mac reads nothing about one.
  for (const [key, text] of Object.entries(en)) if (!key.endsWith('.mac')) assert.doesNotMatch(text, /\bMac\b|macOS|Finder/, key)
  for (const [key, text] of Object.entries(en)) assert.doesNotMatch(text, /'|"|\.\.\.| {2}| $|e\.g\./, key)
})

/** The members of a union in types.ts. */
const types = readFileSync(new URL('../client/types.ts', import.meta.url), 'utf8')
const union = name => [...new RegExp(`type ${name} =([^\\n]*(?:\\n {2}\\|[^\\n]*)*)`).exec(types)[1].matchAll(/'(\w+)'/g)].map(match => match[1])

test('there are words for all that can be found or go wrong', () => {
  assert.equal(union('Kind').length, 22)
  for (const say of [mac, pc]) {
    for (const kind of union('Kind')) {
      for (const count of [1, 2]) assert.match(statement(say, looked('notBackedUp', [reason(kind, count, ['a', 'b'].slice(0, count))])), /^(macOS|[A-Z0-9a]).*\.$/, kind)
      assert.match(statement(say, looked('unknown', [reason(kind, 2)])), /\.$/, `${kind} without names`)
      assert.ok(Array.isArray(factsOf(say, looked('notBackedUp', [reason(kind, 2, ['a', 'b'])]), 0)))
    }
    for (const one of union('State')) assert.match(statement(say, looked(one, [reason('commits')])), /\.$/, one)
    for (const one of union('Stays')) assert.match(stays(say, looked('backedUp', [], { stays: one, partOf: '/work/whole' })), /^It has to stay here\. (It|Another|DeepSeek|The) .*\.$/, one)
    for (const code of [...union('ErrorCode'), 'unreachable']) assert.match(wrong(say, { code, message: 'Xcode' }), /\.$| Xcode$/, code)
    for (const why of /why: ((?:'\w+'(?: \| )?)+)/.exec(types)[1].match(/\w+/g)) assert.match(waitsFor(say, { title: 'a', path: '/a', why }), /^(Its?|Some) .*\.$/, why)
  }
  assert.equal(stays(mac, looked('backedUp', [], { stays: 'part', partOf: '/work/whole' })), 'It has to stay here. It is part of the larger project whole.')
  assert.equal(stays(mac, looked('backedUp', [], { stays: 'checkout', checkoutOf: '/work/first' })), 'It has to stay here. It is a second checkout of first. Remove it with Git.')
  assert.equal(wrong(mac, { code: 'busy', message: 'Squeaky' }), en.busySelf)
  assert.doesNotMatch(wrong(mac, { code: 'internal', message: '' }), /\s$/)
  for (const match of ['same', 'ahead', 'behind', 'diverged', 'missing', 'unknown']) assert.notEqual(matched(mac, looked('unknown', [], { server: server({ match, ahead: 1, behind: 2 }) })), '')
  assert.equal(matched(mac, looked('backedUp', [], { server: null })), '')
})

test('one line sums up all projects', () => {
  const [yes, no, unknown, nothing] = ['backedUp', 'notBackedUp', 'unknown', 'empty'].map(state => project(state))
  const line = (...projects) => summary(mac, projects)
  assert.equal(line(yes, yes, no), '2 of 3 projects are fully backed up')
  assert.equal(line(yes, yes), 'All 2 projects are fully backed up')
  assert.equal(line(no, project('noGit')), 'None of your 2 projects is fully backed up')
  assert.equal(line(yes), 'Your project is fully backed up')
  assert.equal(line(no), 'Your project is not fully backed up')
  // Those that nobody can tell anything about are not counted, and "all" would not be true.
  assert.equal(line(yes, yes, unknown), '2 projects are fully backed up')
  assert.equal(line(yes, unknown, nothing), '1 project is fully backed up')
  assert.equal(line(no, unknown), '1 project is not fully backed up')
  assert.equal(line(yes, no, no, unknown, waiting), '1 of 3 projects are fully backed up')
  assert.equal(line(unknown, unknown, nothing), 'Your projects could not be checked')
  assert.equal(line(unknown), 'Your project could not be checked')
  assert.equal(line(nothing, nothing), 'There is nothing to back up yet')
  assert.equal(line(waiting, waiting), 'Checking…')
  assert.equal(summary(mac, Array.from({ length: 1200 }, () => yes)), 'All 1,200 projects are fully backed up')
})

test('one line says how a project is', () => {
  assert.equal(says('backedUp'), 'Everything committed is on github.com.')
  assert.equal(says('backedUp', [], { hosts: ['github.com', 'git.example'], server: null }), 'Everything committed is on github.com and git.example.')
  assert.equal(says('backedUp', [], { hosts: [], server: null }), 'Everything committed is on a server.')
  assert.equal(says('backedUp', [], { private: [file('.env')] }), 'Everything committed is on github.com. 1 private file is only on this Mac.')
  assert.equal(says('backedUp', [], { private: [file('.env')], onlyHere: [file('a'), file('b')], onlyHereCount: 2, tags: ['v1'] }),
    'Everything committed is on github.com. 1 private file, 2 ignored files and 1 tag are only on this Mac.')
  assert.equal(says('backedUp', [], { private: [folder('keys')], onlyHere: [folder('dist', 55_000_000), file('a')], onlyHereCount: 1200 }),
    'Everything committed is on github.com. 1 private folder and 1,200 ignored files and folders (55 MB) are only on this Mac.')
  assert.equal(says('notBackedUp', [reason('changed')]), '1 changed file is only on this Mac.')
  assert.equal(statement(pc, looked('notBackedUp', [reason('untracked', 3), reason('commits', 1200), reason('stash')])), '1,200 commits, 3 new files and 1 stash are only on this computer.')
  assert.equal(says('notBackedUp', [reason('commits', 2), reason('noServer')]), 'It is not connected to a server like GitHub. 2 commits are only on this Mac.')
  assert.equal(says('notBackedUp', [reason('unfinished', 1, ['merge'])]), 'A merge is not finished.')
  assert.equal(says('notBackedUp', [reason('inside', 1, ['vendor/lib'])]), 'The project vendor/lib inside it is not backed up.')
  assert.equal(says('notBackedUp', [reason('inside', 1, ['.agents/worktrees/fix-login'])]), 'Work in the worktree fix-login is not backed up.')
  assert.equal(says('notBackedUp', [reason('inside', 2, ['.agents/worktrees/fix-login', '.agents/worktrees/b'])]), 'Work in 2 worktrees is not backed up.')
  assert.equal(says('notBackedUp', [reason('inside', 2, ['.agents/worktrees/fix-login', 'vendor/lib'])]), '2 projects inside it are not backed up.')
  assert.equal(says('missing'), 'The folder is no longer there.')
  assert.equal(statement(mac, looked('missing'), 'Backup SSD'), 'It is on the disk “Backup SSD”, which is not connected.')
})

test('it is said which server did not answer', () => {
  const two = { server: server({ match: 'unknown' }), hosts: [] }
  assert.equal(says('unknown', [reason('offline', 1, ['git.example'])], two), 'git.example cannot be reached. Check your connection, then check again.')
  assert.equal(says('unknown', [reason('refused', 1, ['git.example', 'github.com'])], two), 'git.example and github.com did not let Git in. Sign in there on this Mac, then check again.')
  assert.equal(says('unknown', [reason('offline')], two), 'github.com cannot be reached. Check your connection, then check again.')
  assert.equal(says('unknown', [reason('offline')], { server: null }), 'The server cannot be reached. Check your connection, then check again.')
  // The branch here belongs to a server that may well have answered.
  assert.equal(matched(mac, looked('unknown', [reason('offline', 1, ['git.example'])], two)), 'Not asked yet')
  assert.equal(matched(mac, looked('unknown', [reason('stash'), reason('unreadable', 1, ['github.com'])], two)), 'Not asked yet')
  assert.equal(matched(mac, looked('unknown', [reason('offline', 1, ['github.com'])], two)), 'No answer')
  assert.equal(matched(mac, looked('unknown', [reason('refused')], two)), 'No answer')
  const gone = { server: server({ match: 'missing' }) }
  assert.deepEqual([matched(mac, looked('backedUp', [], gone)), matched(mac, looked('notBackedUp', [reason('commits')], gone))], ['This branch is not there, but its commits are', 'This branch is not there'])
  assert.deepEqual([[1, 0], [2, 0]].map(([ahead]) => matched(mac, looked('notBackedUp', [], { server: server({ match: 'ahead', ahead }) }))), ['1 commit is not there yet', '2 commits are not there yet'])
})

test('a row also says what happens right now', () => {
  const row = (project, more) => said(mac, { ...project, ...more })
  const safe = project('backedUp')
  const unsafe = project('notBackedUp', [reason('changed')])
  assert.deepEqual([row(waiting), row(waiting, { doing: 'checking' }), row(waiting, { problem: { code: 'git', message: 'x' } })], ['Waiting to be checked…', 'Checking…', ''])
  assert.deepEqual([row(safe, { doing: 'removing' }), row(safe, { doing: 'clearing' }), row(safe, { doing: 'checking' })], ['Moving to the Trash…', 'Clearing…', 'Everything committed is on github.com.'])
  assert.equal(row(safe, { working: true }), 'A thread is working in it. It is checked again when the thread is done.')
  assert.equal(row(unsafe, { working: true }), '1 changed file is only on this Mac. A thread is working in it.')
  assert.equal(row(project('backedUp', [], { stays: 'holdsProject' })), 'Everything committed is on github.com. It has to stay here. Another project is inside it.')
  assert.equal(row(project('notBackedUp', [reason('changed')], { stays: 'part', partOf: '/work/whole' })), '1 changed file is only on this Mac.')
  assert.equal(row(project('missing'), { disk: 'Backup SSD' }), 'It is on the disk “Backup SSD”, which is not connected.')
})

test('what keeps all projects from being checked is said once', () => {
  const offline = host => project('unknown', [reason('offline', 1, [host])])
  assert.equal(commonCause(mac, [offline('github.com'), offline('github.com')]), 'github.com cannot be reached. Check your connection, then check again.')
  assert.match(commonCause(mac, [1, 2].map(() => project('unknown', [reason('refused', 1, ['github.com'])]))), /did not let Git in/)
  assert.equal(commonCause(mac, [offline('github.com')]), null)
  assert.equal(commonCause(mac, [project('backedUp'), project('backedUp')]), null)
  assert.equal(commonCause(mac, [offline('github.com'), offline('git.example')]), null)
  assert.equal(commonCause(mac, [offline('github.com'), project('unknown', [reason('offline', 1, ['github.com']), reason('unreadable')])]), null)
  assert.equal(commonCause(mac, [offline('github.com'), { ...waiting, problem: { code: 'git', message: 'x' } }]), null)
  assert.equal(commonCause(mac, [project('unknown', [reason('unreadable')]), project('unknown', [reason('unreadable')])]), null)
})

test('a key that is in Git is told', () => {
  const pushed = count => looked('backedUp', [], { exposed: Array.from({ length: count }, (_, index) => `${index}.pem`) })
  assert.deepEqual([exposed(mac, null), exposed(mac, pushed(0)), exposed(mac, pushed(1)), exposed(mac, pushed(3)), exposed(mac, pushed(12))],
    [null, null, '1 private file is in Git.', '3 private files are in Git.', '12+ private files are in Git.'])
})

test('only what is backed up and may go can be chosen', () => {
  assert.deepEqual(['backedUp', 'notBackedUp', 'unknown', 'noGit', 'empty', 'missing'].map(one => [groupOf(project(one)), removable(project(one))]),
    [['backedUp', true], ['notBackedUp', false], ['unknown', false], ['notBackedUp', false], ['nothing', false], ['unknown', false]])
  assert.equal(removable(project('backedUp', [], { stays: 'home' })), false)
  assert.equal(removable({ ...project('backedUp'), working: true }), false)
  assert.deepEqual([groupOf(waiting), groupOf({ ...waiting, problem: { code: 'busy' } }), removable(waiting)], ['waiting', 'unknown', false])
})

test('the question names everything that would be gone, the largest first', () => {
  assert.deepEqual(loses(mac, looked('backedUp')), [])
  assert.deepEqual(loses(mac, looked('backedUp', [], {
    onlyHere: [folder('dist', 55_000_000), folder('empty', 0), file('film.mov', 2_000_000), file('notes.txt')], onlyHereCount: 4, private: [file('.env'), folder('keys', 40)], tags: ['v1'],
    snapshots: { count: 3, bytes: 0, names: ['refs/tool'] }, traces: { count: 9, bytes: 9, names: ['a.log'] },
  })), ['dist/ (55 MB)', 'empty/', 'film.mov (2 MB)', 'notes.txt', '.env', 'keys/ (40 bytes)', 'tag v1', '3 commits that other tools keep'])
  // The engine names 200 of them at most.
  assert.deepEqual(loses(mac, looked('backedUp', [], { onlyHere: [file('a')], onlyHereCount: 1301, private: [file('.env')] })), ['a', '1,300 smaller files', '.env'])
  assert.deepEqual(loses(mac, looked('backedUp', [], { snapshots: { count: 1, bytes: 0, names: [] } })), ['1 commit that another tool keeps'])
})

test('the details say what there is, and nothing about what there is not', () => {
  const now = new Date(2026, 11, 31, 15, 0).getTime()
  const facts = (...args) => factsOf(mac, looked(...args), now).map(({ key, id, what, note, action }) => [key.replace('fact.', ''), ...id === undefined ? [] : [id], what, ...note === undefined ? [] : [note], ...action === undefined ? [] : [`(${action})`]])
  const old = { commit: { id: 'c1', at: now - 3_600_000, subject: 'Add login' }, push: { id: 'c0', at: now - 60_000 } }
  assert.deepEqual(facts('backedUp', [], old), [
    ['commit', 'c1', 'Add login, 1 hour ago'], ['push', 'c0', '1 minute ago'], ['server', 'c1', 'Same commit as this Mac', 'github.com/alex/a, branch main'],
  ])
  assert.deepEqual(facts('notBackedUp', [{ ...reason('untracked', 14, ['a', 'b', 'c', 'd', 'e', 'f', 'g']), detail: undefined }, reason('commits', 2, ['main']), reason('stash', 3), reason('noServer')], { ...old, push: null, server: null }).slice(1), [
    ['push', null, 'None recorded on this Mac'], ['untracked', 'a, b, c, d, e and 9 more', '(countPrivate)'], ['commits', '2 commits on main'],
  ])
  assert.deepEqual(facts('notBackedUp', [reason('noCommits')], { commit: null, push: null, server: null }), [['commit', 'None yet']])
  assert.deepEqual(facts('unknown', [{ ...reason('closed'), detail: 'Operation not permitted' }], { commit: null, push: null, server: null }), [['said', 'Operation not permitted']], 'and not that there are no commits')
  assert.deepEqual(facts('noGit', [], { commit: null, push: null, server: null }), [], 'so there is no arrow')
  assert.deepEqual(facts('notBackedUp', [reason('unfinished', 1, ['merge']), reason('changed', 2)], { commit: null, server: null }), [], 'the sentence says it all')
  assert.deepEqual(facts('notBackedUp', [reason('untracked', 1, ['.agents/worktrees/x'])], { commit: null, server: null }), [['untracked', '.agents/worktrees/x', '(countPrivate)']])
  assert.deepEqual(facts('notBackedUp', [reason('inside', 2, ['.agents/worktrees/x', '.agents/worktrees/y'])], { commit: null, server: null }), [['worktrees', 'x, y']])
  assert.deepEqual(facts('backedUp', [], {
    commit: null, server: null, exposed: ['old.pem'], private: [file('.env')], onlyHere: [folder('dist', 55_000_000)], onlyHereCount: 1, tags: ['v1'], snapshots: { count: 1, bytes: 0, names: ['refs/tool'] },
    traces: { count: 2, bytes: 3_000_000, names: ['a.log', 'b.log'] }, scratch: [file('tmp_a.py')], caches: [folder('node_modules', 9_000_000), folder('.next', 1_000_000)], cacheCount: 2, cacheBytes: 10_000_000,
  }), [
    ['exposed', 'old.pem', 'Everyone who can read the project can read these. Replace the keys and passwords in them.'],
    ['private', '.env', 'Never commit these. Keep a copy somewhere safe before you remove the project.'],
    ['ignored', 'dist/ (55 MB)', 'Git was told to leave these out, so they are only on this Mac.'],
    ['tags', 'v1', 'Their commits are on the server.'],
    ['snapshots', '1 commit under refs/tool', 'Other tools keep them on this Mac only, under names of their own.'],
    ['traces', 'a.log, b.log', '3 MB'],
    ['scratch', 'tmp_a.py', 'Their names look like leftovers of a test.', '(discard)'],
    ['caches', 'node_modules/ (9 MB), .next/ (1 MB)', '10 MB in all', '(clear)'],
  ])
  const many = Array.from({ length: 12 }, (_, index) => `branch-${index}`)
  assert.deepEqual(facts('notBackedUp', [reason('commits', 99, many)], { commit: null, server: null }), [['commits', '99 commits on branch-0, branch-1, branch-2, branch-3, branch-4 and others']])
})

const tidied = more => ({ threads: [], projects: [], caches: [], leftovers: { count: 0, bytes: 0 }, waiting: [], later: 0, ...more })
test('a cleanup is told part by part', () => {
  assert.deepEqual(partsOf(mac, 'goes', tidied()), [])
  const all = tidied({
    threads: [{ title: 'Fix login', project: 'atlas' }, { title: 'Untitled', project: null }], projects: [{ title: 'old', path: '/old', bytes: 5000 }],
    caches: [{ title: 'web', path: '/web', bytes: 3000 }, { title: 'api', path: '/api', bytes: 0 }], leftovers: { count: 2, bytes: 7 },
  })
  assert.deepEqual(partsOf(mac, 'goes', all), [
    { text: '2 archived threads are deleted for good', bytes: 0, items: [{ title: 'Fix login', beside: 'atlas' }, { title: 'Untitled', beside: '' }] },
    { text: '1 archived project goes to the Trash', bytes: 5000, items: [{ title: 'old', beside: '5 KB' }] },
    { text: 'Caches of 2 projects are cleared', bytes: 3000, items: [{ title: 'web', beside: '3 KB' }, { title: 'api', beside: '' }] },
    { text: 'Old logs and temporary folders are cleared', bytes: 7, items: [] },
  ])
  assert.deepEqual(partsOf(mac, 'did', all).map(({ text }) => text), ['2 threads deleted', '1 project moved to the Trash', 'Caches of 2 projects cleared', 'Old logs and temporary folders cleared'])
  const waits = more => waitsFor(mac, { title: 'a', path: '/a', ...more })
  assert.equal(waits({ why: 'private', names: ['notes.txt'], count: 1 }), 'notes.txt is only on this Mac.')
  assert.equal(waits({ why: 'private', names: ['a', 'b', 'c'], count: 9 }), 'a, b and 7 more are only on this Mac.')
  assert.equal(waits({ why: 'synced', service: 'Dropbox' }), 'It is in Dropbox, so it would also disappear from your other devices.')
  assert.equal(waits({ why: 'failed', problem: { code: 'busy', message: 'Xcode' } }), 'It is in use by Xcode. Quit that first.')
})

test('there is a way back from an empty Trash, and out of missing work', () => {
  assert.equal(cloneCommand({ host: 'github.com', project: 'alex/a', branch: 'feature/x', address: 'git@github.com:alex/a.git' }, '/Users/alex/My work/a'),
    'git clone --branch feature/x -- git@github.com:alex/a.git \'/Users/alex/My work/a\'')
  const prompt = backUpPrompt(mac, looked('notBackedUp', [reason('commits', 2), reason('noServer')]))
  assert.match(prompt, /^Back this project up, so that nothing is only on this Mac\./)
  assert.match(prompt, /What Squeaky found: It is not connected to a server like GitHub\. 2 commits are only on this Mac\.$/)
})

// The state that outlives the page.
let squeaky, asked, answers, marks
const view = (revision, more) => ({ ok: true, value: { revision, mac: true, projects: [], checking: null, cleanup: { running: false }, ...more } })
beforeEach(() => {
  globalThis.document = { visibilityState: 'visible' }
  marks = false
  asked = []
  answers = { view: async ({ seen }) => seen === 'r1' ? { ok: true, value: { revision: 'r1' } } : view('r1') }
  squeaky = new Squeaky((method, params) => { asked.push([method, params]); return answers[method](params) }, () => marks)
})
afterEach(() => { squeaky.close(); delete globalThis.document })

test('the page asks when it opens, often while something happens, and not once it is closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let told = 0
  squeaky.subscribe(() => { told++ })
  const close = squeaky.open()
  await settle()
  assert.deepEqual([asked, told, squeaky.getSnapshot().view.revision], [[['view', { seen: undefined, looking: true, open: true }]], 1, 'r1'])
  t.mock.timers.tick(30_000)
  await settle()
  assert.deepEqual([asked[1], told], [['view', { seen: 'r1', looking: false, open: true }], 1], 'nothing was new, so nothing is drawn again')
  answers.view = async () => view('r2', { checking: { done: 0, of: 2 } })
  t.mock.timers.tick(30_000)
  await settle()
  t.mock.timers.tick(800)
  await settle()
  assert.equal(asked.length, 4)
  close()
  t.mock.timers.tick(600_000)
  await settle()
  assert.equal(asked.length, 4)
})

test('it asks often as long as something goes on, and one time for all who want to know', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  squeaky.open()
  await settle()
  const count = async (ms) => { asked = []; t.mock.timers.tick(ms); await settle(); return asked.length }
  await squeaky.refresh()
  await squeaky.refresh()
  assert.equal(await count(30_000), 1)
  const going = [{ projects: [{ doing: null }, { doing: 'clearing' }] }, { cleanup: { running: true } }, { checking: { done: 1, of: 2 } }]
  for (const [index, more] of going.entries()) {
    answers.view = async () => view(`busy${index}`, more)
    await squeaky.refresh()
    assert.deepEqual([await count(799), await count(1)], [0, 1], JSON.stringify(more))
  }
  answers.view = async () => view('quiet', { projects: [{ doing: null }] })
  await squeaky.refresh()
  assert.deepEqual([await count(29_999), await count(1)], [0, 1])

  // While something is done, the page shows how it goes, and then what came of it.
  const { promise, resolve } = Promise.withResolvers()
  answers['caches.clear'] = () => promise
  const cleared = clearCaches(squeaky, mac, ['a'])
  await settle()
  assert.deepEqual([asked.map(([method]) => method), await count(800)], [['view', 'caches.clear', 'view'], 1])
  answers.view = async () => view('done')
  resolve({ ok: true, value: { done: [], failed: [], bytes: 0, freed: 0, kept: [] } })
  let told
  squeaky.subscribe(() => { if (notice() !== null) told ??= squeaky.getSnapshot().view.revision })
  await cleared
  assert.deepEqual([told, await count(29_999)], ['done', 0])
})

test('who does not listen any more hears nothing', async () => {
  let told = 0
  const end = squeaky.subscribe(() => { told++ })
  await squeaky.refresh()
  end()
  squeaky.tell({ text: 'x', good: true })
  assert.equal(told, 1)
})

test('without a page it only asks for the marks in the sidebar, and never in a hidden window', async () => {
  squeaky.notice()
  assert.equal(asked.length, 0)
  marks = true
  document.visibilityState = 'hidden'
  squeaky.notice()
  assert.equal(asked.length, 0)
  document.visibilityState = 'visible'
  squeaky.notice()
  await settle()
  assert.deepEqual(asked, [['view', { seen: undefined, looking: false, open: false }]], 'what only the page shows costs more')
})

test('a change while an answer is on its way is asked for once more', async () => {
  const gates = []
  answers.view = () => new Promise((resolve) => { gates.push(resolve) })
  const first = squeaky.refresh()
  void squeaky.refresh()
  void squeaky.refresh(true)
  gates.shift()(view('r1'))
  await settle()
  gates.shift()(view('r2'))
  await first
  assert.deepEqual([asked.map(([, { looking }]) => looking), squeaky.getSnapshot().view.revision], [[false, true], 'r2'])
})

test('a failed answer keeps what is known', async () => {
  await squeaky.refresh()
  answers.view = () => { throw new Error('HTTP 502') }
  await squeaky.refresh()
  assert.deepEqual([squeaky.getSnapshot().view.revision, squeaky.getSnapshot().problem], ['r1', { code: 'unreachable', message: 'HTTP 502' }])
  answers.view = async () => view('r3')
  await squeaky.refresh()
  assert.equal(squeaky.getSnapshot().problem, null)
})

const notice = () => squeaky.getSnapshot().notice
const outcome = more => async () => ({ ok: true, value: { done: [], failed: [], bytes: 0, freed: 0, kept: [], ...more } })
const failed = (title, code, message = '') => ({ id: title, title, code, message })
const removed = title => ({ id: `r-${title}`, title })

test('a removal can be undone from its message', async () => {
  answers.remove = outcome({ done: [removed('A'), removed('B')] })
  answers.restore = outcome({ done: [removed('A'), removed('B')] })
  await remove(squeaky, mac, [{ id: 'a', title: 'A', report: { seen: 's' } }, { id: 'b', title: 'B', report: null }])
  assert.deepEqual(asked.find(([method]) => method === 'remove')[1], { items: [{ id: 'a', seen: 's' }, { id: 'b', seen: '' }] })
  assert.deepEqual([notice().text, notice().good], ['2 projects are in the Trash', true])
  notice().undo()
  await settle()
  await settle()
  assert.deepEqual(asked.find(([method]) => method === 'restore')[1], { ids: ['r-A', 'r-B'] })
  assert.equal(notice().text, '2 projects are back')
})

test('a removal that worked in part says both, and undoes what it did', async () => {
  answers.remove = outcome({ done: [removed('A')], failed: [failed('B', 'busy', 'Xcode')], kept: [{ path: '/built/A', code: 'busy', message: 'Xcode' }] })
  answers.restore = outcome({ done: [removed('A')], failed: [] })
  await remove(squeaky, mac, [{ id: 'a', title: 'A', report: null }, { id: 'b', title: 'B', report: null }])
  assert.deepEqual([notice().text, notice().good], ['“A” is in the Trash. “B” was not moved. It is in use by Xcode. Quit that first. Xcode is open, so its build files stay.', false])
  notice().undo()
  await settle()
  await settle()
  assert.deepEqual(asked.find(([method]) => method === 'restore')[1], { ids: ['r-A'] })
  assert.equal(notice().text, '“A” is back')
  answers.remove = outcome({ failed: [failed('A', 'no_trash'), failed('B', 'working')] })
  await remove(squeaky, mac, [{ id: 'a', title: 'A', report: null }, { id: 'b', title: 'B', report: null }])
  assert.deepEqual([notice().text, notice().undo], ['2 projects were not moved. The list says why.', undefined])
  // The host does not know the title of one that somebody took off the list.
  answers.remove = outcome({ failed: [{ id: 'a', title: '', code: 'missing', message: '' }] })
  await remove(squeaky, mac, [{ id: 'a', title: 'A', report: null }])
  assert.equal(notice().text, '“A” was not moved. It is no longer there.')
})

test('what did not work is said, with the reason', async () => {
  answers.restore = outcome({ failed: [failed('A', 'refused'), failed('B', 'refused')] })
  await restore(squeaky, mac, [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
  assert.match(notice().text, /^2 projects could not be put back\. macOS lets only Finder/)
  answers.restore = outcome({ done: [removed('A')], failed: [failed('B', 'exists')] })
  await restore(squeaky, mac, [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
  assert.deepEqual([notice().text, notice().good], ['“A” is back. “B” could not be put back. Something else is in its place now.', false])
  answers.restore = outcome({ done: [removed('A')] })
  await restore(squeaky, mac, [{ id: 'a', title: 'A' }])
  assert.deepEqual([notice().text, notice().good], ['“A” is back', true])
  answers.restore = async () => { throw new Error('gone') }
  await restore(squeaky, mac, [{ id: 'a', title: 'A' }])
  assert.match(notice().text, /^“A” could not be put back\. .*did not answer/)
  await restore(squeaky, mac, [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
  assert.match(notice().text, /^2 projects could not be put back\. .*did not answer/)
  answers['temporary.clear'] = async () => ({ ok: false, error: { code: 'internal', message: 'x' } })
  await clearTemporary(squeaky, mac)
  assert.equal(notice().good, false)
  answers['caches.clear'] = async () => { throw new Error('gone') }
  await clearCaches(squeaky, mac, ['a'])
  assert.match(notice().text, /did not answer/)
  answers.reveal = async () => ({ ok: false, error: { code: 'missing', message: 'x' } })
  await quietly(squeaky, mac, 'reveal', { id: 'a' })
  assert.deepEqual([notice().text, notice().good], ['It is no longer there.', false])
})

test('it is told what went away', async () => {
  const caches = async (more) => { answers['caches.clear'] = outcome(more); await clearCaches(squeaky, mac, ['a']); return [notice().text, notice().good] }
  assert.deepEqual(await caches({ done: [removed('A')], freed: 5000 }), ['5 KB of caches cleared in “A”', true])
  assert.deepEqual(await caches({ done: [removed('A'), removed('B')], freed: 5000, failed: [failed('C', 'busy', 'node')] }), ['5 KB of caches cleared in 2 projects. Caches of “C” stay. It is in use by node. Quit that first.', false])
  assert.deepEqual(await caches({ done: [removed('A')], kept: [{ path: 'target', code: 'busy', message: 'cargo' }] }), ['target: It is in use by cargo. Quit that first.', false])
  assert.deepEqual(await caches({ done: [removed('A')] }), ['There was nothing to clear', true])
  assert.deepEqual(await caches({ failed: [failed('A', 'busy_unknown'), failed('B', 'busy_unknown')] }), ['Caches of 2 projects stay. It cannot be told whether a program uses it. Try again later.', false])

  const files = async (value) => { answers.discard = async () => ({ ok: true, value: { bytes: 1, ...value } }); await discard(squeaky, mac, { id: 'a', title: 'A' }, ['tmp_a.py']); return [notice().text, notice().good] }
  assert.deepEqual(await files({ gone: ['tmp_a.py', 'tmp_b.py'], kept: [] }), ['2 files of “A” are in the Trash', true])
  assert.deepEqual(await files({ gone: ['tmp_a.py'], kept: [{ path: 'tmp_b.py', code: 'changed', message: '' }] }), ['1 file of “A” is in the Trash. tmp_b.py: Its files have changed meanwhile. Look at it again first.', false])
  assert.deepEqual(await files({ gone: [], kept: [{ path: 'tmp_b.py', code: 'changed', message: '' }] }), ['tmp_b.py: Its files have changed meanwhile. Look at it again first.', false])

  const temporary = async (value) => { answers['temporary.clear'] = async () => ({ ok: true, value }); await clearTemporary(squeaky, mac); return [notice().text, notice().good] }
  assert.deepEqual(await temporary({ count: 2, bytes: 4000 }), ['2 temporary folders cleared, 4 KB', true])
  assert.deepEqual(await temporary({ count: 0, bytes: 0 }), ['The folders of threads that are working stay.', false])

  let gone = 0
  const cleaned = async (value) => { answers['cleanup.use'] = async () => ({ ok: true, value: { failed: [], ...value } }); await cleanUp(squeaky, mac, 't1', () => { gone++ }); return [notice().text, notice().good] }
  assert.deepEqual(await cleaned({ bytes: 4000 }), ['Cleanup finished, 4 KB freed', true])
  assert.deepEqual(await cleaned({ bytes: 0, failed: [failed('x', 'internal')] }), ['Cleanup finished. 1 thing could not be removed.', false])
  answers['cleanup.use'] = async () => ({ ok: false, error: { code: 'expired', message: '' } })
  await cleanUp(squeaky, mac, 't1', () => { gone++ })
  assert.deepEqual([notice().text, gone], ['This was shown too long ago. Look at it again first.', 3])
})
