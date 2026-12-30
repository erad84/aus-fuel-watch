'use strict';

// Run with: node --test data/test/read-plausibility.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const collector = require('../lib/plausibility');
const reader = require('../../src/pkjs/plausibility');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');

test('watch and viewer share the same screening code', () => {
  assert.strictEqual(read('viewer/plausibility.js'), read('src/pkjs/plausibility.js'));
  const window = {};
  vm.runInNewContext(read('viewer/plausibility.js'), { window });
  assert.ok(window.Plausibility.screens('SA'));
  assert.deepStrictEqual(collector.SCREENED_STATES, ['SA']);
});

test('read-time screening matches the collector', () => {
  const normal = Array.from({ length: 30 }, (_, i) => 2000 + i * 7);
  const cases = [
    ['U91', [...normal, 225, 999, 1300, 1400, 3900, 6000]],
    ['U91', normal.map((p) => p / 10)],
    ['DSL', [2000, 2000, 1000, 300]],
    ['LPG', [...normal.map((p) => p / 2), 129, 2449, 3500]],
  ];
  for (const [fuel, prices] of cases) {
    const stations = prices.map((p, i) => ({ id: `s${i}`, prices: { [fuel]: p } }));
    const expected = Object.fromEntries(collector.screenStations(stations).stations.map((s) => [s.id, s.prices]));
    const map = Object.fromEntries(stations.map((s) => [s.id, s.prices]));
    assert.deepStrictEqual(reader.screenPriceMap('SA', map), expected);
    assert.strictEqual(reader.screenPriceMap('NSW', map), map);
  }
});

test('recorded minimums are judged against the statewide median', () => {
  const metro = { avg: [1900, 1900, 1900], med: [1900, 1900, 1900], min: [225, 1250, 1700], max: [2200, 9000, null] };
  const state = { avg: [2000, 2000, 2000], med: [2000, 2000, 2000], n: [600, 600, 600] };
  const file = { state: 'SA', scopes: { metro: { U91: metro }, state: { U91: state } } };
  const col = (f, key) => [0, 1, 2].map((i) => reader.seriesValue(f, metro, 'U91', key, i));
  assert.deepStrictEqual(col(file, 'min'), [null, null, 1700]);
  assert.deepStrictEqual(col(file, 'max'), [2200, null, null]);
  assert.deepStrictEqual(col({ ...file, state: 'VIC' }, 'min'), [225, 1250, 1700]);
  assert.strictEqual(metro.min[0], 225);
});

test('archived rows fall back to the average', () => {
  assert.strictEqual(reader.rowValue('SA', 'P95', { avg: 2221, med: null, min: 229, n: 300 }, 'min'), null);
  assert.strictEqual(reader.rowValue('SA', 'P95', { avg: 2221, med: null, min: 999, n: 300 }, 'min'), null);
  assert.strictEqual(reader.rowValue('SA', 'P95', { avg: 2221, med: null, min: 2000, n: 300 }, 'min'), 2000);
});

test('day files keep their shape', () => {
  const day = { v: 1, state: 'SA', date: '2026-12-05', s: [['a', { U91: 225 }], ['b', { U91: 2000, DSL: 285 }]] };
  assert.deepStrictEqual(reader.screenDayFile('SA', day), { ...day, s: [['b', { U91: 2000 }]] });
  assert.deepStrictEqual(reader.screenDayFile('SA', { stations: { a: { U91: 225, DSL: 2400 } } }).stations, { a: { DSL: 2400 } });
  assert.strictEqual(reader.screenDayFile('WA', day), day);
});
