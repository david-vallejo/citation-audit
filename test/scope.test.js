import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'citation-test-')), 'test.sqlite');
const { getDb, insert, uuid, now, setCanonical, getCanonical } = await import('../src/db.js');
const S = await import('../src/discovery/scope.js');
const { scopeQueries } = await import('../src/discovery/index.js');
const { runAudit } = await import('../src/audit.js');
const { buildListings, NOT_FOUND, CHECK } = await import('../src/report/listings.js');
const { teamSheetName } = await import('../src/report/teamSheet.js');

test('directory names are read the way people type them', () => {
  assert.deepEqual(S.parseDirectories('Yelp, better business bureau; Yellow Pages\nhttps://www.angi.com/x, local.yahoo.com, yahoo, YELP'), { keys: ['yelp', 'bbb', 'yellowpages', 'angi', 'local.yahoo.com'], unknown: [] });
  assert.deepEqual(S.parseDirectories('Yelp, nonsense'), { keys: ['yelp'], unknown: ['nonsense'] });
  for (const d of S.knownDirectories()) assert.deepEqual(S.parseDirectories(d.label).keys, [d.key], d.label);
});

test('every directory but the two unsearchable ones has a site to search', () => {
  for (const d of S.knownDirectories()) {
    const site = S.siteFor(d.key);
    if (S.UNSEARCHABLE_KEYS.includes(d.key)) assert.equal(site, null); else assert.match(site, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, d.key);
  }
});

test('a page is in scope by directory or by domain', () => {
  assert.ok(S.inScope(['yelp'], 'yelp', 'https://yelp.com/biz/a'));
  assert.ok(S.inScope(['yahoo.com'], 'local.yahoo.com', 'https://local.yahoo.com/info-1'));
  assert.ok(!S.inScope(['yahoo.com'], 'notyahoo.com', 'https://notyahoo.com/x'));
  assert.ok(!S.inScope(['yelp'], 'bbb', 'https://bbb.org/x'));
});

test('presets save, replace, resolve and delete', () => {
  getDb();
  S.savePreset('Standard', ['yelp', 'bbb']);
  assert.equal(S.savePreset('standard', ['yelp']).replaced, true);
  assert.deepEqual(S.resolveScope({ preset: 'STANDARD' }), { keys: ['yelp'], preset: 'standard' });
  assert.deepEqual(S.resolveScope({ only: 'bbb', preset: 'standard' }), { keys: ['bbb'], preset: null });
  assert.equal(S.resolveScope({}), null);
  assert.throws(() => S.resolveScope({ only: 'nonsense' }), /Not a directory/);
  S.deletePreset('standard');
  assert.throws(() => S.resolveScope({ preset: 'standard' }), /No preset/);
});

const makeClient = () => {
  getDb();
  const client = insert('clients', { id: uuid(), slug: `t-${uuid().slice(0, 8)}`, name: 'Red Fence', website: null, place_id: null, sheet_id: null, created_at: now(), updated_at: now() });
  setCanonical(client.id, 'name', 'Red Fence', 'manual', null, { force: true });
  setCanonical(client.id, 'phone', '(937) 555-0100', 'manual', null, { force: true });
  for (const [directory, url] of [['yelp', 'https://yelp.com/biz/red'], ['bbb', 'https://bbb.org/us/oh/dayton/profile/fence/red-0241-1']]) insert('citations', { id: uuid(), client_id: client.id, url, directory, discovered_via: 'test', discovered_at: now(), status: 'active', last_audited_at: null, last_result: null, notes: null, search_snippet: null });
  return client;
};

test('an audit of chosen directories covers only those', async () => {
  const client = makeClient();
  const quiet = { log: () => {}, dryRun: true };
  assert.deepEqual((await runAudit(client, { ...quiet, scope: { keys: ['yelp'] } })).citations.map(c => c.directory), ['yelp']);
  assert.equal((await runAudit(client, quiet)).citations.length, 2);
  const q = scopeQueries(getCanonical(client.id), client, ['yelp', 'local.yahoo.com', 'bing-places']);
  assert.deepEqual(q.map(x => x.match(/site:(\S+)$/)[1]), ['yelp.com', 'local.yahoo.com']);
});

test('the report lists what is missing from the chosen directories only', () => {
  const client = makeClient();
  const scoped = { id: uuid(), client_id: client.id, mode: 'recheck', started_at: '2026-12-29T00:00:00Z', finished_at: now(), directories_json: JSON.stringify({ keys: ['angi', 'local.yahoo.com', 'bing-places'], preset: 'My List' }) };
  insert('audit_runs', scoped);
  const { listings } = buildListings(scoped, client);
  assert.deepEqual(listings.filter(l => l.status === NOT_FOUND).map(l => l.site), ['Angi', 'Yahoo Local']);
  assert.deepEqual(listings.filter(l => l.status === CHECK).map(l => l.site), ['Bing Places']);
  assert.equal(teamSheetName(client, scoped), 'Red-Fence-Listings-To-Fix-My-List-2026-12-29.xlsx');
  assert.equal(teamSheetName(client, { ...scoped, directories_json: null }), 'Red-Fence-Listings-To-Fix-2026-12-29.xlsx');
});

test('the same listing at two addresses is read once, at the address that worked', async () => {
  const { onePerProfile } = await import('../src/discovery/directories.js');
  const c = (directory, url, last_result = null) => ({ directory, url, last_result });
  const desktop = 'https://yelp.com/biz/red', mobile = 'https://m.yelp.com/biz/red';
  assert.deepEqual(onePerProfile([c('yelp', mobile), c('yelp', desktop)]).map(x => x.url), [desktop]);
  assert.deepEqual(onePerProfile([c('yelp', mobile, 'conflict'), c('yelp', desktop, 'unable_to_verify')]).map(x => x.url), [mobile]);
  assert.equal(onePerProfile([c('yelp', desktop), c('yelp', 'https://yelp.com/biz/red-2'), c('houzz', 'https://houzz.com/pro/a'), c('houzz', 'https://houzz.com/pro/b')]).length, 4);
});
