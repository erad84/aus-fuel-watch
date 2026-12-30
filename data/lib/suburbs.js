'use strict';

// Best-effort suburb for a station whose feed gives none. Uses the same G-NAF
// locality index as the viewer and settings suburb pickers.

const fs = require('fs');
const path = require('path');
const { distanceKm } = require('./regions');

const ROOT = path.join(__dirname, '..', '..');
const INDEX_PATHS = [
  path.join(process.env.DOCS_DIR || path.join(ROOT, 'docs'), 'v1', 'au-suburbs.json'),
  path.join(ROOT, 'viewer', 'au-suburbs.json'),
];

// A locality named in the station name is trusted only this close to the station.
const MAX_NAMED_KM = 25;
const MAX_NEAREST_KM = 50;

const STREET_SUFFIX =
  /^(ROAD|RD|STREET|ST|HIGHWAY|HWY|TERRACE|TCE|AVENUE|AVE|DRIVE|DR|PARADE|PDE|WAY|CRESCENT|LANE|BOULEVARD|BLVD|COURT|CT|PLACE|PL)\b/;

let index = null;

function normalise(text) {
  return String(text || '')
    .toUpperCase()
    .replace(/['’]/g, '')
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\bMT\b/g, 'MOUNT')
    .replace(/\bPT\b/g, 'PORT')
    .trim();
}

/** Title-case names that arrive in a single case; keep mixed case as given. */
function formatSuburb(name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  if (clean !== clean.toUpperCase() && clean !== clean.toLowerCase()) return clean;
  return clean
    .toLowerCase()
    .replace(/(^|[\s\-/(])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
    .replace(/\bMc([a-z])/g, (_, ch) => `Mc${ch.toUpperCase()}`)
    .replace(/\b([OD])['’]([a-z])/g, (m, a, ch) => `${a}${m[1]}${ch.toUpperCase()}`);
}

function loadIndex() {
  if (index) return index;
  index = new Map();
  for (const p of INDEX_PATHS) {
    let rows;
    try {
      rows = JSON.parse(fs.readFileSync(p, 'utf8')).suburbs;
    } catch (_) {
      continue;
    }
    if (!Array.isArray(rows) || !rows.length) continue;
    for (const r of rows) {
      if (!r || !r.s || !r.st || typeof r.lat !== 'number' || typeof r.lng !== 'number') continue;
      if (!index.has(r.st)) index.set(r.st, []);
      index.get(r.st).push({
        name: formatSuburb(r.s),
        key: normalise(r.s),
        postcode: Number(r.p),
        lat: r.lat,
        lng: r.lng,
      });
    }
    break;
  }
  return index;
}

function namedIn(text, key) {
  const hay = ` ${text} `;
  const at = hay.indexOf(` ${key} `);
  if (at < 0) return false;
  return !STREET_SUFFIX.test(hay.slice(at + key.length + 2));
}

function longestNamed(text, candidates) {
  let best = null;
  for (const c of candidates) {
    if (!namedIn(text, c.key)) continue;
    if (!best || c.key.length > best.key.length) best = c;
  }
  return best;
}

/** @returns {string} suburb name, or '' when nothing plausible is found. */
function inferSuburb({ state, name, address, postcode, lat, lng }) {
  const all = loadIndex().get(state) || [];
  if (!all.length) return '';
  const hasCoords = typeof lat === 'number' && typeof lng === 'number';
  const km = (c) => (hasCoords ? distanceKm(lat, lng, c.lat, c.lng) : 0);

  const samePc = all.filter((c) => c.postcode === postcode);
  const near = hasCoords
    ? all
        .map((c) => ({ ...c, km: km(c) }))
        .filter((c) => c.km <= MAX_NEAREST_KM)
        .sort((a, b) => a.km - b.km)
    : [];

  // A few addresses end in ", Suburb SA 5000".
  const m = /,\s*([^,]+?)\s+(?:SA|South Australia)\s+\d{4}/i.exec(String(address || ''));
  if (m) {
    const key = normalise(m[1]);
    const hit = samePc.find((c) => c.key === key) || near.find((c) => c.key === key);
    if (hit) return hit.name;
  }

  const text = normalise(name);
  const named =
    longestNamed(text, samePc) || longestNamed(text, near.filter((c) => c.km <= MAX_NAMED_KM));
  if (named) return named.name;

  if (!hasCoords) return samePc.length === 1 ? samePc[0].name : '';
  // Remote outback localities can have centroids far beyond MAX_NEAREST_KM.
  const nearest =
    near.find((c) => c.postcode === postcode) ||
    near[0] ||
    [...samePc].sort((a, b) => km(a) - km(b))[0];
  return nearest ? nearest.name : '';
}

module.exports = { inferSuburb, formatSuburb };
