import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Config, apply } from '../index.js';

test('configuration defaults do not contain a custom logo', () => {
  const config = Config({});
  assert.equal(config.mode.get(), 'svg');
  assert.equal(config.graphic.get(), 'custom');
  assert.equal(config.svg.get(), '');
  assert.equal(config.textSource.get(), 'custom');
  assert.equal(config.dateFormat.get(), 'YYMMDD');
  assert.equal(Config({ mode: 'text', textSource: 'machine' }).textSource.get(), 'machine');
  assert.equal(Config({ mode: 'text', textSource: 'date', dateFormat: 'YYYY-MM-DD' }).dateFormat.get(), 'YYYY-MM-DD');
  assert.equal(Config({ mode: 'svg', graphic: 'icon', icon: 'dsw-icon-search-outline-regular' }).graphic.get(), 'icon');
  assert.equal(Config({ mode: 'svg', graphic: 'deepseek' }).graphic.get(), 'deepseek');
  for (const value of [{ mode: 'both' }, { textSource: 'other' }, { text: 'x'.repeat(41) }, { svg: 'x'.repeat(65537) }]) {
    assert.throws(() => Config(value));
  }
});

test('date formatting uses each requested local date and time token', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const match = source.match(/function formatDate\(format, date\) \{[\s\S]*?\n    \}/);
  assert.ok(match, 'client date formatter is present');
  const format = runInNewContext(`(${match[0]})`);
  const day = new Date(2026, 11, 27, 7, 8, 9);
  assert.equal(format('YYMMDD', day), '261227');
  assert.equal(format('YYYY-MM-DD HH:mm:ss', day), '2026-12-27 07:08:09');
  assert.equal(format('', day), '261227');
});

test('bundle settings use the existing settings namespace', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(source, /ctx\.configForms\.get\('machine-brand'\)/);
  assert.match(source, /\['plugins\.bundle\.config', BundleSettings, \{ key: '@kozu\/machine-brand'/);
  assert.doesNotMatch(source, /\['plugins\.row\.config', LogoSettings/);
});

test('settings distinguish loading, failed reads, and unavailable values', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const match = source.match(/function settingsStatus\(form, mirror\) \{[\s\S]*?\n    \}/);
  assert.ok(match, 'client settings status is present');
  const status = runInNewContext(`(${match[0]})`);
  const loading = { state: { status: 'loading' } };
  assert.equal(status(loading, { status: 'loading', error: null }), 'loading');
  assert.equal(status(loading, { status: 'idle', error: 'offline' }), 'failed');
  assert.equal(status(loading, { status: 'ready', error: null }), 'unavailable');
  assert.equal(status({ state: { status: 'ready', value: {} } }, { status: 'ready' }), 'ready');
});

test('machine-name resource requires an owner and does not cache', async () => {
  let route;
  let disposed = false;
  const ctx = {
    webServer: { register(value) { route = value; return () => { disposed = true; }; } },
    effect(fn) { this.dispose = fn(); },
  };
  apply(ctx);
  assert.equal(route.auth, 'required');
  const req = new Request('http://localhost/headline/machine-name');
  assert.equal((await route.resource(req)).status, 403);
  assert.equal((await route.resource(req, { principal: { kind: 'viewer' } })).status, 403);
  const response = await route.resource(req, { principal: { kind: 'owner' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok((await response.json()).name.length > 0);
  ctx.dispose();
  assert.equal(disposed, true);
});

test('spaces, completed threads and the space filter', () => {
  let factory;
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'),
    { window: { __ModuleLoader__: { load: value => { factory = value.factory; } } } });
  const { moveProject, stepSpace, completedThreads, spaceCss, projectIconCss } = factory(() => ({})).helpers;
  const plain = value => JSON.parse(JSON.stringify(value));
  const spaces = [{ id: 'a', name: 'A', icon: '🚀', projects: ['p'] }, { id: 'b', name: 'B', icon: '', projects: [] }];
  assert.deepEqual(plain(moveProject(spaces, 'p', 'b').map(space => space.projects)), [[], ['p']]);
  assert.deepEqual(plain(moveProject(spaces, 'p', '').map(space => space.projects)), [[], []]);
  assert.deepEqual([stepSpace(spaces, '', -1), stepSpace(spaces, '', 1), stepSpace(spaces, 'b', 1), stepSpace(spaces, 'gone', 1)], ['', 'a', 'b', 'a']);

  const row = (displayTitle, extra = {}) => ({ displayTitle, updatedAt: displayTitle.length, ...extra });
  const sessions = { ids: ['done', 'busy', 'side', 'old', 'seen'], byId: {
    done: row('done'), busy: row('busy'), side: row('side', { origin: 'side' }), old: row('old'), seen: row('seen') } };
  const unread = { completionUnread: true };
  const statuses = new Map([['done', unread], ['busy', { ...unread, running: true }], ['side', unread], ['old', unread], ['seen', {}]]);
  assert.deepEqual(plain(completedThreads(sessions, statuses, ['old']).map(item => item.id)), ['done']);

  const css = spaceCss(spaces[0], spaces, [{ workspaceId: 'p', sessionIds: ['s1'] }, { workspaceId: 'q', sessionIds: ['s2'] }], ['s1', 's2', 'loose'], 'Empty');
  for (const hidden of ['workspace:q', 'session:s2', 'session:loose', 'workspace:']) assert.ok(css.includes(`[data-row-key="${hidden}"]`), hidden);
  assert.ok(!css.includes('[data-row-key="session:s1"]'));
  assert.ok(css.includes(':not(:has([data-row-key="workspace:p"]))'));
  assert.ok(!css.includes('content: "Empty"'));
  assert.ok(spaceCss(spaces[1], spaces, [], ['loose'], 'Empty').includes('content: "Empty"'));
  const main = spaceCss(undefined, spaces, [{ workspaceId: 'p', sessionIds: ['s1'] }, { workspaceId: 'q', sessionIds: ['s2'] }], ['s1', 's2', 'loose'], 'Empty');
  for (const hidden of ['workspace:p', 'session:s1']) assert.ok(main.includes(`[data-row-key="${hidden}"]`), hidden);
  for (const shown of ['session:s2', 'session:loose']) assert.ok(!main.includes(`[data-row-key="${shown}"]`), shown);
  assert.ok(main.includes(':not(:has([data-row-key="workspace:q"],[data-row-key="workspace:"]))'));
  assert.equal(spaceCss(undefined, [], [{ workspaceId: 'p', sessionIds: ['s1'] }], ['s1'], 'Empty'), '');
  assert.equal(Config({}).spacesView.get(), true);
  assert.deepEqual(plain(Config({ spaces }).spaces.get()), spaces);
  assert.deepEqual(plain(Config({ projectIcons: { p: '🚀' } }).projectIcons.get()), { p: '🚀' });

  const symbol = { attributes: [{ name: 'id', value: 'dsw-icon-x-regular' }, { name: 'viewBox', value: '0 0 16 16' }], innerHTML: '<path d="M0 0"/>' };
  const marks = projectIconCss({ p: '"}x', q: 'dsw-icon-x-regular' }, () => symbol);
  assert.ok(marks.includes('content:"\\"}x"'), 'emoji text cannot leave its CSS string');
  assert.ok(marks.includes('mask:url("data:image/svg+xml,%3Csvg') && marks.includes('viewBox%3D'));
  assert.equal(projectIconCss({ q: 'dsw-icon-gone-regular' }, () => null), '');
});
