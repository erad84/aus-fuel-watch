'use strict';

// Rebuild the table of replacement lows bundled with the watch companion and
// the viewer. Reads published data only; never writes to it.
//
//   DOCS_DIR=./docs node data/seed/derive-lows.js [--dry-run]

const fs = require('fs');
const path = require('path');
const { FUELS } = require('../lib/fuels');
const { SCREENED_STATES } = require('../lib/plausibility');
const { isoToDayNum, dayNumToISO } = require('../lib/cyclefit');
const { metroOf } = require('../lib/regions');
const { localParts } = require('../lib/states');
const reader = require('../../src/pkjs/plausibility');

const ROOT = path.join(__dirname, '..', '..');
const DOCS_DIR = process.env.DOCS_DIR || path.join(ROOT, 'docs');
const V1 = path.join(DOCS_DIR, 'v1');
const TARGETS = ['src/pkjs/plausibility.js', 'viewer/plausibility.js'].map((p) => path.join(ROOT, p));
const MARKER = /\/\* derived-lows:start \*\/([\s\S]*?)\/\* derived-lows:end \*\//;
const SCOPES = ['metro', 'regional', 'state'];

const readJson = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const listJson = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []);

function expand(runs) {
  const out = {};
  for (const [first, lows] of runs || []) {
    lows.forEach((v, i) => {
      if (v) out[dayNumToISO(isoToDayNum(first) + i)] = v;
    });
  }
  return out;
}

function compress(byDay) {
  const runs = [];
  let prev = null;
  for (const iso of Object.keys(byDay).sort()) {
    const n = isoToDayNum(iso);
    if (prev === null || n - prev > 3) {
      runs.push([iso, []]);
    } else {
      for (let g = prev + 1; g < n; g++) runs[runs.length - 1][1].push(0);
    }
    runs[runs.length - 1][1].push(byDay[iso]);
    prev = n;
  }
  return runs;
}

function boardsFor(state) {
  const boards = {};
  const archDir = path.join(V1, 'stations', 'archive');
  for (const f of listJson(archDir)) Object.assign(boards, readJson(path.join(archDir, f)).states?.[state] || {});
  const dayDir = path.join(V1, 'stations', state, 'days');
  for (const f of listJson(dayDir)) boards[f.slice(0, 10)] = reader.dayMap(readJson(path.join(dayDir, f)));
  return boards;
}

/** The archive keeps one scope per day; find the one this row came from. */
function archiveScope(board, catalog, state, fuel, row) {
  const raw = { metro: [], state: [] };
  for (const [id, prices] of Object.entries(board)) {
    const p = prices[fuel];
    if (typeof p !== 'number') continue;
    raw.state.push(p);
    const m = catalog.stations[id];
    if (m && metroOf(m.lat, m.lng, state) === state) raw.metro.push(p);
  }
  const dist = (sc) => Math.abs(raw[sc].length - (row.n || 0));
  return dist('metro') <= dist('state') ? 'metro' : 'state';
}

function deriveState(state, existing) {
  const out = {};
  for (const [sc, fuels] of Object.entries(existing || {})) {
    out[sc] = {};
    for (const [f, runs] of Object.entries(fuels)) out[sc][f] = expand(runs);
  }
  const put = (sc, f, iso, v) => {
    if (!v) return;
    out[sc] = out[sc] || {};
    out[sc][f] = out[sc][f] || {};
    out[sc][f][iso] = v;
  };

  const catalog = readJson(path.join(V1, 'stations', state, 'catalog.json'));
  const file = readJson(path.join(V1, `${state}.json`));
  if (!catalog || !file) throw new Error(`no published ${state} data under ${V1}`);
  const boards = boardsFor(state);
  const today = localParts(new Date(), state).day;
  const cache = {};
  const lowsOn = (iso) => {
    if (iso >= today || !boards[iso]) return null;
    return (cache[iso] = cache[iso] || reader.boardLows(state, boards[iso], catalog));
  };

  const first = isoToDayNum(file.start);
  for (const sc of SCOPES) {
    for (const f of FUELS) {
      const s = file.scopes?.[sc]?.[f];
      if (!s) continue;
      for (let i = 0; i < file.days; i++) {
        if (!reader.badLow(file, s, f, i)) continue;
        const iso = dayNumToISO(first + i);
        const low = lowsOn(iso)?.[sc][f];
        if (low && reader.plausible(f, low, reader.referenceAt(file, s, f, i))) put(sc, f, iso, low);
        else if (iso < today) console.log(`  ${state} ${iso} ${sc}/${f}: no usable board`);
      }
    }
  }

  const archDir = path.join(V1, 'archive');
  for (const name of listJson(archDir)) {
    const byFuel = readJson(path.join(archDir, name)).states?.[state] || {};
    for (const [f, days] of Object.entries(byFuel)) {
      for (const [iso, row] of Object.entries(days)) {
        if (typeof row.min !== 'number' || reader.rowValue(state, f, row, 'min') !== null) continue;
        const lows = lowsOn(iso);
        if (!lows) {
          console.log(`  ${state} ${iso} archive/${f}: no usable board`);
          continue;
        }
        put('archive', f, iso, lows[archiveScope(boards[iso], catalog, state, f, row)][f]);
      }
    }
  }
  return out;
}

function format(table) {
  const lines = ['{'];
  const states = Object.keys(table);
  states.forEach((st, si) => {
    lines.push(`    "${st}": {`);
    const scopes = Object.keys(table[st]).sort();
    scopes.forEach((sc, ci) => {
      lines.push(`      "${sc}": {`);
      const fuels = Object.keys(table[st][sc]).sort();
      fuels.forEach((f, fi) => {
        const runs = JSON.stringify(compress(table[st][sc][f]));
        lines.push(`        "${f}": ${runs}${fi < fuels.length - 1 ? ',' : ''}`);
      });
      lines.push(`      }${ci < scopes.length - 1 ? ',' : ''}`);
    });
    lines.push(`    }${si < states.length - 1 ? ',' : ''}`);
  });
  lines.push('  }');
  return lines.join('\n');
}

const src = fs.readFileSync(TARGETS[0], 'utf8');
const existing = JSON.parse(MARKER.exec(src)[1]);
const table = {};
for (const st of SCREENED_STATES) table[st] = deriveState(st, existing[st]);
const count = Object.values(table).flatMap((s) => Object.values(s)).flatMap((f) => Object.values(f))
  .reduce((n, d) => n + Object.keys(d).length, 0);
const body = format(table);
if (process.argv.includes('--dry-run')) console.log(body);
else {
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const next = src.replace(MARKER, () => `/* derived-lows:start */ ${body.replace(/\n/g, eol)} /* derived-lows:end */`);
  for (const t of TARGETS) fs.writeFileSync(t, next);
}
console.log(`${count} derived lows`);
