/**
 * Node tests for pkjs helpers (no Pebble runtime).
 * Run: node src/pkjs/test_pack.js
 */
var assert = require('assert');

// Minimal stubs
global.Pebble = {
  addEventListener: function () {},
  sendAppMessage: function (d, ok) {
    ok && ok();
  },
  openURL: function () {},
};
global.localStorage = {
  _d: {},
  getItem: function (k) {
    return this._d[k] || null;
  },
  setItem: function (k, v) {
    this._d[k] = String(v);
  },
  removeItem: function (k) {
    delete this._d[k];
  },
};
global.fetch = function () {
  return Promise.reject(new Error('no network in tests'));
};
global.navigator = {};

var mod = require('./index.js');

assert.strictEqual(mod.primaryFuel({ preferredFuel: 'U91+E10' }), 'U91');
assert.strictEqual(mod.primaryFuel({ preferredFuel: 'DSL' }), 'DSL');

assert.strictEqual(
  mod.homeContext({ favourites: [{ id: '1' }], areaLat: -33, areaLng: 151 }),
  'favourites'
);
assert.strictEqual(mod.homeContext({ favourites: [], areaLat: -33, areaLng: 151 }), 'suburb');
assert.strictEqual(mod.homeContext({ favourites: [] }), 'scope');

var dial = mod.inferDial([150, 148, 146, 144, 142]);
assert.ok(dial.label);
assert.ok(dial.label.indexOf('Fav') === -1);
assert.ok(dial.angle >= 0 && dial.angle < 360);

var ds = mod.downsample([100, 110, 120, 130], 4);
assert.strictEqual(ds.pts.length, 4);
assert.strictEqual(ds.pts[0], 0);
assert.strictEqual(ds.pts[3], 255);

assert.strictEqual(
  mod.titleFor({
    preferredFuel: 'U91+E10',
    favourites: [{ id: '1' }],
    homeState: 'NSW',
    defaultScope: 'metro',
  }),
  'U91 Cycle Stage'
);
assert.strictEqual(
  mod.titleFor({
    preferredFuel: 'U91',
    favourites: [],
    areaLat: -33.8,
    areaLng: 151.2,
    areaSuburb: 'Mosman',
  }),
  'U91 Cycle Stage'
);
assert.strictEqual(
  mod.titleFor({
    preferredFuel: 'P95',
    favourites: [],
    homeState: 'NSW',
    defaultScope: 'metro',
  }),
  'P95 Cycle Stage'
);
assert.strictEqual(
  mod.scopeTitle({ homeState: 'NSW', defaultScope: 'state' }),
  'NSW'
);
assert.strictEqual(mod.dayPriceMap({ s: [['id1', { U91: 2075 }]] }).id1.U91, 2075);

/* Stale snapshot.asOf must not beat a newer series tip (live Pages shape). */
var staleSnapState = {
  generated: '2026-10-12T19:29:53.752Z',
  snapshot: { asOf: '2026-09-16' },
  start: '2026-07-16',
  scopes: {
    metro: {
      U91: {
        avg: (function () {
          var a = new Array(90).fill(null);
          a[89] = 2420;
          return a;
        })(),
      },
    },
  },
};
assert.strictEqual(mod.latestSeriesDayIso(staleSnapState), '2026-10-13');
assert.strictEqual(mod.latestDayIso(staleSnapState), '2026-10-13');
assert.strictEqual(mod.snapshotBoardFresh(staleSnapState), false);
/* generated is OK when it is not ahead of the price board day */
assert.strictEqual(mod.resolveDataAsOf(staleSnapState), '2026-10-12T19:29:53.752Z');
/* generated ahead of board day → show the board day (honesty) */
assert.strictEqual(
  mod.resolveDataAsOf(
    { generated: '2026-10-12T19:29:53.752Z', snapshot: { asOf: '2026-09-16' } },
    '2026-09-16'
  ),
  '2026-09-16'
);

/* Fresh snapshot still wins when it matches the tip. */
assert.strictEqual(
  mod.latestDayIso({
    snapshot: { asOf: '2026-10-13' },
    start: '2026-07-16',
    scopes: { metro: { U91: { avg: new Array(90).fill(2000) } } },
  }),
  '2026-10-13'
);

/* No series: fall back to snapshot.asOf */
assert.strictEqual(
  mod.latestDayIso({ snapshot: { asOf: '2026-09-16T10:00:00Z' }, start: '2026-06-19' }),
  '2026-09-16'
);

/* Implausible recorded SA minimums must not set the rank bar. */
function lowState(code, mins, start) {
  var s = { avg: [2000, 2000, 2000], med: [2000, 2000, 2000], min: mins, max: [2300, 2300, 2300], n: [300, 300, 300] };
  return { state: code, start: start || '2030-01-01', scopes: { metro: { U91: s }, state: { U91: s } } };
}
var saPrefs = Object.assign(mod.emptyPrefs(), { homeState: 'SA' });
assert.strictEqual(mod.buildMainPayload(saPrefs, lowState('SA', [1800, 225, 999]), null, null).BAR_LOW, 1800);
assert.strictEqual(mod.buildMainPayload(saPrefs, lowState('SA', [225, 225, 225]), null, null).BAR_LOW, 2000);
assert.strictEqual(mod.buildMainPayload(saPrefs, lowState('VIC', [1800, 225, 999]), null, null).BAR_LOW, 225);
assert.strictEqual(mod.buildMainPayload(saPrefs, lowState('SA', [1800, 225, 999]), null, null).BAR_HIGH, 2300);
var saDay = mod.dayPriceMap({ state: 'SA', s: [['a', { U91: 225 }], ['b', { U91: 1900 }]] });
assert.deepStrictEqual(saDay, { b: { U91: 1900 } });

/* Bundled table replaces a bad low with that day's genuine board low. */
assert.strictEqual(
  mod.buildMainPayload(saPrefs, lowState('SA', [1800, 225, 1800], '2026-12-23'), null, null).BAR_LOW,
  1499
);

/* Days outside the table: today's board is reused, older ones fetched once. */
var gapState = lowState('SA', [225, 225, 225]);
var gapCatalog = { stations: { a: { lat: -34.9, lng: 138.6 }, b: { lat: -34.9, lng: 138.6 } } };
var fetched = [];
global.fetch = function (url) {
  fetched.push(url);
  if (url.indexOf('2030-01-01') > 0) return Promise.resolve({ ok: false, status: 404 });
  return Promise.resolve({
    ok: true,
    json: function () {
      return { s: [['a', { U91: 225 }], ['b', { U91: 1700 }]] };
    },
  });
};
var gapPack = { catalog: gapCatalog, day: {}, priceMap: { b: { U91: 1750 } } };
mod
  .fillMissingLows(saPrefs, 'SA', gapState, gapPack)
  .then(function () {
    assert.strictEqual(fetched.length, 2);
    assert.strictEqual(mod.buildMainPayload(saPrefs, gapState, null, null).BAR_LOW, 1700);
    fetched = [];
    return mod.fillMissingLows(saPrefs, 'SA', gapState, gapPack);
  })
  .then(function () {
    assert.strictEqual(fetched.length, 1);
    console.log('pkjs tests ok');
  })
  .catch(function (err) {
    console.error(err);
    process.exit(1);
  });
