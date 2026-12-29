import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'citation-test-')), 'test.sqlite');
const { getDb, insert, uuid, now, setCanonical } = await import('../src/db.js');
const { profileKey, FIX, CHECK, CORRECT } = await import('../src/report/listings.js');
const { hoursDiff, teamName, statusOptions, teamRows, buildTeamSheet } = await import('../src/report/teamSheet.js');

test('only the days that differ are shown, with runs of days joined', () => {
  const right = 'Mon 7am-4pm; Tue 7am-4pm; Wed 7am-4pm; Thu 7am-4pm; Fri 7am-4pm; Sat 8am-12pm; Sun Closed';
  assert.deepEqual(hoursDiff(right.replace('Sat 8am-12pm', 'Sat Closed'), right), { found: 'Sat Closed', expected: 'Sat 8am-12pm' });
  assert.deepEqual(hoursDiff('Mon 7am-5pm; Tue 7am-5pm; Wed 7am-5pm; Sun ?', right), { found: 'Mon-Wed 7am-5pm', expected: 'Mon-Wed 7am-4pm' });
  assert.equal(hoursDiff(right, right), null);
});

test('statuses use the client name', () => {
  assert.equal(teamName({ name: 'Red Fence, LLC' }), 'Red Fence');
  assert.equal(teamName({ name: 'Red Fence, LLC' }, 'Red'), 'Red');
  assert.deepEqual(statusOptions('TPM'), ['Need TPM Team', 'Need Clarification', 'Complete - Validated by DC Team']);
});

test('one profile at two addresses is one listing, two profiles are two', () => {
  assert.equal(profileKey('yelp', 'https://m.yelp.com/biz/red-fence-dayton'), profileKey('yelp', 'https://yelp.com/biz/red-fence-dayton?osq=x'));
  assert.equal(profileKey('mapquest', 'https://mapquest.com/us/ohio/red-fence-674687205'), profileKey('mapquest', 'https://mapquest.com/us/ohio/red-and-fence-674687205'));
  assert.notEqual(profileKey('mapquest', 'https://mapquest.com/us/ohio/red-fence-674687205'), profileKey('mapquest', 'https://mapquest.com/us/ohio/red-fence-699360603'));
  assert.equal(profileKey('bbb', 'https://bbb.org/us/oh/dayton/profile/fence/red-0241-236091645/complaints'), profileKey('bbb', 'https://bbb.org/us/oh/troy/profile/fence/red-0241-236091645'));
  assert.equal(profileKey('bbb', 'https://bbb.org/us/oh/dayton/profile/fence/red-0241-236091645/addressId/123'), null);
  assert.equal(profileKey('houzz', 'https://houzz.com/pro/red'), null);
});

test('an old duplicate next to a correct listing is marked for removal', () => {
  const at = city => `1 Main St, ${city}, OH 45402`;
  const { fix, correct, check } = teamRows({ listings: [
    { site: 'MapQuest', directory: 'mapquest', url: 'https://mapquest.com/a-111111', status: FIX, address: at('Troy'), notes: '', diffs: [{ field: 'address', found: at('Troy'), expected: at('Dayton') }] },
    { site: 'MapQuest', directory: 'mapquest', url: 'https://mapquest.com/a-222222', status: CORRECT, address: at('Dayton'), notes: 'One of 2 listings on MapQuest; merge the duplicates or remove the extra.' },
    { site: 'Facebook', directory: 'facebook', url: 'https://facebook.com/one', status: CHECK, notes: '' },
    { site: 'Facebook', directory: 'facebook', url: 'https://facebook.com/two', status: CHECK, notes: '' },
  ] });
  assert.equal(fix[0].listing, 'MapQuest (Troy listing)');
  assert.match(fix[0].todo, /already has a correct listing/);
  assert.equal(correct[0].listing, 'MapQuest (Dayton listing)');
  assert.match(correct[0].note, /Keep this one/);
  assert.deepEqual(check.map(r => r.listing), ['Facebook (one)', 'Facebook (two)']);
});

test('the sheet has the team columns, blank statuses and a dropdown', async () => {
  getDb();
  const client = insert('clients', { id: uuid(), slug: `t-${uuid().slice(0, 8)}`, name: 'Red, White & Fence', website: 'https://redfence.com', place_id: null, sheet_id: null, created_at: now(), updated_at: now() });
  setCanonical(client.id, 'name', client.name, 'manual', null, { force: true });
  setCanonical(client.id, 'address', { street: '1 Main St', city: 'Dayton', state: 'OH', zip: '45402' }, 'manual', null, { force: true });
  setCanonical(client.id, 'phone', '(937) 555-0100', 'manual', null, { force: true });
  const run = insert('audit_runs', { id: uuid(), client_id: client.id, mode: 'full', started_at: now(), finished_at: now() });
  const cit = insert('citations', { id: uuid(), client_id: client.id, url: 'https://yelp.com/biz/red', directory: 'yelp', discovered_via: 'test', discovered_at: now(), status: 'active', last_audited_at: now(), last_result: null, notes: null, search_snippet: null });
  insert('snapshots', { id: uuid(), run_id: run.id, citation_id: cit.id, fetch_method: 'direct', http_status: 200, extracted_json: JSON.stringify({ name: client.name, address: { street: '1 Main St', city: 'Dayton', state: 'OH', zip: '45402' }, phone: '(937) 555-9999', is_profile_page: true, page_kind: 'target_listing', confidence: 0.95 }), extraction_confidence: 0.95, fetched_at: now() });
  insert('findings', { id: uuid(), run_id: run.id, citation_id: cit.id, field: 'phone', status: 'conflict', confidence: 0.95, expected: '(937) 555-0100', found: '(937) 555-9999', reason: 'Different', needs_qa: 0 });
  const { buffer } = await buildTeamSheet(run, client);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buffer);
  const ws = wb.getWorksheet('Listings to Fix');
  assert.deepEqual(ws.getRow(1).values.slice(1), ['#', 'Listing', 'Status', 'Link', 'Shows Now', 'Should Be', 'What To Do']);
  assert.equal(ws.getCell('E2').value, 'Phone: (937) 555-9999');
  assert.equal(ws.getCell('F2').value, 'Phone: (937) 555-0100');
  assert.ok(!ws.getCell('C2').value, 'status starts blank');
  assert.equal(ws.getCell('C2').dataValidation.formulae[0], '"Need Red White & Fence Team,Need Clarification,Complete - Validated by DC Team"');
  assert.equal(ws.getCell('A1').font.name, 'Montserrat');
});
