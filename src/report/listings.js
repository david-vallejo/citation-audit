import { all, getCanonical, getPrevious, getLocations } from '../db.js';
import { effectiveFindings } from '../audit.js';
import * as N from '../compare/normalize.js';
import { runScope, inScope, labelFor, UNSEARCHABLE_KEYS } from '../discovery/scope.js';
import { STATES, normState } from '../compare/states.js';
import { displayCanonical, comparePhone, compareWebsite } from '../compare/classify.js';

// Turns one audit run into the client deliverable: every real listing with a plain-English
// status and what to fix, the pages that only mention the business, and the key findings.
// Same rules every run, so the spreadsheet reads the same no matter who runs the audit.

export const CORRECT = 'Correct';
export const FIX = 'Needs Correction';
export const WRONG_LOCATION = 'Wrong Location - Remove';
export const CHECK = 'Check Manually';
export const NOT_FOUND = 'Not Found - Create Listing';
export const STATUS_ORDER = [WRONG_LOCATION, FIX, CHECK, CORRECT, NOT_FOUND];

// The directories every local business should be on. When the audit turns up no listing on
// one of them, the report says so, so a short list reads as "missing here" rather than "done".
// Bing Places and Apple Maps are not visible to web search at all, so they are always checked by hand.
const CORE = [
  ['facebook', 'Facebook'], ['yelp', 'Yelp'], ['bbb', 'BBB'], ['yellowpages', 'YellowPages'], ['mapquest', 'MapQuest'],
  ['nextdoor', 'Nextdoor'], ['angi', 'Angi'], ['homeadvisor', 'HomeAdvisor'], ['thumbtack', 'Thumbtack'], ['houzz', 'Houzz'],
  ['manta', 'Manta'], ['chamberofcommerce', 'ChamberofCommerce.com'], ['superpages', 'Superpages'], ['foursquare', 'Foursquare'],
];
const UNSEARCHABLE = [['bing-places', 'Bing Places', 'https://www.bingplaces.com'], ['apple-maps', 'Apple Maps (Apple Business Connect)', 'https://businessconnect.apple.com']];

// Closing-location mode: the report lists only what still points at the location that is
// closing, so the client knows what to mark closed or repoint before it shuts down.
export const CLOSING = 'Closing Location - Mark Closed';
export const CLOSING_PHONE = 'Uses Closing Phone - Update';
export const CLOSING_ORDER = [CLOSING, CLOSING_PHONE, CHECK];

export function sameStreet(found, expected) {
  const x = N.parseAddress(found), c = N.parseAddress(expected);
  if (!x?.street || !c?.street) return false;
  const a = N.splitStreet(x.street).base, b = N.splitStreet(c.street).base;
  if (a && a === b) return true;
  const num = s => (s.match(/^\d+/) || [''])[0], word = s => s.replace(/^\d+\s*/, '').split(' ')[0] || '';
  return Boolean(num(a)) && num(a) === num(b) && word(a) === word(b);
}

export function closingMatch({ address, phone, text = '' }, closing) {
  if (address && sameStreet(address, closing.address)) return 'address';
  const p = N.normPhone(closing.phone);
  if (p && N.normPhone(phone) === p) return 'phone';
  const t = text.toLowerCase(), digits = text.replace(/\D/g, '');
  if ((p && digits.includes(p)) || (closing.street && t.includes(closing.street.toLowerCase())) || (closing.city && new RegExp(`\\b${closing.city.toLowerCase().replace(/[^a-z ]/g, '')}\\b`).test(t))) return 'mention';
  return null;
}

const NAP_FIELDS = ['name', 'address', 'phone', 'website'];
// Throwaway reverse-phone-lookup pages hosted on cloud storage buckets; never a real listing.
const SPAM_HOST = /(\.web\.core\.windows\.net|\.s3\.amazonaws\.com|storage\.googleapis\.com|\.googleapis\.com)$/;
const SOCIAL = /(^|\.)(facebook|instagram|youtube|tiktok|x|twitter|pinterest)\.com$/;
const DIRECTORY_LABELS = { bbb: 'BBB', yelp: 'Yelp', yellowpages: 'YellowPages', mapquest: 'MapQuest', manta: 'Manta', houzz: 'Houzz', nextdoor: 'Nextdoor', linkedin: 'LinkedIn', facebook: 'Facebook', instagram: 'Instagram', youtube: 'YouTube', angi: 'Angi', homeadvisor: 'HomeAdvisor', thumbtack: 'Thumbtack', chamberofcommerce: 'ChamberofCommerce.com', showmelocal: 'ShowMeLocal', foursquare: 'Foursquare', thefencegroup: 'The Fence Group', superpages: 'Superpages', 'fencetrac.com': 'FenceTrac', 'thebluebook.com': 'The Blue Book', 'napc.pro': 'NAPC Directory', 'network.procore.com': 'Procore Network', 'projects.constructconnect.com': 'ConstructConnect', 'cgmimm.com': 'CGMIMM', 'fenceshow.com': 'Fence Show', 'business.liba.org': 'LIBA', 'tiktok.com': 'TikTok', buildzoom: 'BuildZoom', porch: 'Porch', merchantcircle: 'MerchantCircle', hotfrog: 'Hotfrog', alignable: 'Alignable', dnb: 'Dun & Bradstreet', birdeye: 'Birdeye' };

// The same profile at another address: a mobile host, a reworded slug, or a sub-page of one BBB or MapQuest listing.
const PROFILE_ID = { bbb: /-(\d{4}-\d+)(?=\/|$)/, mapquest: /-(\d{6,})\/?$/, yelp: /\/biz\/([^/?]+)/ };
export function profileKey(directory, url) {
  const u = new URL(url), id = PROFILE_ID[directory] && u.pathname.match(PROFILE_ID[directory]);
  if (!id || /\/addressId\/\d+/.test(u.pathname)) return null;
  return `${directory}:${id[1]}`;
}

const host = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
export const siteLabel = (directory, url) => DIRECTORY_LABELS[directory] || (directory && !directory.includes('.') ? directory : host(url).replace(/^(ye|sd|ls|ch|es)\./, ''));

// Older runs predate page_kind; read the same answer out of the extraction notes.
function inferKind(data, reasons) {
  if (data?.page_kind) return data.page_kind;
  const t = `${data?.notes || ''} ${reasons}`.toLowerCase();
  if (/http 4\d\d|error page|login|captcha|security verification|challenge|failed to load|forbidden|could not fetch/.test(t)) return 'blocked';
  if (/not the target|different business|does not match the target|is for [a-z].* in [a-z]/.test(t) && !/same business|is the target/.test(t)) return 'other_business';
  if (/article|press release|news|job posting|registration|roster|blog|archive page|testimonials page|terms and conditions|organization chart|sponsor/.test(t)) return 'mention';
  if (data && data.is_profile_page === false && !data.name) return 'mention';
  return 'target_listing';
}

function addressParts(a) {
  const p = N.parseAddress(a);
  if (!p) return null;
  if (!p.city && p.street && !/\d/.test(p.street)) return { ...p, city: p.street, street: '' };
  return p;
}

function note(f, ctx) {
  const found = f.found || '(blank)';
  switch (f.field) {
    case 'name': return `Business name shows "${found}". Should be "${f.expected}".`;
    case 'phone':
      if ((f.reason || '').startsWith('Still shows the previous') || ctx.oldPhones.has(N.normPhone(f.found))) return `Old phone number: ${found}. Update to ${f.expected}.`;
      return ctx.knownPhones.has(N.normPhone(f.found)) ? '' : `Phone shows ${found}. Should be ${f.expected}. Confirm with the client whether this number is theirs.`;
    case 'website': return (f.reason || '').startsWith('Still shows the previous') ? `Links to the old website (${found}). Update to ${f.expected}.` : `Website link points to ${found}. Should be ${f.expected}.`;
    case 'address': {
      if ((f.reason || '').startsWith('Still shows the previous')) return `Old address (${found}). Update to ${f.expected}.`;
      const x = addressParts(f.found), c = addressParts(f.expected);
      if (x?.city && c?.city && N.clean(x.city) !== N.clean(c.city)) return `Shows ${found}, a different city. Update to ${f.expected}.`;
      if (/PO Box|P\.O\./i.test(found)) return `Shows a PO box (${found}) instead of the street address. Update to ${f.expected}.`;
      return `Address shows "${found}". Should be "${f.expected}".`;
    }
    default: return '';
  }
}

export function buildListings(run, client) {
  const rows = effectiveFindings(run.id);
  const canonical = getCanonical(client.id);
  const locations = getLocations(client), previous = getPrevious(client);
  const knownPhones = new Set([canonical.phone?.value, ...locations.phones, ...previous.phones].map(N.normPhone).filter(Boolean));
  const homeState = normState(addressParts(displayCanonical('address', canonical.address?.value))?.state);
  const okStates = new Set([homeState, ...[...locations.addresses, ...previous.addresses].map(a => normState(addressParts(a)?.state))].filter(Boolean));
  const ctx = { knownPhones, oldPhones: new Set(previous.phones.map(N.normPhone).filter(Boolean)) };
  const closingAddr = displayCanonical('address', canonical.address?.value);
  const closingParts = addressParts(closingAddr) || {};
  const closing = client.closing ? { address: closingAddr, phone: canonical.phone?.value, city: closingParts.city || '', street: (closingParts.street || '').trim() } : null;
  const closingPhone = closing ? N.fmtPhone(closing.phone) : '';

  const snaps = new Map(all('SELECT citation_id, extracted_json, fetch_method, http_status FROM snapshots WHERE run_id = ?', [run.id]).map(s => [s.citation_id, s]));
  const current = new Map(all('SELECT id, status, search_snippet FROM citations WHERE client_id = ?', [client.id]).map(c => [c.id, c]));
  const byCitation = new Map();
  for (const r of rows) { if (!byCitation.has(r.citation_id)) byCitation.set(r.citation_id, []); byCitation.get(r.citation_id).push(r); }

  const listings = [], mentions = [], excluded = [];
  for (const [id, fs] of byCitation) {
    const c = fs[0], cur = current.get(id), snap = snaps.get(id) || {};
    if (!cur || cur.status !== 'active') { excluded.push({ url: c.url, why: `marked ${cur?.status || 'removed'}` }); continue; }
    let data = null;
    try { data = JSON.parse(snap.extracted_json || 'null'); } catch { data = null; }
    if (SPAM_HOST.test(host(c.url))) { excluded.push({ url: c.url, why: 'spam phone-lookup page' }); continue; }
    if (([404, 410].includes(snap.http_status) || /\b410\b|page has been removed/i.test(data?.notes || '')) && !data?.address && !data?.phone) { excluded.push({ url: c.url, why: `page gone (HTTP ${snap.http_status})` }); continue; }
    const live = fs.filter(f => f.effective_status !== 'dismissed');
    const kind = inferKind(data, fs.map(f => f.reason || '').join(' '));
    const shown = {
      name: data?.name || '',
      address: data?.address ? N.fmtAddress(data.address) : '',
      phone: data?.phone ? (N.normPhone(data.phone) ? N.fmtPhone(data.phone) : data.phone) : '',
    };
    const site = siteLabel(c.directory, c.url);
    let phoneIsClient = knownPhones.has(N.normPhone(data?.phone));
    let st = normState(addressParts(data?.address)?.state);
    // Read as "not the target" yet showing the client's phone: the client's listing, filed in the wrong place.
    // The notes also restate the client's own phone when ruling a page out, so only a sentence saying it matches counts.
    const phoneMatches = (data?.notes || '').split(/(?<=\.)\s+|[;,]\s*(?=but\b|however\b|while\b)/i).filter(s => /\bmatches\b/i.test(s) && !/\b(none|not|no)\b[^.]{0,20}\bmatch/i.test(s)).join(' ');
    if (!st && kind === 'other_business' && [...knownPhones].some(p => phoneMatches.replace(/\D/g, '').includes(p))) {
      const named = (data?.notes || '').match(/\b([A-Z][A-Za-z.]+(?: [A-Z][A-Za-z.]+)*),\s*([A-Z][a-z]+(?: [A-Z][a-z]+)?|[A-Z]{2})\b/);
      if (named && STATES[N.clean(named[2])] || named?.[2]?.length === 2) { st = normState(named[2]); phoneIsClient = true; if (!shown.address) shown.address = `${named[1]}, ${st.toUpperCase()}`; if (!shown.phone) shown.phone = N.fmtPhone([...knownPhones][0]); }
    }
    // A blocked page still has its search result: "Empire Netting & Fence - Atlanta, GA - (402)682-7658".
    if (!st && cur.search_snippet) {
      const snip = cur.search_snippet, digits = snip.replace(/\D/g, '');
      const where = snip.match(/\b([A-Z][A-Za-z.]+(?: [A-Z][A-Za-z.]+)*),\s*([A-Z]{2})\b/);
      if (where && [...knownPhones].some(p => digits.includes(p))) { st = normState(where[2]); phoneIsClient = true; if (!shown.address) shown.address = `${where[1]}, ${where[2]}`; }
    }
    const hours = live.find(f => f.field === 'hours' && f.effective_status === 'conflict' && f.found && f.expected);
    const base = { site, url: c.url, directory: c.directory, ...shown, ...(hours ? { hours: { found: hours.found, expected: hours.expected } } : {}) };

    if (closing) {
      if (kind === 'other_business') { excluded.push({ url: c.url, why: 'a different business' }); continue; }
      const text = [c.url, cur.search_snippet, data?.notes, data?.name, shown.address].filter(Boolean).join(' ');
      const m = closingMatch({ address: data?.address ? shown.address : '', phone: data?.phone, text }, closing);
      const listed = SOCIAL.test(host(c.url)) || Boolean(DIRECTORY_LABELS[c.directory]);
      const where = closing.city || 'closing';
      if (SOCIAL.test(host(c.url)) && m !== 'address' && m !== 'phone') { listings.push({ ...base, status: CHECK, notes: `The business's own social profile. Open the About section and check whether it still lists the ${where} address or phone.`, issue: { type: 'manual' } }); continue; }
      if (!m || (m === 'mention' && (data?.address || data?.phone))) { excluded.push({ url: c.url, why: 'another location' }); continue; }
      if (kind === 'mention' && !listed) { mentions.push({ site, url: c.url, what: (data?.notes || cur.search_snippet || '').split(/(?<=\.)\s/)[0].slice(0, 220) }); continue; }
      if (m === 'address') {
        const otherPhone = shown.phone && N.normPhone(shown.phone) !== N.normPhone(closing.phone) ? ` It shows the phone as ${shown.phone}.` : '';
        listings.push({ ...base, status: CLOSING, notes: `Lists the ${where} location.${otherPhone} Mark it permanently closed, or remove it, when the location closes.`, issue: { type: 'closing' } });
      } else if (m === 'phone') {
        listings.push({ ...base, status: CLOSING_PHONE, notes: `Shows ${shown.address || 'a different address'} with the ${where} location's phone, ${closingPhone}. If that number is being shut off, change it to a line that stays active.`, issue: { type: 'closing_phone', key: shown.address } });
      } else {
        listings.push({ ...base, status: CHECK, notes: `Mentions the ${where} location but the page could not be fully read. Open it and check whether it lists the closing location.`, issue: { type: 'manual' } });
      }
      continue;
    }

    if (phoneIsClient && st && okStates.size && !okStates.has(st)) {
      listings.push({ ...base, status: WRONG_LOCATION, wrong: ['address'], notes: `Listed in ${shown.address || st.toUpperCase()} with the client's phone number. The business has no location there; request removal.`, issue: { type: 'wrong_location', key: (() => { const a = addressParts(shown.address); return a?.city ? `${a.city}, ${st.toUpperCase()}` : st.toUpperCase(); })() } });
      continue;
    }
    const social = SOCIAL.test(host(c.url)) || /(^|\.)tiktok\.com$/.test(host(c.url));
    const directory = social || Boolean(DIRECTORY_LABELS[c.directory]);
    if (kind === 'other_business') { excluded.push({ url: c.url, why: 'a different business' }); continue; }
    // Same name, in a state the client has never been in, without the client's phone: a namesake company.
    if (!phoneIsClient && st && okStates.size && !okStates.has(st)) { excluded.push({ url: c.url, why: 'a different business with the same name' }); continue; }
    if (kind === 'mention' && !directory && /does not mention|contains no information matching|no information (about|matching)|not the target business|neither appears to be/i.test(data?.notes || '')) { excluded.push({ url: c.url, why: 'does not mention the business' }); continue; }
    if (kind === 'mention' && !directory) { mentions.push({ site, url: c.url, what: (data?.notes || cur.search_snippet || '').split(/(?<=\.)\s/)[0].slice(0, 220) }); continue; }

    // Re-check phone and website with today's rules, so an older run's hidden phone or
    // snippet-truncated link does not show up as an error.
    const recheck = f => f.field === 'phone' ? comparePhone(f.expected, f.found).status : f.field === 'website' ? compareWebsite(f.expected, f.found).status : 'conflict';
    const conflicts = live.filter(f => NAP_FIELDS.includes(f.field) && f.effective_status === 'conflict' && recheck(f) === 'conflict');
    const hasData = shown.address || shown.phone;
    if (kind === 'blocked' || kind === 'mention' || !hasData) {
      listings.push({ ...base, status: CHECK, notes: social ? 'Social profile. Open it and confirm the About/bio details.' : 'Site blocks automated checks. Open it and confirm the name, address and phone.', issue: { type: 'manual' } });
      continue;
    }
    if (!conflicts.length) { listings.push({ ...base, status: CORRECT, notes: '' }); continue; }
    const notes = conflicts.map(f => note(f, ctx)).filter(Boolean);
    const issues = conflicts.map(f => {
      if (f.field === 'name') return { type: 'name', key: f.found };
      if (f.field === 'phone' && !knownPhones.has(N.normPhone(f.found))) return { type: 'phone', key: N.normPhone(f.found) ? N.fmtPhone(f.found) : f.found };
      if (f.field === 'address') {
        const x = addressParts(f.found), cAddr = addressParts(f.expected);
        if (x?.city && cAddr?.city && N.clean(x.city) !== N.clean(cAddr.city)) return { type: 'other_city', key: [x.city, normState(x.state).toUpperCase()].filter(Boolean).join(', ') };
        return { type: 'address' };
      }
      if (f.field === 'website') return { type: 'website' };
      return null;
    }).filter(Boolean);
    if (!notes.length) { listings.push({ ...base, status: CORRECT, notes: '' }); continue; }
    // The values a reader should see in red: every field that produced a note.
    const wrong = [...new Set(conflicts.filter(f => note(f, ctx)).map(f => f.field))];
    listings.push({ ...base, status: FIX, notes: notes.join(' '), issues, wrong, diffs: conflicts.filter(f => note(f, ctx)).map(f => ({ field: f.field, found: f.found || '', expected: f.expected || '' })) });
  }

  // The same page reached through a language subdomain, a translated path or a tracking
  // query is one listing. Partner sites with several pages about the business count once.
  const rank = l => (l.address ? 2 : 0) + (l.phone ? 2 : 0) + (l.name ? 1 : 0) + (l.status === CHECK ? -5 : 0);
  const keyOf = l => {
    const u = new URL(l.url), h = u.hostname.replace(/^(www|[a-z]{2})\./, '');
    const fbId = /(^|\.)facebook\.com$/.test(h) && (l.url.match(/\d{12,}/) || [])[0];
    if (fbId) return `facebook:${fbId}`;
    if (closing && l.status === CHECK && SOCIAL.test(h)) return h;
    const profile = profileKey(l.directory, l.url);
    if (profile) return profile;
    return DIRECTORY_LABELS[l.directory] ? `${h}${u.pathname.replace(/^\/[a-z]{2}(?=\/)/, '').replace(/\/$/, '')}${/\.aspx$|\.php$/.test(u.pathname) ? u.search : ''}` : h;
  };
  // Between two addresses of one profile, link the one filed under the right city, on the desktop site, and not a sub-page.
  const homeCity = (addressParts(closingAddr)?.city || '').toLowerCase().replace(/[^a-z]+/g, '-');
  const plain = url => url.length + (/^https?:\/\/m\./.test(url) ? 1000 : 0) - (homeCity && url.toLowerCase().includes(homeCity) ? 500 : 0);
  const best = new Map();
  for (const l of listings) { const k = keyOf(l); const b = best.get(k); if (!b || rank(l) > rank(b) || (rank(l) === rank(b) && plain(l.url) < plain(b.url))) best.set(k, l); }
  listings.splice(0, listings.length, ...best.values());

  // Two listings on one directory for the same business: one of them should go.
  // A page nobody could read is not known to be the business, so it is never called a duplicate.
  // BBB shows each extra address of one profile at its own /addressId/ URL; that is one listing, not a duplicate.
  const bbbExtra = l => l.directory === 'bbb' && /\/addressId\/\d+/.test(l.url);
  for (const l of listings) if (bbbExtra(l) && l.status === FIX) l.notes = `The business's BBB profile still lists ${l.address || 'an old address'} as an extra location. Remove that location from the profile.`;
  const perSite = new Map();
  for (const l of listings) if (l.status !== WRONG_LOCATION && l.status !== CHECK && !bbbExtra(l) && DIRECTORY_LABELS[l.directory]) perSite.set(l.site, (perSite.get(l.site) || 0) + 1);
  for (const l of listings) {
    const n = bbbExtra(l) ? 1 : perSite.get(l.site);
    if (n > 1 && l.status !== WRONG_LOCATION && l.status !== CHECK && !closing) l.notes = `${l.notes ? l.notes + ' ' : ''}One of ${n} listings on ${l.site}; merge the duplicates or remove the extra.`.trim();
  }
  if (!closing) {
    // An audit of chosen directories reports what is missing from those, not from the usual list.
    const scope = runScope(run);
    const core = scope ? scope.keys.filter(k => !UNSEARCHABLE_KEYS.includes(k)).map(k => [k, labelFor(k)]) : CORE;
    const found = listings.filter(l => l.status !== WRONG_LOCATION);
    const have = { has: key => found.some(l => inScope([key], l.directory, l.url)) };
    for (const [key, label] of core) if (!have.has(key)) listings.push({ site: label, url: '', directory: key, name: '', address: '', phone: '', status: NOT_FOUND, notes: `No ${label} listing for this business turned up in search. Search ${label} once by name and phone to be sure, then create the listing with the correct name, address and phone.`, issue: { type: 'not_found' } });
    for (const [key, label, url] of UNSEARCHABLE) if (!have.has(key) && (!scope || scope.keys.includes(key))) listings.push({ site: label, url, directory: key, name: '', address: '', phone: '', status: CHECK, notes: `${label} is not visible to web search, so it cannot be checked automatically. Look the business up there and confirm or claim the listing.`, issue: { type: 'unsearchable' } });
  }
  const order = closing ? CLOSING_ORDER : STATUS_ORDER;
  listings.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.site.localeCompare(b.site));
  return { listings, mentions, excluded, findings: closing ? closingFindings(listings, closing, excluded) : keyFindings(listings), canonical, closing };
}

const list = arr => { const u = [...new Set(arr)]; return u.length <= 2 ? u.join(' and ') : `${u.slice(0, -1).join(', ')} and ${u.at(-1)}`; };

export function keyFindings(listings) {
  const out = [];
  const group = type => {
    const m = new Map();
    for (const l of listings) for (const i of [...(l.issues || []), ...(l.issue ? [l.issue] : [])]) if (i.type === type) { const k = i.key || ''; if (!m.has(k)) m.set(k, []); m.get(k).push(l.site); }
    return m;
  };
  const cities = group('other_city');
  if (cities.size) out.push(`Listings still show other or old addresses: ${[...cities].map(([city, sites]) => `${city} (${list(sites)})`).join('; ')}.`);
  const wrong = group('wrong_location');
  if (wrong.size) out.push(`${[...wrong.values()].flat().length} listing(s) place the business in a location it does not have, using its real phone number: ${[...wrong].map(([where, sites]) => `${where} (${list(sites)})`).join('; ')}. These usually come from a bad data feed and should be removed.`);
  const names = group('name');
  if (names.size) out.push(`The business name appears differently on ${[...names.values()].flat().length} listing(s): ${[...names].map(([n, sites]) => `"${n}" (${list(sites)})`).join('; ')}.`);
  const phones = group('phone');
  if (phones.size) out.push(`Unrecognized phone numbers: ${[...phones].map(([p, sites]) => `${p} on ${list(sites)}`).join('; ')}. Confirm with the client.`);
  const addr = group('address');
  if (addr.size) out.push(`Address errors in the right city (wrong street, missing parts, typos): ${list([...addr.values()].flat())}.`);
  const manual = group('manual');
  if (manual.size) out.push(`${[...manual.values()].flat().length} listing(s) block automated checks and need a quick manual look: ${list([...manual.values()].flat())}.`);
  const unsearchable = group('unsearchable');
  if (unsearchable.size) out.push(`${list([...unsearchable.values()].flat())} cannot be searched automatically; check them by hand.`);
  const missing = group('not_found');
  if (missing.size) out.push(`No listing found on ${[...missing.values()].flat().length} director${[...missing.values()].flat().length === 1 ? 'y' : 'ies'}: ${list([...missing.values()].flat())}. These are citations to build.`);
  return out;
}

export function closingFindings(listings, closing, excluded = []) {
  const out = [], where = closing.city || 'closing';
  const of = st => listings.filter(l => l.status === st).map(l => l.site);
  const addr = of(CLOSING), phone = listings.filter(l => l.status === CLOSING_PHONE), manual = of(CHECK);
  if (addr.length) out.push(`${addr.length} listing(s) show the ${where} location and should be marked permanently closed or removed when it closes: ${list(addr)}.`);
  if (phone.length) out.push(`${phone.length} listing(s) at other addresses use the ${where} phone, ${N.fmtPhone(closing.phone)}: ${phone.map(l => `${l.site}${l.address ? ` (${l.address})` : ''}`).join('; ')}. If that number is shut off these listings stop working, so update the phone first.`);
  if (manual.length) out.push(`${manual.length} page(s) mention the ${where} location but could not be fully read; check them by hand: ${list(manual)}.`);
  const others = excluded.filter(e => e.why === 'another location').length;
  if (others) out.push(`${others} other listing(s) belong to the business's other locations and are not included here.`);
  if (!addr.length && !phone.length) out.push(`No listings were found that still show the ${where} address or phone.`);
  return out;
}
