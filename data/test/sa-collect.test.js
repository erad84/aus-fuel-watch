'use strict';

// Run with: node --test data/test/sa-collect.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const safpis = require('../lib/sources/safpis');
const history = require('../lib/history');
const stationHistory = require('../lib/stationHistory');
const { screenStations } = require('../lib/plausibility');
const { inferSuburb, formatSuburb } = require('../lib/suburbs');
const { localParts } = require('../lib/states');
const { isoToDayNum, dayNumToISO } = require('../lib/cyclefit');

const PETROLMATE = 'Petrolmate (petrolmate.com.au)';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afw-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 40 Adelaide stations; station 0 has a misplaced decimal, station 1 a 99.9 placeholder. */
function fixture() {
  const S = [];
  const SitePrices = [];
  for (let i = 0; i < 40; i++) {
    S.push({ S: i, N: `Test Station ${i}`, A: `${i} Main Rd`, B: 1, P: '5084', G1: 611, Lat: -34.86, Lng: 138.59 });
    SitePrices.push({ SiteId: i, FuelId: 2, Price: i === 0 ? 225 : i === 1 ? 999 : 1900 + i });
    SitePrices.push({ SiteId: i, FuelId: 3, Price: 2400 + i });
  }
  return {
    GetCountryBrands: { Brands: [{ BrandId: 1, Name: 'Test' }] },
    GetCountryGeographicRegions: {
      GeographicRegions: [
        { GeoRegionLevel: 2, GeoRegionId: 611, Name: 'Wrong Level' },
        { GeoRegionLevel: 1, GeoRegionId: 611, Name: 'Kilburn' },
      ],
    },
    GetFullSiteDetails: { S },
    GetSitesPrices: { SitePrices },
  };
}

function mockFetch(routes) {
  return async (url) => {
    const key = Object.keys(routes).find((k) => String(url).includes(k));
    return key
      ? new Response(JSON.stringify(routes[key]), { status: 200 })
      : new Response('{}', { status: 404 });
  };
}

async function withFetch(routes, fn) {
  const prevFetch = globalThis.fetch;
  const prevToken = process.env.SA_FUEL_TOKEN;
  globalThis.fetch = mockFetch(routes);
  process.env.SA_FUEL_TOKEN = 'test-token';
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.SA_FUEL_TOKEN;
    else process.env.SA_FUEL_TOKEN = prevToken;
  }
}

function runCollect(dir, routes) {
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(preload, `globalThis.fetch = (${mockFetch})(${JSON.stringify(routes)});`);
  const env = { ...process.env, DOCS_DIR: dir, SA_FUEL_TOKEN: 'test-token' };
  for (const k of ['FUELCHECK_API_KEY', 'FUELCHECK_API_SECRET', 'QLD_FUEL_TOKEN', 'VIC_FUEL_API_KEY']) delete env[k];
  const res = spawnSync(process.execPath, ['-r', preload, path.join(__dirname, '..', 'collect.js')], {
    env,
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout;
}

const board = (prices, fuel = 'U91') => prices.map((p, i) => ({ id: String(i), prices: { [fuel]: p } }));
const normal = Array.from({ length: 30 }, (_, i) => 2000 + i);

test('screening drops implausible prices and keeps genuine extremes', () => {
  const r = screenStations(board([...normal, 225, 999, 1550, 3900, 6000]));
  assert.deepStrictEqual(r.dropped.map((d) => d.price), [225, 999, 6000]);
  assert.strictEqual(r.stations.length, 32);
  assert.strictEqual(r.accepts('U91', 225), false);
  assert.strictEqual(r.accepts('U91', 2000), true);
});

test('screening uses LPG bounds and skips the median check on thin samples', () => {
  const lpg = screenStations(board([...normal.map((p) => p / 2), 129, 2449], 'LPG'));
  assert.deepStrictEqual(lpg.dropped.map((d) => d.price), [129]);
  const thin = screenStations(board([2000, 2000, 1000, 300]));
  assert.deepStrictEqual(thin.dropped.map((d) => d.price), [300]);
});

test('a broadly broken feed is left for the aggregate gates', () => {
  const r = screenStations(board(normal.map((p) => p / 10)));
  assert.strictEqual(r.dropped.length, 0);
  assert.strictEqual(r.accepts('U91', 200), true);
});

test('suburb inference', () => {
  assert.strictEqual(formatSuburb('MCLAREN VALE'), 'McLaren Vale');
  assert.strictEqual(formatSuburb("O'HALLORAN HILL"), "O'Halloran Hill");
  assert.strictEqual(formatSuburb('McLaren Vale'), 'McLaren Vale');
  const at = (o) => inferSuburb({ state: 'SA', ...o });
  assert.strictEqual(at({ name: 'OTR Dry Creek', postcode: 5094, lat: -34.819, lng: 138.592 }), 'Dry Creek');
  assert.strictEqual(at({ name: 'EG Ampol Mt. Gambier', postcode: 5290, lat: -37.82, lng: 140.78 }), 'Mount Gambier');
  assert.strictEqual(at({ name: 'Fuel', address: '9 Railway Tce, Karoonda SA 5307', postcode: 5307, lat: -35.09, lng: 139.89 }), 'Karoonda');
  assert.strictEqual(at({ name: 'Fuel', postcode: null, lat: null, lng: null }), '');
});

test('adapter reads suburbs from G1 and falls back when regions fail', async () => {
  const ok = await withFetch(fixture(), () => safpis.fetchStations());
  assert.strictEqual(ok.stations[0].suburb, 'Kilburn');
  assert.ok(!ok.stations[0].suburbInferred);

  const routes = fixture();
  delete routes.GetCountryGeographicRegions;
  const fallback = await withFetch(routes, () => safpis.fetchStations());
  assert.strictEqual(fallback.stations.length, 40);
  assert.ok(fallback.stations.every((s) => s.suburb && s.suburbInferred));
});

test('catalog gains suburbs on an unchanged day and keeps recorded ones', (t) => {
  const dir = tmpDir(t);
  const st = { id: 'safpis:SA:1', state: 'SA', name: 'A', suburb: '', prices: { U91: 2000 } };
  const write = (extra) => stationHistory.writeDay(dir, 'SA', '2026-12-30', [{ ...st, ...extra }], { freshen: true });
  const suburb = () => stationHistory.loadCatalog(dir, 'SA').stations[st.id].suburb;
  write({});
  write({ suburb: 'Kilburn' });
  assert.strictEqual(suburb(), 'Kilburn');
  write({ suburb: 'Blair Athol', suburbInferred: true, prices: { U91: 2001 } });
  assert.strictEqual(suburb(), 'Kilburn');
});

test('collect cleans today only, fills suburbs and names SAFPIS', (t) => {
  const dir = tmpDir(t);
  const today = localParts(new Date(), 'SA').day;
  const yesterday = dayNumToISO(isoToDayNum(today) - 1);
  const old = { avg: 1900, min: 225, max: 1940, n: 40 };
  const file = history.emptyState('SA');
  history.setDay(file, 'U91', yesterday, old, 'metro');
  history.setDay(file, 'U91', today, old, 'metro');
  history.save(dir, file);
  stationHistory.writeDay(dir, 'SA', today, [{ id: 'safpis:SA:0', state: 'SA', prices: { U91: 225 } }]);

  runCollect(dir, fixture());

  const out = history.load(dir, 'SA');
  assert.strictEqual(out.source, safpis.ATTRIBUTION);
  assert.strictEqual(history.getDay(out, 'U91', today, 'metro').min, 1902);
  assert.strictEqual(history.getDay(out, 'U91', today, 'state').min, 1902);
  assert.strictEqual(history.getDay(out, 'U91', yesterday, 'metro').min, 225);
  const day = stationHistory.dayToMap(stationHistory.loadDay(dir, 'SA', today));
  assert.deepStrictEqual(day.get('safpis:SA:0'), { DSL: 2400 });
  assert.strictEqual(stationHistory.loadCatalog(dir, 'SA').stations['safpis:SA:5'].suburb, 'Kilburn');

  // A later fallback run that writes nothing must not relabel the file.
  const fallback = { petrolmate: { states: { SA: { ULP: { avg: 191, min: 180, max: 200, stations: 500 } } } } };
  runCollect(dir, fallback);
  assert.strictEqual(history.load(dir, 'SA').source, safpis.ATTRIBUTION);
});

test('collect names Petrolmate when the fallback supplied the day', (t) => {
  const dir = tmpDir(t);
  const file = history.emptyState('SA');
  file.source = safpis.ATTRIBUTION;
  history.save(dir, file);
  runCollect(dir, { petrolmate: { states: { SA: { ULP: { avg: 191, min: 180, max: 200, stations: 500 } } } } });
  assert.strictEqual(history.load(dir, 'SA').source, PETROLMATE);
});
