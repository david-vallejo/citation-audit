import { config } from './config.js';
import { all, get, insert, update, uuid, now, getCanonical, setCanonical, saveGbpProfile, saveWebsiteFacts, getGbpProfile, getWebsiteFacts, getPrevious, getLocations } from './db.js';
import { compareGbpToWebsite } from './compare/gbp.js';
import { placeDetails, searchPlaces, resolvePlaceInput } from './canonical/places.js';
import { scrapeWebsite } from './canonical/website.js';
import { discover } from './discovery/index.js';
import { onePerProfile } from './discovery/directories.js';
import { inScope, scopeText, siteFor } from './discovery/scope.js';
import { fetchPage, mapLimit } from './fetch/page.js';
import { extractListing, BudgetError, usageToday, assertBudget } from './extract/claude.js';
import { classify, unverifiedAll, displayCanonical, matchesPreviousPhone, matchesPreviousAddress, matchesPreviousWebsite, OLD_INFO_PREFIX, CONFLICT, UNVERIFIED, CONSISTENT } from './compare/classify.js';
import { normPhone, fmtPhone } from './compare/normalize.js';

function targetOf(client, canonical) {
  const addr = canonical.address?.value;
  return { name: canonical.name?.value || client.name, city: typeof addr === 'object' ? addr?.city : '', phone: canonical.phone?.value ? fmtPhone(canonical.phone.value) : '', previous: getPrevious(client), locations: getLocations(client) };
}

export async function refreshCanonical(client, { log = console.log, lookup = null, skipWebsite = false } = {}) {
  let gbp = null;
  if (lookup && !client.place_id) {
    const resolved = await resolvePlaceInput(lookup);
    if (resolved.placeId) {
      log(`  resolved a Place ID from the ${resolved.via}`);
      gbp = await placeDetails(resolved.placeId);
    } else {
      log(`  searching Google for "${resolved.query}"${resolved.bias ? ' near the coordinates in the link' : ''}`);
      const hits = await searchPlaces(resolved.query, resolved.bias);
      if (!hits.length) throw new Error(`Google found no business matching "${resolved.query}". Open it in Google Maps and paste the address bar instead.`);
      gbp = hits[0];
    }
    update('clients', client.id, { place_id: gbp.place_id, updated_at: now() });
    client.place_id = gbp.place_id;
    log(`  matched GBP: ${gbp.name} — ${gbp.formatted_address} (${gbp.place_id})`);
  } else if (client.place_id) {
    gbp = await placeDetails(client.place_id);
    log(`  GBP: ${gbp.name} — ${gbp.formatted_address}`);
  } else {
    // Google Business Profile is a second source we are not using yet: Places needs a
    // Google Cloud billing account. The whole path above still works and turns itself on
    // when GOOGLE_PLACES_API_KEY is set, so only mention it once that is a real option.
    // When we do enable it, restore a line here saying the profile was not linked.
    if (config.placesKey) log('  no Google Business Profile linked, reading the website instead');
  }
  if (gbp) {
    saveGbpProfile(client.id, gbp);
    for (const f of ['name', 'address', 'phone', 'website', 'hours', 'categories']) {
      if (gbp[f] != null && gbp[f] !== '' && !(Array.isArray(gbp[f]) && !gbp[f].length)) setCanonical(client.id, f, gbp[f], 'gbp', gbp.maps_url);
    }
    if (gbp.website && !client.website) update('clients', client.id, { website: gbp.website, updated_at: now() });
  }
  const website = client.website || gbp?.website;
  if (website && !skipWebsite) {
    const canon = getCanonical(client.id);
    const site = await scrapeWebsite(website, targetOf(client, canon), { log });
    const src = site.sources[0];
    saveWebsiteFacts(client.id, website, site.facts);
    for (const f of ['year_founded', 'services', 'email']) if (site.facts[f] != null) setCanonical(client.id, f, site.facts[f], 'website', src);
    for (const f of ['name', 'address', 'phone', 'hours']) if (site.facts[f] != null && !canon[f]) setCanonical(client.id, f, site.facts[f], 'website', src);
    if (!getCanonical(client.id).website) setCanonical(client.id, 'website', website, 'website', src);
    log(`  website facts: year=${site.facts.year_founded ?? '–'} services=${site.facts.services?.length ?? 0} email=${site.facts.email ?? '–'}`);
  }
  return getCanonical(client.id);
}

function citationResult(findings) {
  if (findings.some(f => f.status === CONFLICT)) return CONFLICT;
  if (findings.every(f => f.status === UNVERIFIED)) return UNVERIFIED;
  return CONSISTENT;
}

async function auditOne(run, client, canonical, target, citation, log) {
  const startedAt = now();
  let page, findings, snapshot = { id: uuid(), run_id: run.id, citation_id: citation.id, fetched_at: startedAt, http_status: null, fetch_method: 'error', extracted_json: null, extraction_confidence: null, text_excerpt: null, error: null };
  try {
    // Once Claude's daily cap is hit nothing fetched can be read, so stop spending proxy credits on pages.
    assertBudget();
    page = await fetchPage(citation.url);
    snapshot.http_status = page.status; snapshot.fetch_method = page.method; snapshot.text_excerpt = page.text.slice(0, 2000) || null;
    let source = page, cap = 1, evidenceNote = '';
    if (page.method === 'blocked' || page.method === 'error') {
      snapshot.error = page.error;
      if (citation.search_snippet) {
        source = { title: '', description: '', jsonld: [], text: `SEARCH RESULT SNIPPET (the profile itself could not be fetched; only this summary is available):\n${citation.search_snippet}` };
        snapshot.fetch_method = 'snippet'; snapshot.text_excerpt = citation.search_snippet; cap = 0.6; evidenceNote = ' [from search snippet only]';
      } else {
        findings = unverifiedAll(`Could not fetch profile (${page.error}); check manually`, canonical);
      }
    } else if (page.method === 'archive') { cap = 0.7; evidenceNote = ` [from archived copy ${page.archivedOn}]`; }
    if (!findings) {
      const { data } = await extractListing(source, citation.url, target);
      // Claude is told the client's phone so it can recognise the listing, and on a thin page it
      // sometimes writes that phone back as if the page showed it. Keep a phone only if the page has it.
      const sourceDigits = [source.title, source.description, source.text, JSON.stringify(source.jsonld || [])].join(' ').replace(/\D/g, '');
      if (normPhone(data.phone) && !sourceDigits.includes(normPhone(data.phone))) data.phone = null;
      snapshot.extracted_json = JSON.stringify(data); snapshot.extraction_confidence = data.confidence;
      const oldInfo = matchesPreviousPhone(target.previous, data.phone) || matchesPreviousAddress(target.previous, data.address) || matchesPreviousWebsite(target.previous, data.website)
        || matchesPreviousPhone(target.locations, data.phone) || matchesPreviousAddress(target.locations, data.address);
      // Another company with the same name and its own phone number. Set it aside so later runs
      // do not pay to read it again; it stays in the inventory and can be reactivated by hand.
      if (data.page_kind === 'other_business' && normPhone(data.phone) && normPhone(data.phone) !== normPhone(canonical.phone?.value) && !oldInfo) {
        update('citations', citation.id, { status: 'not_client', notes: `Set aside automatically: a different business (${[data.name, fmtPhone(data.phone)].filter(Boolean).join(', ')})` });
      }
      if (!data.is_profile_page && data.confidence < 0.5 && !oldInfo) {
        findings = unverifiedAll(`Page is not a single-business profile (${data.notes || 'no matching listing found'})`, canonical);
      } else {
        findings = classify(canonical, data, { extractionConfidence: Math.min(oldInfo ? Math.max(data.confidence, 0.85) : data.confidence, cap), previous: target.previous, locations: target.locations });
        const nameF = findings.find(f => f.field === 'name');
        if (!oldInfo && nameF?.status === CONFLICT && nameF.confidence < 0.6) for (const f of findings) if (f.status !== UNVERIFIED) f.needs_qa = 1;
        if (!oldInfo && data.confidence < 0.5) for (const f of findings) if (f.status !== UNVERIFIED) f.needs_qa = 1;
        if (evidenceNote) for (const f of findings) { f.reason = (f.reason || '') + evidenceNote; if (f.status !== UNVERIFIED) f.needs_qa = 1; }
      }
    }
  } catch (e) {
    snapshot.error = e.message;
    findings = unverifiedAll(e instanceof BudgetError ? `Skipped: ${e.message}` : `Extraction failed: ${e.message}`, canonical);
  }
  insert('snapshots', snapshot);
  for (const f of findings) insert('findings', { id: uuid(), run_id: run.id, citation_id: citation.id, ...f });
  const result = citationResult(findings);
  update('citations', citation.id, { last_audited_at: now(), last_result: result });
  const tag = result === CONFLICT ? `CONFLICT (${findings.filter(f => f.status === CONFLICT).map(f => f.field).join(', ')})` : result === UNVERIFIED ? `UNVERIFIED (${snapshot.error || findings[0]?.reason || ''})` : 'consistent';
  log(`  ${citation.directory.padEnd(16)} ${tag}  ${citation.url}`);
  return result;
}

export async function runAudit(client, { rediscover = false, full = false, limit = Infinity, provider, log = console.log, dryRun = false, scope = null } = {}) {
  const canonical = getCanonical(client.id);
  if (!canonical.name || !canonical.phone) throw new Error(`Canonical facts incomplete for ${client.slug}; run: node src/cli.js canonical ${client.slug}`);
  const target = targetOf(client, canonical);
  const active = () => all("SELECT * FROM citations WHERE client_id = ? AND status = 'active' ORDER BY directory, url", [client.id]).filter(c => !scope || inScope(scope.keys, c.directory, c.url));
  if (scope) log(`Directories in this audit: ${scopeText(scope)}`);
  // A chosen directory with nothing stored has never been looked at, or had no listing last time: search just those.
  const unseen = scope ? scope.keys.filter(k => siteFor(k) && !active().some(c => inScope([k], c.directory, c.url))) : [];
  let mode = 'recheck';
  if (scope && (rediscover || unseen.length)) {
    mode = rediscover ? 'rediscover' : active().length ? 'recheck' : 'initial-discovery';
    if (dryRun) log(`would search ${(rediscover ? scope.keys.filter(siteFor) : unseen).length} directories first`);
    else {
      const d = await discover(client, canonical, { provider, log, only: rediscover ? scope.keys : unseen });
      log(`  discovery: ${d.queries} queries, ${d.seen} results, ${d.added} new citations`);
    }
  } else if (!scope && (rediscover || !active().length)) {
    mode = rediscover ? 'rediscover' : 'initial-discovery';
    log(`${mode === 'rediscover' ? 'Re-discovery requested' : 'No inventory yet'} — running discovery (${provider || config.discoveryProvider})…`);
    const d = await discover(client, canonical, { provider, log, full });
    log(`  discovery: ${d.queries} queries, ${d.seen} results, ${d.added} new citations`);
  } else {
    log(`Inventory has ${active().length} known profiles — re-auditing stored URLs (no web discovery).`);
  }
  const stored = active(), unique = onePerProfile(stored);
  if (unique.length < stored.length) log(`Skipping ${stored.length - unique.length} stored address(es) that lead to a listing already in this audit`);
  const citations = unique.slice(0, limit);
  if (dryRun) return { mode, citations };
  if (!citations.length && !scope) {
    // Nothing to audit is a dead end, not a result. Say why and what to do about it.
    const why = mode === 'recheck'
      ? 'Every stored profile is set to ignored, not this business, or dead.'
      : `Search discovery returned no profiles${config.discoveryProvider.includes('google-cse') && !(config.googleCse.key && config.googleCse.cx) ? ', and the Google search key is not set so it fell back to DuckDuckGo, which blocks automated queries' : ''}.`;
    throw new Error(`No profiles to audit. ${why} Add profile URLs by hand with the box under the citation inventory, or set GOOGLE_CSE_KEY and GOOGLE_CSE_CX for reliable discovery.`);
  }
  const run = insert('audit_runs', { id: uuid(), client_id: client.id, mode, started_at: now(), finished_at: null, citations_total: citations.length, consistent: 0, conflicts: 0, unverified: 0, sheet_url: null, directories_json: scope ? JSON.stringify(scope) : null });
  log(`Audit run ${run.id} — ${citations.length} citations, ${config.fetchConcurrency} at a time`);
  const results = await mapLimit(citations, config.fetchConcurrency, c => auditOne(run, client, canonical, target, c, log));
  const tally = { consistent: 0, conflicts: 0, unverified: 0 };
  for (const r of results) { if (r === CONFLICT) tally.conflicts++; else if (r === UNVERIFIED) tally.unverified++; else tally.consistent++; }
  update('audit_runs', run.id, { finished_at: now(), ...tally });
  const qa = get('SELECT COUNT(*) AS n FROM findings WHERE run_id = ? AND needs_qa = 1', [run.id]).n;
  const u = usageToday();
  log(`Done: ${tally.consistent} consistent, ${tally.conflicts} conflict, ${tally.unverified} unable to verify; ${qa} findings queued for QA`);
  log(`Claude today: ${u.calls}/${u.calls_limit} calls, $${u.cost.toFixed(3)} of $${u.cost_limit.toFixed(2)} cap (${config.model})`);
  return { ...run, ...tally, qa_pending: qa };
}

// The client's Google Business Profile checked against their own website, from the
// latest stored read of each. Null until the profile has been read at least once.
export function gbpCheck(client) {
  const gbp = getGbpProfile(client.id);
  if (!gbp) return null;
  const site = getWebsiteFacts(client.id);
  return { gbp, site, rows: compareGbpToWebsite(gbp.facts, site?.facts, client.website || site?.url) };
}

export function gbpSuggestion(r) {
  if (r.field === 'website') return r.gbp ? `Point the Google Business Profile website link to ${r.website}` : `Add ${r.website} as the website on the Google Business Profile`;
  return `Google and the website disagree on ${r.field === 'name' ? 'the business name' : r.field}. Update whichever is out of date so both read the same`;
}

export function effectiveFindings(runId) {
  return all(`
    SELECT f.*, c.url, c.directory, c.status AS citation_status, c.discovered_via, c.discovered_at, c.last_audited_at,
           q.decision, q.corrected_status, q.note AS qa_note, q.reviewer, q.decided_at,
           s.fetch_method, s.http_status, s.extraction_confidence, s.error AS snapshot_error,
           CASE WHEN q.decision = 'dismiss' THEN 'dismissed'
                WHEN q.decision = 'correct' THEN q.corrected_status
                ELSE f.status END AS effective_status,
           CASE WHEN q.decision IS NOT NULL THEN 0 ELSE f.needs_qa END AS qa_open
    FROM findings f
    JOIN citations c ON c.id = f.citation_id
    LEFT JOIN qa_decisions q ON q.finding_id = f.id
    LEFT JOIN snapshots s ON s.run_id = f.run_id AND s.citation_id = f.citation_id
    WHERE f.run_id = ?
    ORDER BY c.directory, c.url, f.field`, [runId]);
}

export function latestRun(clientId) {
  return get('SELECT * FROM audit_runs WHERE client_id = ? ORDER BY started_at DESC LIMIT 1', [clientId]);
}

export function suggestion(f) {
  const where = f.directory;
  if ((f.reason || '').startsWith(OLD_INFO_PREFIX) && f.field === 'website') return `Still links to the old website (${f.found}). Point ${where} to ${f.expected}`;
  if ((f.reason || '').startsWith(OLD_INFO_PREFIX) && (f.field === 'phone' || f.field === 'address')) return `Still shows the old ${f.field} (${f.found}). Update ${where} to ${f.field === 'address' ? `"${f.expected}"` : f.expected}`;
  switch (f.field) {
    case 'phone': return `Update phone on ${where} to ${f.expected}`;
    case 'address': return `Update address on ${where} to "${f.expected}"`;
    case 'name': return `Change business name on ${where} to "${f.expected}"`;
    case 'website': return `Point website link on ${where} to ${f.expected}`;
    case 'hours': return `Update hours on ${where} to: ${f.expected}`;
    case 'year_founded': return `Correct year founded on ${where} to ${f.expected}`;
    case 'services': return `Remove services not offered from ${where}: ${(f.reason || '').replace(/^.*?: /, '')}`;
    default: return `Update ${f.field} on ${where} to "${f.expected}"`;
  }
}

export { displayCanonical, normPhone };
