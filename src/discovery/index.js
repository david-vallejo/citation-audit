import { config } from '../config.js';
import { all, get, insert, uuid, now, getPrevious, getLocations, getWebsiteFacts } from '../db.js';
import { fetchWithTimeout } from '../fetch/page.js';
import { normalizeUrl, unwrapUrl, normUrlHost, normPhone, parseAddress } from '../compare/normalize.js';
import { classifyUrl, PRIORITY_KEYS, PRIORITY_SITES } from './directories.js';
import { inScope, siteFor, labelFor } from './scope.js';
import { STATES, normState } from '../compare/states.js';
import * as ddg from './providers/ddg.js';
import * as ddgProxy from './providers/ddg-proxy.js';
import * as cse from './providers/google-cse.js';
import * as serp from './providers/serpapi.js';
import * as serpGoogle from './providers/scraperapi-google.js';

const PROVIDERS = { 'ddg-proxy': ddgProxy, 'scraperapi-google': serpGoogle, ddg, 'google-cse': cse, serpapi: serp };

const phoneQuery = p => `"${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}" OR "(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}"`;

// Outdated listings only show the old details, so a search for the current address and
// phone never finds them. Search the previous ones explicitly, directory by directory.
// Other current locations are searched the same way.
function previousQueries(name, previous) {
  const q = [];
  for (const raw of previous.phones) { const p = normPhone(raw); if (p) q.push(phoneQuery(p)); }
  for (const raw of previous.addresses) {
    const a = parseAddress(raw);
    if (!a) continue;
    const loc = [a.city, a.state].filter(Boolean).join(' ');
    if (loc) q.push(`"${name}" ${loc}`);
    if (a.street) q.push(`"${name}" "${a.street}"`);
    if (a.city) for (const k of PRIORITY_KEYS.slice(0, config.discoverySiteQueries)) q.push(`"${name}" ${a.city} site:${PRIORITY_SITES[k]}`);
  }
  for (const domain of previous.websites || []) q.push(`"${domain}" -site:${domain}`);
  return q;
}

// The phone the business's own website shows, when it differs from the Google profile's.
// Most listings copy the number from the website (or a call-tracking number sits on Google),
// so listings under that number never turn up in a search for the profile's phone alone.
export function websitePhones(client, canonical) {
  const own = normPhone(canonical.phone?.value);
  const site = getWebsiteFacts(client.id)?.facts?.phone;
  return [site].flat().map(normPhone).filter(p => p && p !== own);
}

// A full sweep searches every priority directory plus the long tail of smaller ones, by
// name alone, so listings filed under another town or a service area still turn up.
export const SWEEP_SITES = ['chamberofcommerce.com', 'merchantcircle.com', 'hotfrog.com', 'foursquare.com', 'alignable.com', 'dexknows.com', 'showmelocal.com', 'cylex.us.com', 'brownbook.net', 'ezlocal.com', 'citysquares.com', 'bizapedia.com', 'dnb.com', 'birdeye.com', 'instagram.com', 'youtube.com', 'linkedin.com', 'nicelocal.com', 'yellowbook.com', 'expertise.com'];

// "Empire Netting & Fence" is also listed as "Empire Fence & Netting" and "Empire Netting and Fence".
export function nameVariants(name) {
  const out = new Set([name]);
  const m = name.match(/^(\S+(?:\s+\S+)*?)\s+(\S+)\s+(?:&|and)\s+(\S+)$/i);
  if (m) {
    out.add(`${m[1]} ${m[3]} & ${m[2]}`);
    out.add(`${m[1]} ${m[2]} and ${m[3]}`);
    out.add(`${m[1]} ${m[3]} and ${m[2]}`);
  }
  return [...out];
}

// Plain Google searches, the way a person would look for the business: every spelling of the
// name, the phone in each common format, the street address, and each location's town.
// These find the listings and mentions that no directory-by-directory query thinks to ask for.
export function webQueries(canonical, client) {
  const name = canonical.name?.value || client.name;
  const addr = canonical.address?.value;
  const a = typeof addr === 'object' ? addr : parseAddress(addr || '');
  const phone = canonical.phone?.value ? normPhone(canonical.phone.value) : null;
  const own = normUrlHost(client.website || canonical.website?.value);
  const q = nameVariants(name).map(v => `"${v}"${own ? ` -site:${own}` : ''}`);
  if (phone) q.push(`"${phone.slice(0, 3)}-${phone.slice(3, 6)}-${phone.slice(6)}"`, `"(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}"`, `"${phone.slice(0, 3)}.${phone.slice(3, 6)}.${phone.slice(6)}"`);
  if (a?.street) q.push(`"${a.street}" ${a.city || ''}`.trim());
  const first = name.split(/\s+/).slice(0, 2).join(' ');
  for (const loc of [a, ...(client.closing ? [] : getLocations(client).addresses.map(parseAddress))]) {
    if (!loc) continue;
    const town = [loc.city || (!/\d/.test(loc.street || '') ? loc.street : ''), loc.state].filter(Boolean).join(' ');
    if (town) q.push(`"${first}" ${town}`, `"${name}" ${town} reviews`);
  }
  return q;
}

export function buildQueries(canonical, client, { full = false } = {}) {
  const name = canonical.name?.value || client.name;
  const addr = canonical.address?.value;
  const city = typeof addr === 'object' ? addr?.city : (addr || '').split(',').slice(-2, -1)[0]?.trim();
  const state = typeof addr === 'object' ? addr?.state : '';
  const phone = canonical.phone?.value ? normPhone(canonical.phone.value) : null;
  const loc = [city, state].filter(Boolean).join(' ');
  const q = [`"${name}" ${loc}`.trim()];
  if (phone) q.push(phoneQuery(phone));
  q.push(`"${name}" ${loc} reviews`.trim());
  for (const k of PRIORITY_KEYS.slice(0, config.discoverySiteQueries)) q.push(`"${name}" ${city || ''} site:${PRIORITY_SITES[k]}`.replace(/\s+/g, ' '));
  for (const extra of webQueries(canonical, client)) q.push(extra);
  const anyName = nameVariants(name).map(v => `"${v}"`).join(' OR ');
  if (full) for (const site of [...PRIORITY_KEYS.map(k => PRIORITY_SITES[k]), ...SWEEP_SITES]) q.push(`${anyName} site:${site}`);
  for (const p of websitePhones(client, canonical)) { const extra = phoneQuery(p); if (!q.includes(extra)) q.push(extra); }
  for (const extra of previousQueries(name, getPrevious(client))) if (!q.includes(extra)) q.push(extra);
  if (!client.closing) for (const extra of previousQueries(name, getLocations(client))) if (!q.includes(extra)) q.push(extra);
  return q;
}

// Only the chosen directories: one search each, by every spelling of the name or the phone.
export function scopeQueries(canonical, client, keys) {
  const name = canonical.name?.value || client.name;
  const phone = canonical.phone?.value ? normPhone(canonical.phone.value) : null;
  const any = [...nameVariants(name).map(v => `"${v}"`), ...(phone ? [`"${phone.slice(0, 3)}-${phone.slice(3, 6)}-${phone.slice(6)}"`] : [])].join(' OR ');
  return keys.map(siteFor).filter(Boolean).map(site => `${any} site:${site}`);
}

export function addCitation(clientId, url, directory, via, extra = {}) {
  const norm = normalizeUrl(url);
  const existing = get('SELECT id FROM citations WHERE client_id = ? AND url = ?', [clientId, norm]);
  if (existing) return { id: existing.id, created: false };
  const row = insert('citations', { id: uuid(), client_id: clientId, url: norm, directory, discovered_via: via, discovered_at: now(), status: 'active', last_audited_at: null, last_result: null, notes: extra.notes || null, search_snippet: extra.snippet || null });
  return { id: row.id, created: true };
}

// provider may be a comma-separated failover chain, e.g. "google-cse,ddg": when one provider errors, the next takes over.
export async function discover(client, canonical, { provider = config.discoveryProvider, log = console.log, maxQueries = Infinity, full = false, only = null } = {}) {
  let chain = String(provider).split(',').map(s => s.trim()).filter(Boolean);
  // When the ScraperAPI key is present, real Google results are available without any
  // Google Cloud setup. Put that first unless the chain names it already, so an older
  // DISCOVERY_PROVIDER value in the host's environment does not have to be edited.
  if (serpGoogle.available() && !chain.includes('scraperapi-google')) chain = ['scraperapi-google', ...chain];
  // DuckDuckGo through the same key returns real links for about a credit a search, so it leads.
  // It also misses listings Google has (Fitzgerald, Nov 2026: Yelp, the local chamber, a second
  // MapQuest listing and more), so every search is asked of Google too. Google's links are
  // google.com/goto pages that often will not resolve; for those, the site named in Google's
  // display line is searched directly afterwards, which returns the real listing URL.
  if (ddgProxy.available() && !chain.includes('ddg-proxy')) chain = ['ddg-proxy', ...chain];
  for (const name of chain) if (!PROVIDERS[name]) throw new Error(`Unknown discovery provider "${name}" (ddg-proxy | scraperapi-google | google-cse | ddg | serpapi)`);
  let idx = 0;
  const alsoGoogle = () => serpGoogle.available() && chain[idx] !== 'scraperapi-google';
  log(`Discovery providers, in order: ${chain.join(' → ')}${serpGoogle.available() && chain[0] !== 'scraperapi-google' ? ' (every search is also run on Google)' : ''}`);
  const current = () => chain[idx];
  const clientHost = normUrlHost(client.website || canonical.website?.value);
  const phone = canonical.phone?.value ? normPhone(canonical.phone.value) : null;
  const oldPhones = [...getPrevious(client).phones.map(normPhone).filter(Boolean), ...websitePhones(client, canonical)];
  const oldDomains = getPrevious(client).websites || [];
  const onOldDomain = url => { const h = normUrlHost(url); return !!h && oldDomains.some(d => h === d || h.endsWith('.' + d)); };
  // A result has to name this business, not just any fence company in the same town.
  // "site:yelp.com" queries return competitors too, and the audit would then spend
  // credits reading them and flag every field as a conflict. Match on the words that
  // distinguish the business, not the industry or the city it shares with everyone.
  const GENERIC = new Set(['fence', 'fences', 'fencing', 'company', 'co', 'llc', 'inc', 'corp', 'corporation', 'the', 'and', 'of', 'for', 'services', 'service', 'contractor', 'contractors', 'construction', 'gate', 'gates', 'install', 'installation', 'repair']);
  const addrVal = canonical.address?.value;
  const place = typeof addrVal === 'object' ? `${addrVal?.city || ''} ${addrVal?.state || ''}` : String(addrVal || '');
  const placeTokens = new Set(place.toLowerCase().split(/\W+/).filter(Boolean));
  const nameTokens = (canonical.name?.value || client.name).toLowerCase().split(/\W+/).filter(t => t.length > 2);
  const distinctive = nameTokens.filter(t => !GENERIC.has(t) && !placeTokens.has(t));
  const namePhrase = nameTokens.join(' ');
  const clean = str => { try { str = decodeURIComponent(str); } catch { /* keep raw */ } return str.toLowerCase().replace(/[-_+.%/]/g, ' '); };
  const matchesBusiness = r => {
    // The snippet echoes whatever was searched for, so a competitor's page still "mentions"
    // the client there. The URL slug and the page title do not lie; require the match in those.
    const strong = clean(`${r.title} ${r.url}`);
    const anywhere = clean(`${r.title} ${r.snippet} ${r.url}`);
    const digits = anywhere.replace(/\D/g, '');
    if (phone && digits.includes(phone)) return true;
    if (oldPhones.some(p => digits.includes(p))) return true;
    if (oldDomains.some(d => anywhere.includes(d.replace(/[-_+.%/]/g, ' ')))) return true;
    // Two distinctive words ("empire", "netting") must both appear: one alone matches
    // every "Empire Fencing LLC" in the country.
    if (distinctive.length >= 2) return distinctive.every(t => strong.includes(t));
    if (distinctive.length) return distinctive.some(t => strong.includes(t));
    return strong.includes(namePhrase);
  };
  // A common name ("Summit Fence") is shared by companies all over the country, and reading each
  // of their pages costs a Claude call. A result whose title or address line places it in a state
  // the business has never been in, without the business's phone, is one of those namesakes.
  const homeStates = new Set([addrVal && (typeof addrVal === 'object' ? addrVal.state : parseAddress(addrVal)?.state), ...[...getPrevious(client).addresses, ...getLocations(client).addresses].map(a => parseAddress(a)?.state)].map(normState).filter(Boolean));
  const stateNames = Object.keys(STATES);
  const statesIn = r => {
    const found = new Set();
    for (const m of `${r.title} ${r.snippet}`.matchAll(/,\s*([A-Z]{2})\s+\d{5}\b|,\s*([A-Z]{2})\b(?=\s*(?:$|[-|·—]))/g)) { const c = (m[1] || m[2]).toLowerCase(); if (Object.values(STATES).includes(c)) found.add(c); }
    const title = r.title.toLowerCase();
    for (const n of stateNames) if (new RegExp(`,\\s*${n}\\b`).test(title)) found.add(STATES[n]);
    return found;
  };
  const elsewhere = r => {
    if (!homeStates.size) return false;
    const digits = `${r.title} ${r.snippet} ${r.url}`.replace(/\D/g, '');
    if ((phone && digits.includes(phone)) || oldPhones.some(p => digits.includes(p))) return false;
    const found = statesIn(r);
    return found.size > 0 && ![...found].some(s => homeStates.has(s));
  };
  // Outside the known directories, a page counts only when it shows the business's phone or
  // street. Otherwise every namesake company's own website comes back on a name search.
  const streets = [addrVal && (typeof addrVal === 'object' ? addrVal.street : parseAddress(addrVal)?.street), ...getPrevious(client).addresses.map(a => parseAddress(a)?.street)].filter(Boolean).map(s => s.toLowerCase().split(/\s+/).slice(0, 2).join(' '));
  const towns = [addrVal && (typeof addrVal === 'object' ? addrVal.city : parseAddress(addrVal)?.city), ...[...getPrevious(client).addresses, ...getLocations(client).addresses].map(a => parseAddress(a)?.city)].filter(Boolean).map(t => t.toLowerCase().replace(/[^a-z ]/g, ''));
  const showsNap = r => {
    const text = `${r.title} ${r.snippet}`.toLowerCase(), digits = text.replace(/\D/g, '');
    return Boolean((phone && digits.includes(phone)) || oldPhones.some(p => digits.includes(p)) || oldDomains.some(d => text.includes(d)) || streets.some(s => text.includes(s)) || towns.some(t => new RegExp(`\\b${t}\\b`).test(text)));
  };
  const queries = [...new Set(only ? scopeQueries(canonical, client, only) : buildQueries(canonical, client, { full }))].slice(0, maxQueries);
  if (only) log(`Searching only: ${only.map(labelFor).join(', ')}`);
  let added = 0, seen = 0, failedInARow = 0, skipped = 0;
  const pendingHosts = new Set();
  const take = (results, via) => {
    let n = 0;
    for (const r of results) {
      if (!r.url) continue;
      seen++;
      r.url = unwrapUrl(r.url);
      if (onOldDomain(r.url)) continue;
      const c = classifyUrl(r.url, clientHost);
      if (!c || c.kind === 'own-site' || c.kind === 'noise' || c.kind === 'directory-nonprofile') continue;
      if (only && !inScope(only, c.directory, r.url)) continue;
      if (!matchesBusiness(r)) { log(`  · not this business: ${r.url}`); continue; }
      if (elsewhere(r)) { log(`  · same name, another state: ${r.url}`); continue; }
      if (c.kind === 'other' && !only && !showsNap(r)) { log(`  · names the business but shows none of its details: ${r.url}`); continue; }
      const { created } = addCitation(client.id, r.url, c.directory, via, { notes: c.kind === 'other' ? 'Not one of the known directories; kept because its title or address names the business' : null, snippet: [r.title, r.snippet].filter(Boolean).join(' — ') });
      if (created) { n++; log(`  + ${c.directory}: ${r.url}`); }
    }
    return n;
  };
  // One bad response must not end the sweep. Retry a query that failed for a passing reason,
  // skip it if it keeps failing, and only give up on a provider after several queries in a row fail.
  const passing = e => /\b(429|5\d\d)\b|timeout|timed out|fetch failed|ECONNRESET/i.test(e.message);
  for (const query of queries) {
    let results = null, provider = current();
    for (let attempt = 0; results === null; attempt++) {
      try { results = await PROVIDERS[provider].search(query); failedInARow = 0; }
      catch (e) {
        log(`  ! ${provider}: ${e.message.slice(0, 160)}`);
        insert('discovery_log', { id: uuid(), client_id: client.id, provider, query, results_count: 0, new_citations: 0, ran_at: now() });
        if (passing(e) && attempt < 2) { await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); continue; }
        if (++failedInARow < 3) { results = false; break; }
        if (idx + 1 < chain.length) { idx++; provider = current(); failedInARow = 0; attempt = -1; log(`  → failing over to ${provider}`); continue; }
        results = 'stop';
      }
    }
    if (results === 'stop') { log('  all discovery providers failed; stopping (inventory so far is kept)'); break; }
    if (results === false) { skipped++; log(`  skipped after repeated errors: ${query}`); continue; }
    let googleCount = 0;
    if (alsoGoogle()) {
      try {
        const more = await serpGoogle.search(query);
        googleCount = more.length;
        const have = new Set(results.map(r => unwrapUrl(r.url)));
        for (const r of more) {
          if (r.url) { if (!have.has(unwrapUrl(r.url))) { results.push(r); have.add(unwrapUrl(r.url)); } continue; }
          if (!r.host || pendingHosts.has(r.host)) continue;
          const probe = { title: r.title, snippet: r.snippet, url: `https://${r.host}/${r.path}` };
          const c = classifyUrl(`https://${r.host}/`, clientHost);
          if (!c || c.kind === 'own-site' || c.kind === 'noise') continue;
          if (only && !inScope(only, c.directory, `https://${r.host}/`)) continue;
          if (matchesBusiness(probe) && !elsewhere(probe)) pendingHosts.add(r.host);
        }
      } catch (e) { log(`  ! scraperapi-google: ${e.message.slice(0, 160)}`); }
    }
    const newHere = take(results, provider);
    added += newHere;
    insert('discovery_log', { id: uuid(), client_id: client.id, provider, query, results_count: results.length, new_citations: newHere, ran_at: now() });
    log(`  ${query}  →  ${results.length} results${googleCount ? ` (Google ${googleCount})` : ''}, ${newHere} new`);
  }
  if (skipped) log(`  ${skipped} search(es) skipped after repeated errors`);
  // Sites Google listed the business on, but whose links Google would not hand over.
  if (pendingHosts.size && ddgProxy.available()) {
    const short = (canonical.name?.value || client.name).replace(/,?\s+(inc|llc|co|corp|ltd)\.?$/i, '').trim();
    log(`Looking up ${pendingHosts.size} site(s) Google found the business on: ${[...pendingHosts].join(', ')}`);
    for (const host of pendingHosts) {
      const query = `site:${host} "${short}"`;
      let results;
      try { results = await ddgProxy.search(query); } catch (e) { log(`  ! ddg-proxy: ${e.message.slice(0, 160)}`); continue; }
      const newHere = take(results, 'google+ddg-proxy');
      added += newHere;
      insert('discovery_log', { id: uuid(), client_id: client.id, provider: 'google+ddg-proxy', query, results_count: results.length, new_citations: newHere, ran_at: now() });
      log(`  ${query}  →  ${results.length} results, ${newHere} new`);
    }
  }
  added += await ownSiteLinks(client, canonical, clientHost, log, only);
  return { queries: queries.length, seen, added, skipped, provider: current() };
}

// The business's own website links to its Facebook, Yelp, BBB and other profiles. Those links
// are certain to be the business, and some of them never surface in any search.
async function ownSiteLinks(client, canonical, clientHost, log, only = null) {
  const site = client.website || canonical.website?.value;
  if (!site) return 0;
  let html = '';
  try { const res = await fetchWithTimeout(site); html = await res.text(); }
  catch (e) { log(`  ! could not read ${site} for profile links: ${e.message.slice(0, 120)}`); return 0; }
  let added = 0;
  for (const m of html.matchAll(/href=["'](https?:\/\/[^"'#\s]+)["']/gi)) {
    const url = m[1].replace(/&amp;/g, '&');
    const c = classifyUrl(url, clientHost);
    if (!c || c.kind !== 'profile' || (only && !inScope(only, c.directory, url))) continue;
    const { created } = addCitation(client.id, url, c.directory, 'own-site', { notes: 'Linked from the business website' });
    if (created) { added++; log(`  + ${c.directory}: ${url} (linked from the website)`); }
  }
  return added;
}

export function inventory(clientId) {
  return all('SELECT * FROM citations WHERE client_id = ? ORDER BY directory, url', [clientId]);
}
