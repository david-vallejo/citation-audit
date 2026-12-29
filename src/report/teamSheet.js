import ExcelJS from 'exceljs';
import { getCanonical } from '../db.js';
import { displayCanonical } from '../compare/classify.js';
import { parseAddress } from '../compare/normalize.js';
import { runScope, scopeSuffix } from '../discovery/scope.js';
import { buildListings, FIX, WRONG_LOCATION, CHECK, CORRECT, NOT_FOUND, CLOSING, CLOSING_PHONE } from './listings.js';

// The team's working sheet: one row per listing to fix, what it shows, what it should show and
// what to do, with a Status dropdown the team fills in. Statuses start blank on purpose, since
// "Complete" means a person checked it.

const FONT = 'Montserrat';
const fill = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const HEADER_FILL = 'FF5B95F9', BAND = 'FFE8F0FE', LINK = 'FF1155CC';
const CHIP = { red: ['FFFFCFC9', 'FFB10202'], yellow: ['FFFFE5A0', 'FF473821'], green: ['FFD4EDBC', 'FF11734B'] };
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SPARE_ROWS = 25;

export const teamName = (client, team) => team || client.name.replace(/,?\s+(LLC|L\.L\.C\.|Inc\.?|Corp\.?|Co\.)$/i, '').trim();
export const statusOptions = team => [`Need ${team} Team`, 'Need Clarification', 'Complete - Validated by DC Team'];

const LABELS = { bbb: 'Better Business Bureau', yellowpages: 'Yellow Pages', 'local.yahoo.com': 'Yahoo Local', 'fencecertified.com': 'FenceCertified', fencecertified: 'FenceCertified', 'servicextc.com': 'ServiceXTC', 'ibegin.com': 'iBegin', 'fencecompanydirectory.us': 'FenceCompanyDirectory.us', 'fencecontractorusa.com': 'FenceContractorUSA' };
const HOW = {
  yelp: 'Claim the business page, then',
  'local.yahoo.com': 'Click "Verify your listing", then',
  mapquest: 'Claim the listing, then',
  'ibegin.com': 'Click "Claim this business" or "Report a mistake with this listing", then',
  bbb: 'Contact the BBB or sign in to the business profile, then',
};
const FIELD = { name: 'business name', address: 'address', phone: 'phone', website: 'website link', hours: 'hours' };
const TITLE = { name: 'Name', address: 'Address', phone: 'Phone', website: 'Website' };
const words = a => a.length < 3 ? a.join(' and ') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`;

const readHours = s => Object.fromEntries(String(s).split(/;\s*/).map(x => x.match(/^(\w{3})\s+(.+)$/)).filter(Boolean).map(m => [m[1], m[2]]));
// Runs of days with the same hours read as one: "Mon-Fri 7am-4pm, Sat 8am-12pm".
function showHours(h, days = DAYS.filter(d => h[d])) {
  const out = [];
  for (const d of days) {
    const last = out.at(-1);
    if (last && last.value === h[d] && DAYS.indexOf(d) === DAYS.indexOf(last.to) + 1) last.to = d; else out.push({ from: d, to: d, value: h[d] });
  }
  return out.map(g => `${g.from === g.to ? g.from : `${g.from}-${g.to}`} ${g.value}`).join(', ');
}

// "Mon 7am-4pm; … Sat Closed" against the correct hours, as only the days that differ.
export function hoursDiff(found, expected) {
  const f = readHours(found), e = readHours(expected);
  const days = DAYS.filter(d => f[d] && e[d] && f[d] !== '?' && e[d] !== '?' && f[d] !== e[d]);
  return days.length ? { found: showHours(f, days), expected: showHours(e, days) } : null;
}

export function teamRows({ listings, closing }) {
  const labelOf = l => LABELS[l.directory] || LABELS[l.site] || l.site;
  const cityOf = l => (l.address && parseAddress(l.address)?.city) || '';
  const perSite = new Map();
  for (const l of listings) if (l.url && l.status !== CHECK) perSite.set(labelOf(l), [...(perSite.get(labelOf(l)) || []), l]);
  const cities = l => new Set((perSite.get(labelOf(l)) || []).map(cityOf));
  const label = l => (perSite.get(labelOf(l)) || []).length > 1 && cities(l).size > 1 && cityOf(l) ? `${labelOf(l)} (${cityOf(l)} listing)` : labelOf(l);

  const fix = [], check = [], correct = [], missing = [];
  for (const l of listings) {
    if (l.status === CHECK) { check.push({ listing: label(l), url: l.url, note: l.notes }); continue; }
    if (l.status === NOT_FOUND) { missing.push({ listing: label(l), note: l.notes }); continue; }
    if (closing) { fix.push({ listing: label(l), url: l.url, shows: [l.address && `Address: ${l.address}`, l.phone && `Phone: ${l.phone}`].filter(Boolean).join('\n'), should: l.status === CLOSING ? 'Marked permanently closed' : 'A phone number that stays active', todo: l.notes }); continue; }
    const hours = l.hours && hoursDiff(l.hours.found, l.hours.expected);
    if (l.status === WRONG_LOCATION) { fix.push({ listing: label(l), url: l.url, shows: [`Address: ${l.address}`, l.phone && `Phone: ${l.phone}`].filter(Boolean).join('\n'), should: 'No listing here. The business has no location at this address.', todo: 'Request removal of this listing.' }); continue; }
    if (l.status === CORRECT && !hours) { correct.push({ listing: label(l), url: l.url, status: 'Correct', note: !/^One of \d/.test(l.notes) ? 'No action needed.' : (perSite.get(labelOf(l)) || []).some(x => x.status === CORRECT && x !== l) ? l.notes : `No action needed. Keep this one; the other ${labelOf(l)} listing is the one to remove or update.` }); continue; }
    const diffs = l.diffs || [];
    const line = (d, k) => `${TITLE[d.field]}: ${d[k] || '(blank)'}`;
    const shown = { address: l.address, phone: l.phone, name: l.name };
    const fields = [...diffs.map(d => FIELD[d.field]), ...(hours ? ['hours'] : [])];
    const good = (perSite.get(labelOf(l)) || []).some(x => x !== l && x.status === CORRECT);
    const start = HOW[l.directory] || 'Claim the listing if the site allows it, or contact the site, then';
    fix.push({
      listing: label(l), url: l.url,
      shows: [...diffs.map(d => line({ ...d, found: shown[d.field] || d.found }, 'found')), hours && `Hours: ${hours.found}`].filter(Boolean).join('\n'),
      should: [...diffs.map(d => line(d, 'expected')), hours && `Hours: ${hours.expected}`].filter(Boolean).join('\n'),
      todo: good && diffs.length
        ? `${labelOf(l)} already has a correct listing (see the Correct tab). Ask them to remove this one as a duplicate, or update the ${words(fields)} to match.`
        : `${start} update the ${words(fields)}.`,
    });
  }
  // Two unread pages on one site: name each by its page, so it is clear which is which.
  const twice = new Set(check.map(r => r.listing).filter((x, i, all) => all.indexOf(x) !== i));
  for (const r of check) if (twice.has(r.listing)) r.label = r.listing;
  for (const r of check) if (r.label) { const page = new URL(r.url).pathname.split('/').filter(Boolean).at(-1); if (page) r.listing = `${r.label} (${decodeURIComponent(page)})`; delete r.label; }
  return { fix, check, correct, missing };
}

function sheet(wb, name, columns, rows, { statuses } = {}) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map(c => ({ header: c.header, key: c.key, width: c.width }));
  ws.getRow(1).height = 24;
  ws.getRow(1).eachCell(c => { c.font = { name: FONT, size: 15, bold: true }; c.fill = fill(HEADER_FILL); c.alignment = { vertical: 'middle' }; });
  for (const [i, r] of rows.entries()) {
    const row = ws.addRow(r);
    columns.forEach((col, n) => {
      const c = row.getCell(n + 1);
      c.font = { name: FONT, size: 10 };
      if (i % 2) c.fill = fill(BAND);
      c.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
      if (col.key === 'url' && c.value) { c.value = { text: c.value, hyperlink: c.value }; c.font = { name: FONT, size: 10, underline: true, color: { argb: LINK } }; }
    });
    const lines = Math.max(...columns.map(col => String(r[col.key] || '').split('\n').reduce((n, t) => n + Math.max(1, Math.ceil(t.length / (col.width * 0.88))), 0)));
    row.height = Math.max(21, lines * 15 + 6);
  }
  const at = columns.findIndex(c => c.key === 'status');
  if (statuses && at >= 0) {
    const col = ws.getColumn(at + 1).letter, end = rows.length + 1 + SPARE_ROWS, range = `${col}2:${col}${end}`;
    for (let n = 2; n <= end; n++) ws.getCell(`${col}${n}`).dataValidation = { type: 'list', allowBlank: true, showErrorMessage: true, errorTitle: 'Status', error: 'Pick a status from the list.', formulae: [`"${statuses.join(',')}"`] };
    ws.addConditionalFormatting({ ref: range, rules: statuses.map((s, i) => { const [bg, fg] = Object.values(CHIP)[i]; return { type: 'expression', priority: i + 1, formulae: [`$${col}2="${s.replace(/"/g, '""')}"`], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: bg }, fgColor: { argb: bg } }, font: { color: { argb: fg } } } }; }) });
  }
  return ws;
}

export async function buildTeamSheet(run, client, { team } = {}) {
  const rows = teamRows(buildListings(run, client));
  const canonical = getCanonical(client.id);
  // A dropdown list is stored as comma-separated text, so a comma or quote in the name would split it.
  const statuses = statusOptions(teamName(client, team).replace(/[",]/g, ''));
  const confirm = ['name', 'address', 'phone', 'website', 'hours'].map(f => [f, displayCanonical(f, canonical[f]?.value)]).filter(([, v]) => v).map(([f, v]) => `${TITLE[f] || 'Hours'}: ${f === 'hours' ? showHours(readHours(v)) || v : v}`).join('\n');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Citation Audit';
  const col = (header, key, width) => ({ header, key, width });
  sheet(wb, 'Listings to Fix', [col('#', 'n', 6), col('Listing', 'listing', 32), col('Status', 'status', 34), col('Link', 'url', 46), col('Shows Now', 'shows', 44), col('Should Be', 'should', 44), col('What To Do', 'todo', 60)], rows.fix.map((r, i) => ({ n: i + 1, status: '', ...r })), { statuses });
  sheet(wb, 'Check by Hand', [col('#', 'n', 6), col('Listing', 'listing', 38), col('Status', 'status', 34), col('Link', 'url', 60), col('Confirm It Shows', 'confirm', 58), col('Why', 'note', 60)], rows.check.map((r, i) => ({ n: i + 1, status: '', confirm, ...r })), { statuses });
  sheet(wb, 'Correct', [col('Listing', 'listing', 38), col('Link', 'url', 70), col('Status', 'status', 16), col('Note', 'note', 60)], rows.correct);
  if (rows.missing.length) sheet(wb, 'Not Found', [col('Listing', 'listing', 32), col('Status', 'status', 34), col('What To Do', 'note', 90)], rows.missing.map(r => ({ status: '', ...r })), { statuses });
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), rows, statuses };
}

export const teamSheetName = (client, run) => `${(client.closing ? `${client.name}-${client.slug}` : client.name || client.slug).replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')}-Listings-To-Fix${scopeSuffix(runScope(run))}-${run.started_at.slice(0, 10)}.xlsx`;
