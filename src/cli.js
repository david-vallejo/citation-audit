#!/usr/bin/env node
// CLI mirror of the web UI. Usage: node src/cli.js <command> [args]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { all, get, insert, update, uuid, now, getClient, getCanonical, setCanonical, getPrevious, parsePreviousInput } from './db.js';
import { buildWorkbook, xlsxName } from './report/xlsx.js';
import { buildTeamSheet, teamSheetName } from './report/teamSheet.js';
import { config } from './config.js';
import { refreshCanonical, runAudit, effectiveFindings, latestRun, displayCanonical } from './audit.js';
import { discover, addCitation, inventory } from './discovery/index.js';
import { classifyUrl } from './discovery/directories.js';
import { writeReport, runById } from './report/sheets.js';
import { parseAddress, normHours, normServices } from './compare/normalize.js';
import { AUDIT_FIELDS, PHASE2_FIELDS } from './config.js';
import { resolveScope, parseDirectories, knownDirectories, listPresets, savePreset, deletePreset, labelFor } from './discovery/scope.js';
import { diagnose } from './diagnose.js';
import { usageToday, resetUsageToday } from './extract/claude.js';

const argv = process.argv.slice(2);
const flags = {}; const pos = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) { const k = argv[i].slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; flags[k] = v; }
  else pos.push(argv[i]);
}
const [cmd, ...rest] = pos;
const log = m => console.log(m);

const scopeFlags = () => {
  for (const k of ['only', 'preset']) if (flags[k] === true) throw new Error(`--${k} needs a value`);
  return resolveScope({ only: flags.only, preset: flags.preset });
};

const HELP = `
citation-audit — commands
  client add <slug> --name "Biz Name" [--website https://…] [--place-id ChIJ…] [--lookup "Name City ST"]
  client list
  client previous <slug> ["old address; old phone; olddomain.com"]   (show, or replace, the previous details)
  canonical <slug> [--refresh] [--lookup "Name City ST"] [--no-website]
  canonical set <slug> <field> "<value>"         (manual override; sticky)
  discover <slug> [--provider ddg|google-cse|serpapi]
  citations <slug> [add <url>] [set <url> active|ignored|not_client|dead]
  audit <slug> [--rediscover] [--full] [--limit N] [--provider …] [--dry-run]
        [--only "Yelp, BBB, local.yahoo.com"] [--preset "Name"]   only these directories; without either, all of them
  directories                                    every directory name you can use with --only
  preset list | save "Name" "Yelp, BBB, …" | delete "Name"
  findings <run-id|slug> [--qa|--conflicts]
  qa <finding-id> confirm|dismiss|correct [--status conflict|consistent|unable_to_verify] [--note "…"]
  report <slug|run-id>                           writes the client spreadsheet (.xlsx) plus the internal CSVs
  sheet <slug|run-id> [--team "Short Name"]       writes the team's Listings to Fix spreadsheet, with status dropdowns
  run <slug>                                     canonical (if missing) → discover (if empty) → audit → report
  serve                                          start the web UI
  check                                          verify every key works (makes one ~\$0.001 Claude call)
  usage [reset]                                  today's Claude tally, or reset it for the day
`;

function parseValue(field, v) {
  switch (field) {
    case 'address': return parseAddress(v);
    case 'hours': return normHours(v) || v;
    case 'services': case 'categories': return normServices(v);
    case 'year_founded': return parseInt(v, 10);
    default: return v;
  }
}
// The client deliverable, the same workbook the web UI downloads.
async function writeXlsx(run, client) {
  const { buffer, counts, total } = await buildWorkbook(run, client);
  const dir = join(config.reportsDir, client.slug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, xlsxName(client, run));
  writeFileSync(file, buffer);
  log(`spreadsheet: ${file}  (${total} rows: ${Object.entries(counts).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(', ')})`);
}
function printCanonical(canon) {
  for (const f of [...AUDIT_FIELDS, ...PHASE2_FIELDS]) { const c = canon[f]; console.log(`  ${f.padEnd(13)} ${(displayCanonical(f, c?.value) || '—').slice(0, 110).padEnd(110)} ${c ? `[${c.source}]` : ''}`); }
}

try {
  switch (cmd) {
    case 'client': {
      if (rest[0] === 'list') { console.table(all('SELECT slug, name, website, place_id, sheet_id FROM clients ORDER BY name')); break; }
      if (rest[0] === 'previous') {
        const client = getClient(rest[1]);
        if (rest[2] !== undefined) {
          const prev = parsePreviousInput(rest[2].replace(/;\s*/g, '\n'));
          update('clients', client.id, { previous_json: prev.addresses.length || prev.phones.length || prev.websites.length ? JSON.stringify(prev) : null, updated_at: now() });
        }
        const p = getPrevious(getClient(rest[1]));
        log(`previous addresses: ${p.addresses.join(' | ') || '—'}\nprevious phones:    ${p.phones.join(' | ') || '—'}\nprevious websites:  ${p.websites.join(' | ') || '—'}`);
        break;
      }
      if (rest[0] === 'add') {
        const slug = rest[1]; if (!slug || !flags.name) throw new Error('client add <slug> --name "…"');
        insert('clients', { id: uuid(), slug, name: flags.name, website: flags.website || null, place_id: flags['place-id'] || null, sheet_id: null, created_at: now(), updated_at: now() });
        log(`added ${slug}`);
        if (flags.lookup) { const c = await refreshCanonical(getClient(slug), { log, lookup: flags.lookup, skipWebsite: true }); printCanonical(c); }
        break;
      }
      throw new Error(HELP);
    }
    case 'canonical': {
      if (rest[0] === 'set') { const client = getClient(rest[1]); setCanonical(client.id, rest[2], parseValue(rest[2], rest[3]), 'manual', null, { force: true }); printCanonical(getCanonical(client.id)); break; }
      const client = getClient(rest[0]);
      let canon = getCanonical(client.id);
      if (flags.refresh || flags.lookup || !canon.name) canon = await refreshCanonical(client, { log, lookup: flags.lookup || null, skipWebsite: Boolean(flags['no-website']) });
      printCanonical(canon);
      break;
    }
    case 'discover': { const client = getClient(rest[0]); const r = await discover(client, getCanonical(client.id), { log, provider: flags.provider }); log(`${r.queries} queries, ${r.seen} results, ${r.added} new`); break; }
    case 'citations': {
      const client = getClient(rest[0]);
      if (rest[1] === 'add') { const c = classifyUrl(rest[2], null); const r = addCitation(client.id, rest[2], c?.directory || c?.host || 'manual', 'manual'); log(r.created ? 'added' : 'already known'); }
      if (rest[1] === 'set') { const c = get('SELECT * FROM citations WHERE client_id = ? AND url LIKE ?', [client.id, `%${rest[2].replace(/^https?:\/\/(www\.)?/, '')}%`]); if (!c) throw new Error('no such citation'); update('citations', c.id, { status: rest[3] }); }
      console.table(inventory(client.id).map(c => ({ directory: c.directory, url: c.url, status: c.status, last_result: c.last_result, last_audited: (c.last_audited_at || '').slice(0, 10), via: c.discovered_via })));
      break;
    }
    case 'audit': {
      const client = getClient(rest[0]);
      const r = await runAudit(client, { log, rediscover: Boolean(flags.rediscover || flags.full), full: Boolean(flags.full), limit: flags.limit ? parseInt(flags.limit, 10) : Infinity, provider: flags.provider, dryRun: Boolean(flags['dry-run']), scope: scopeFlags() });
      if (flags['dry-run']) { log(`mode=${r.mode}; would audit ${r.citations.length} citations`); break; }
      log(`run id: ${r.id}`);
      break;
    }
    case 'directories': log(knownDirectories().map(d => d.label).join('\n')); log('\nAny other site works too, by its web address, for example local.yahoo.com'); break;
    case 'preset': {
      if (rest[0] === 'save') {
        const { keys, unknown } = parseDirectories(rest[2]);
        if (unknown.length) throw new Error(`Not a directory this tool knows: ${unknown.join(', ')}`);
        const p = savePreset(rest[1], keys);
        log(`${p.replaced ? 'replaced' : 'saved'} "${p.name}": ${p.keys.map(labelFor).join(', ')}`);
      } else if (rest[0] === 'delete') log(`deleted "${deletePreset(rest[1]).name}"`);
      else if (rest[0] && rest[0] !== 'list') throw new Error(HELP);
      else { const ps = listPresets(); log(ps.length ? ps.map(p => `${p.name}: ${p.keys.map(labelFor).join(', ')}`).join('\n') : 'no presets saved yet'); }
      break;
    }
    case 'findings': {
      const run = runById(rest[0]) || latestRun(getClient(rest[0]).id);
      if (!run) throw new Error('no runs yet');
      let rows = effectiveFindings(run.id);
      if (flags.qa) rows = rows.filter(r => r.qa_open);
      if (flags.conflicts) rows = rows.filter(r => r.effective_status === 'conflict');
      console.table(rows.map(r => ({ id: r.id.slice(0, 8), directory: r.directory, field: r.field, status: r.effective_status, conf: r.confidence, qa: r.qa_open ? 'OPEN' : (r.decision || ''), expected: (r.expected || '').slice(0, 40), found: (r.found || '').slice(0, 40), reason: (r.reason || '').slice(0, 50) })));
      break;
    }
    case 'qa': {
      const fi = get('SELECT * FROM findings WHERE id LIKE ?', [`${rest[0]}%`]);
      if (!fi) throw new Error('no such finding');
      const row = { decision: rest[1], corrected_status: rest[1] === 'correct' ? flags.status : null, reviewer: 'cli', note: flags.note || null, decided_at: now() };
      const ex = get('SELECT id FROM qa_decisions WHERE finding_id = ?', [fi.id]);
      if (ex) update('qa_decisions', ex.id, row); else insert('qa_decisions', { id: uuid(), finding_id: fi.id, ...row });
      log('saved');
      break;
    }
    case 'report': {
      const run = runById(rest[0]) || latestRun(getClient(rest[0]).id);
      if (!run) throw new Error('no runs yet');
      const client = get('SELECT * FROM clients WHERE id = ?', [run.client_id]);
      const r = await writeReport(run, client);
      log(`${r.kind}: ${r.location}`);
      await writeXlsx(run, client);
      break;
    }
    case 'sheet': {
      const run = runById(rest[0]) || latestRun(getClient(rest[0]).id);
      if (!run) throw new Error('no runs yet');
      const client = get('SELECT * FROM clients WHERE id = ?', [run.client_id]);
      const { buffer, rows } = await buildTeamSheet(run, client, { team: typeof flags.team === 'string' ? flags.team : undefined });
      const dir = join(config.reportsDir, client.slug);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, teamSheetName(client, run));
      writeFileSync(file, buffer);
      log(`team sheet: ${file}  (${rows.fix.length} to fix, ${rows.check.length} to check by hand, ${rows.correct.length} correct, ${rows.missing.length} not found)`);
      break;
    }
    case 'run': {
      const client = getClient(rest[0]);
      let canon = getCanonical(client.id);
      if (!canon.name || !canon.phone) { log('Canonical facts missing — refreshing…'); canon = await refreshCanonical(client, { log }); }
      const r = await runAudit(client, { log, rediscover: Boolean(flags.rediscover), limit: flags.limit ? parseInt(flags.limit, 10) : Infinity, scope: scopeFlags() });
      const rep = await writeReport(r, client);
      log(`${rep.kind}: ${rep.location}`);
      await writeXlsx(r, getClient(rest[0]));
      if (r.qa_pending) log(`${r.qa_pending} findings need QA — review at the web UI (node src/cli.js serve) then regenerate the report.`);
      break;
    }
    case 'check': {
      const r = await diagnose();
      for (const c of r.checks) console.log(`  ${c.status.toUpperCase().padEnd(4)} ${c.name.padEnd(22)} ${c.detail}${c.fix ? `\n       → ${c.fix}` : ''}`);
      console.log(r.blocking ? `\n${r.blocking} blocking problem(s).` : '\nNo blocking problems.');
      break;
    }
    case 'usage': {
      if (rest[0] === 'reset') { const r = resetUsageToday(); log(r.ok ? `reset; was ${r.before.calls} calls, $${r.before.cost.toFixed(3)}` : `refused: once every 24 hours, next at ${r.nextAt}`); }
      const u = usageToday(); log(`${u.calls}/${u.calls_limit} calls, $${u.cost.toFixed(3)}/$${u.cost_limit.toFixed(2)}${u.reset_at ? ` (since reset at ${u.reset_at})` : ''}`);
      break;
    }
    case 'serve': await import('./server.js'); break;
    default: console.log(HELP);
  }
} catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
if (cmd !== 'serve') process.exit(0);
