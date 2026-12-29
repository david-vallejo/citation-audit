import { DIRECTORIES, PRIORITY_SITES } from './directories.js';
import { all, get, insert, update, run, uuid, now } from '../db.js';

// An audit can cover every directory (the default) or only the ones someone picked. A scope is
// { keys, preset }: known directory keys ("yelp") and, for anything else, plain domains ("local.yahoo.com").

const LABELS = { yelp: 'Yelp', yellowpages: 'Yellow Pages', bbb: 'BBB', angi: 'Angi', homeadvisor: 'HomeAdvisor', houzz: 'Houzz', thumbtack: 'Thumbtack', porch: 'Porch', buildzoom: 'BuildZoom', nextdoor: 'Nextdoor', facebook: 'Facebook', mapquest: 'MapQuest', manta: 'Manta', superpages: 'Superpages', merchantcircle: 'MerchantCircle', hotfrog: 'Hotfrog', chamberofcommerce: 'ChamberofCommerce.com', foursquare: 'Foursquare', alignable: 'Alignable', dexknows: 'DexKnows', elocal: 'eLocal', showmelocal: 'ShowMeLocal', cylex: 'Cylex', brownbook: 'Brownbook', ezlocal: 'EZlocal', citysquares: 'CitySquares', local: 'Local.com', localsearch: 'Localsearch', yellowbook: 'Yellowbook', bizapedia: 'Bizapedia', dnb: 'Dun & Bradstreet', expertise: 'Expertise', birdeye: 'Birdeye', crunchbase: 'Crunchbase', linkedin: 'LinkedIn', instagram: 'Instagram', pinterest: 'Pinterest', youtube: 'YouTube', x: 'X (Twitter)', 'bing-places': 'Bing Places', 'apple-maps': 'Apple Maps', nicelocal: 'NiceLocal', yellowpagecity: 'YellowPageCity', americanfenceassociation: 'American Fence Association', fencecertified: 'FenceCertified', thefencegroup: 'The Fence Group', 'local.yahoo.com': 'Yahoo Local', 'ibegin.com': 'iBegin', 'servicextc.com': 'ServiceXTC' };
const ALIASES = { yp: 'yellowpages', betterbusinessbureau: 'bbb', chamber: 'chamberofcommerce', angieslist: 'angi', fb: 'facebook', ig: 'instagram', twitter: 'x', bing: 'bing-places', bingmaps: 'bing-places', apple: 'apple-maps', applebusinessconnect: 'apple-maps', yahoo: 'local.yahoo.com', dunandbradstreet: 'dnb', afa: 'americanfenceassociation' };
// No search engine shows these, so they are always a hand check.
export const UNSEARCHABLE_KEYS = ['bing-places', 'apple-maps'];

const squash = s => s.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');
const siteFromPattern = d => d.host.source.replace('(^|\\.)', '').replace(/\$$/, '').replace(/\\/g, '').replace(/^\(([^|)]+)[^)]*\)/, '$1');
export const labelFor = key => LABELS[key] || key;
export const siteFor = key => UNSEARCHABLE_KEYS.includes(key) ? null : PRIORITY_SITES[key] || (key.includes('.') ? key : (d => d ? siteFromPattern(d) : null)(DIRECTORIES.find(d => d.key === key)));
export const knownDirectories = () => DIRECTORIES.map(d => ({ key: d.key, label: labelFor(d.key) })).sort((a, b) => a.label.localeCompare(b.label));

const byName = new Map(Object.entries(ALIASES));
for (const [key, label] of Object.entries(LABELS)) byName.set(squash(label), key);
for (const d of DIRECTORIES) byName.set(squash(d.key), d.key);

// "Yelp, BBB, yellow pages, local.yahoo.com" → keys, plus anything that could not be understood.
export function parseDirectories(text) {
  const keys = [], unknown = [];
  for (const raw of String(text || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean)) {
    let key = byName.get(squash(raw));
    if (!key) {
      const host = raw.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host)) key = DIRECTORIES.find(d => d.host.test(host))?.key || host;
    }
    if (!key) unknown.push(raw); else if (!keys.includes(key)) keys.push(key);
  }
  return { keys, unknown };
}

export function inScope(keys, directory, url) {
  if (keys.includes(directory)) return true;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return keys.some(k => k.includes('.') && (host === k || host.endsWith(`.${k}`)));
}

export function runScope(auditRun) {
  try { const s = JSON.parse(auditRun?.directories_json || 'null'); return s?.keys?.length ? s : null; } catch { return null; }
}
export const scopeText = scope => scope ? `${scope.preset ? `${scope.preset}: ` : ''}${scope.keys.map(labelFor).join(', ')}` : 'All directories';
// Kept out of the way of a full audit's file from the same day.
export const scopeSuffix = scope => scope ? `-${(scope.preset || 'Selected-Directories').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')}` : '';

export const listPresets = () => all('SELECT * FROM directory_presets ORDER BY name').map(p => ({ ...p, keys: JSON.parse(p.keys_json) }));
export function getPreset(name) {
  const p = listPresets().find(x => x.name.toLowerCase() === String(name || '').trim().toLowerCase());
  if (!p) throw new Error(`No preset called "${name}". Saved presets: ${listPresets().map(x => x.name).join(', ') || 'none yet'}`);
  return p;
}
export function savePreset(name, keys) {
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new Error('Give the preset a name');
  if (!keys.length) throw new Error('Pick at least one directory');
  const old = listPresets().find(x => x.name.toLowerCase() === clean.toLowerCase());
  if (old) { update('directory_presets', old.id, { name: clean, keys_json: JSON.stringify(keys), updated_at: now() }); return { name: clean, keys, replaced: true }; }
  insert('directory_presets', { id: uuid(), name: clean, keys_json: JSON.stringify(keys), created_at: now(), updated_at: now() });
  return { name: clean, keys, replaced: false };
}
export function deletePreset(name) { const p = getPreset(name); run('DELETE FROM directory_presets WHERE id = ?', [p.id]); return p; }

// What someone asked for, as a scope, or null for every directory. Picked directories win over a preset.
export function resolveScope({ only, preset } = {}) {
  if (only) {
    const { keys, unknown } = parseDirectories(only);
    if (unknown.length) throw new Error(`Not a directory this tool knows: ${unknown.join(', ')}. Use a name such as Yelp, or a web address such as local.yahoo.com.`);
    if (!keys.length) throw new Error('Pick at least one directory');
    const same = preset && listPresets().find(p => p.name.toLowerCase() === String(preset).toLowerCase() && p.keys.length === keys.length && p.keys.every(k => keys.includes(k)));
    return { keys, preset: same ? same.name : null };
  }
  if (preset) { const p = getPreset(preset); return { keys: p.keys, preset: p.name }; }
  return null;
}
