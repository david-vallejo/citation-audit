import ExcelJS from 'exceljs';
import { getCanonical, getLocations } from '../db.js';
import { displayCanonical } from '../compare/classify.js';
import { runScope, scopeSuffix, scopeText } from '../discovery/scope.js';
import { buildListings, CORRECT, FIX, WRONG_LOCATION, CHECK, NOT_FOUND, STATUS_ORDER, CLOSING, CLOSING_PHONE, CLOSING_ORDER } from './listings.js';

const FILL = { [CORRECT]: 'FFD9EAD3', [FIX]: 'FFFCE5CD', [WRONG_LOCATION]: 'FFF4CCCC', [CHECK]: 'FFFFF2CC', [NOT_FOUND]: 'FFEFEFEF', [CLOSING]: 'FFF4CCCC', [CLOSING_PHONE]: 'FFFCE5CD' };
const HEADER = { font: { bold: true, color: { argb: 'FFFFFFFF' } }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } } };
const WRAP = { vertical: 'top', wrapText: true };
// A value that is wrong on the listing: light red cell, dark red text, so the bad number or address jumps out.
const WRONG = { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF4CCCC' } }, font: { color: { argb: 'FF990000' }, bold: true } };
const SHOWN_COL = { name: 4, address: 5, phone: 6 };

function table(ws, header, rows, widths, { statusCol, linkCol = 2, wrong = [] } = {}) {
  ws.columns = header.map((h, i) => ({ header: h, width: widths[i] }));
  ws.getRow(1).eachCell(c => { c.font = HEADER.font; c.fill = HEADER.fill; c.alignment = { vertical: 'middle', wrapText: true }; });
  for (const [i, r] of rows.entries()) {
    const row = ws.addRow(r);
    for (const field of wrong[i] || []) { const cell = SHOWN_COL[field] && row.getCell(SHOWN_COL[field]); if (cell && cell.value) { cell.fill = WRONG.fill; cell.font = WRONG.font; } }
    row.eachCell({ includeEmpty: true }, c => { c.alignment = WRAP; });
    const link = row.getCell(linkCol);
    if (/^https?:\/\//.test(link.value || '')) { link.value = { text: link.value, hyperlink: link.value }; link.font = { color: { argb: 'FF1155CC' }, underline: true }; }
    if (statusCol) { const s = row.getCell(statusCol); if (FILL[s.value]) s.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL[s.value] } }; }
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: header.length } };
}

// The client deliverable. Same three tabs, statuses and colors on every run.
export async function buildWorkbook(run, client) {
  const { listings, mentions, findings, closing } = buildListings(run, client);
  const canonical = getCanonical(client.id);
  const locations = getLocations(client);
  const name = displayCanonical('name', canonical.name?.value) || client.name;
  const addr = displayCanonical('address', canonical.address?.value);
  const phone = displayCanonical('phone', canonical.phone?.value);
  const website = displayCanonical('website', canonical.website?.value) || client.website || '';

  const gbpRows = [];
  if (closing) {
    if (client.gbp_url) gbpRows.push({ site: 'Google Business Profile (closing location)', url: client.gbp_url, status: CLOSING, name, address: addr, phone, notes: 'Mark the location permanently closed on Google when it closes.' });
  } else {
    if (client.gbp_url || canonical.address) gbpRows.push({ site: 'Google Business Profile (main location)', url: client.gbp_url || '', status: CORRECT, name, address: addr, phone, notes: 'Source of truth for every other listing.' });
    for (const loc of locations.addresses) gbpRows.push({ site: `Other location: ${loc}`, url: '', status: CORRECT, name, address: loc, phone, notes: 'Listings for this location count as correct.' });
  }
  const all = [...gbpRows, ...listings];
  const statuses = closing ? CLOSING_ORDER : STATUS_ORDER;
  const counts = Object.fromEntries(statuses.map(s => [s, all.filter(l => l.status === s).length]));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Citation Audit';
  // The citation list is what the client works from, so it opens first.
  const list = wb.addWorksheet('Full Citation List');
  const s = wb.addWorksheet('Summary');
  s.columns = [{ width: 40 }, { width: 110 }];
  const line = (a, b = '', bold = false) => { const r = s.addRow([a, b]); r.eachCell({ includeEmpty: true }, c => { c.alignment = WRAP; }); if (bold) r.getCell(1).font = { bold: true }; return r; };
  s.addRow([closing ? `${name}: Closing Location Citation List (${closing.city || addr})` : `${name}: Citation Audit`]).getCell(1).font = { bold: true, size: 14 };
  line('Audit date', run.started_at.slice(0, 10));
  if (runScope(run)) line('Directories checked', scopeText(runScope(run)));
  line('');
  line(closing ? 'Closing location' : 'Correct business info (source of truth)', '', true);
  line('Name', name); line('Address', addr); line('Phone', phone); line('Website', website);
  for (const loc of locations.addresses) line(closing ? 'Other location (not in this list)' : 'Other location', loc);
  for (const p of locations.phones) line(closing ? 'Other phone (not in this list)' : 'Other phone', p);
  line('');
  line('Results', '', true);
  line(closing ? 'Listings that point to this location' : 'Listings found', all.filter(l => l.status !== NOT_FOUND && l.issue?.type !== 'unsearchable').length);
  for (const st of closing ? CLOSING_ORDER : [CORRECT, FIX, WRONG_LOCATION, CHECK, NOT_FOUND]) { const r = line(st, counts[st]); r.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL[st] } }; }
  if (mentions.length) line('Web mentions (not listings)', mentions.length);
  if (findings.length) {
    line('');
    line('Key findings', '', true);
    findings.forEach((f, i) => line(String(i + 1), f));
  }

  table(list, ['Directory', 'Profile URL', 'Status', 'Name Shown', 'Address Shown', 'Phone Shown', closing ? 'What To Do / Notes' : 'What To Fix / Notes'],
    all.map(l => [l.site, l.url, l.status, l.name, l.address, l.phone, l.notes]), [34, 60, 22, 30, 38, 18, 70], { statusCol: 3, wrong: all.map(l => l.wrong || []) });
  if (mentions.length) table(wb.addWorksheet('Web Mentions'), ['Site', 'Page URL', 'What It Is'], mentions.map(m => [m.site, m.url, m.what]), [36, 70, 80]);
  wb.views = [{ activeTab: 0, firstSheet: 0, visibility: 'visible' }];
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), counts, total: all.length };
}

export const xlsxName = (client, run) => `${(client.closing ? `${client.name}-${client.slug}` : client.name || client.slug).replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')}-Citation-List${scopeSuffix(runScope(run))}-${run.started_at.slice(0, 10)}.xlsx`;
