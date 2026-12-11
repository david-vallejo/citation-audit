import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A throwaway database, so the test never touches the real one.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'citation-test-')), 'test.sqlite');
const { getDb, insert, uuid, now, setCanonical } = await import('../src/db.js');
const { buildWorkbook } = await import('../src/report/xlsx.js');

test('wrong values on a listing are filled red in the Full Citation List', async () => {
  getDb();
  const slug = `t-${uuid().slice(0, 8)}`;
  const client = insert('clients', { id: uuid(), slug, name: 'Red Cell Fence', website: 'https://redcellfence.com', place_id: null, sheet_id: null, created_at: now(), updated_at: now() });
  setCanonical(client.id, 'name', 'Red Cell Fence', 'manual', null, { force: true });
  setCanonical(client.id, 'address', { street: '1 Main St', city: 'Dayton', state: 'OH', zip: '45402' }, 'manual', null, { force: true });
  setCanonical(client.id, 'phone', '(937) 555-0100', 'manual', null, { force: true });
  setCanonical(client.id, 'website', 'https://redcellfence.com', 'manual', null, { force: true });
  const run = insert('audit_runs', { id: uuid(), client_id: client.id, mode: 'full', started_at: now(), finished_at: now() });
  const cit = insert('citations', { id: uuid(), client_id: client.id, url: 'https://www.yelp.com/biz/red-cell-fence-dayton', directory: 'yelp', discovered_via: 'test', discovered_at: now(), status: 'active', last_audited_at: now(), last_result: null, notes: null, search_snippet: null });
  insert('snapshots', { id: uuid(), run_id: run.id, citation_id: cit.id, fetch_method: 'direct', http_status: 200, extracted_json: JSON.stringify({ name: 'Red Cell Fence', address: { street: '1 Main St', city: 'Dayton', state: 'OH', zip: '45402' }, phone: '(937) 555-9999', is_profile_page: true, page_kind: 'target_listing', confidence: 0.95 }), extraction_confidence: 0.95, fetched_at: now() });
  const f = (field, status, expected, found) => insert('findings', { id: uuid(), run_id: run.id, citation_id: cit.id, field, status, confidence: 0.95, expected, found, reason: status === 'conflict' ? 'Different' : 'Match', needs_qa: 0 });
  f('name', 'consistent', 'Red Cell Fence', 'Red Cell Fence');
  f('address', 'consistent', '1 Main St, Dayton, OH 45402', '1 Main St, Dayton, OH 45402');
  f('phone', 'conflict', '(937) 555-0100', '(937) 555-9999');
  const { buffer } = await buildWorkbook(run, client);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.getWorksheet('Full Citation List');
  let row;
  ws.eachRow((r, i) => { if (i > 1 && r.getCell(1).value === 'Yelp') row = r; });
  assert.ok(row, 'Yelp row present');
  assert.equal(row.getCell(3).value, 'Needs Correction');
  assert.equal(row.getCell(6).fill?.fgColor?.argb, 'FFF4CCCC', 'phone cell is red');
  assert.notEqual(row.getCell(5).fill?.fgColor?.argb, 'FFF4CCCC', 'correct address is not red');
});
