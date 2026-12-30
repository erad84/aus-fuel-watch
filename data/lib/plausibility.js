'use strict';

// Plausibility limits for fuel prices, in tenths of a cent per litre.
//
// The collector's sanity gates judge a whole average. One mistyped station
// price (22.5 c/L for 225 c/L) barely moves that average but becomes the
// published minimum and the "cheapest" station, so individual prices are
// screened before aggregation.
//
// src/pkjs/plausibility.js and viewer/plausibility.js mirror these limits for
// days recorded earlier. Change them together.

const { FUELS } = require('./fuels');

const MIN_PLAUSIBLE = 500;
const MAX_PLAUSIBLE = 5000;
// Autogas sits well below ULP; allow down to 20c/L.
const MIN_PLAUSIBLE_LPG = 200;
const MAX_PLAUSIBLE_LPG = 3000;

// States whose station prices are screened one by one. Other states have
// long-lived low prices near the relative floor, so extend this deliberately.
const SCREENED_STATES = ['SA'];

// In 90 days of SA data, mistyped prices sat at 11-60% of the statewide median
// and the deepest genuine discount at 77%. There is no relative ceiling because
// remote roadhouses legitimately charge around twice the median.
const MIN_MEDIAN_RATIO = 0.65;
const MIN_SAMPLE_FOR_MEDIAN = 10;
// More failures than this points at a broken feed. Leave those prices in place
// so the average, coverage and jump gates reject the reading.
const MAX_DROP_SHARE = 0.1;
const MAX_ALWAYS_DROPPED = 2;

function bounds(fuel) {
  return fuel === 'LPG'
    ? { min: MIN_PLAUSIBLE_LPG, max: MAX_PLAUSIBLE_LPG }
    : { min: MIN_PLAUSIBLE, max: MAX_PLAUSIBLE };
}

function inBounds(fuel, price) {
  const { min, max } = bounds(fuel);
  return price >= min && price <= max;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Lowest acceptable price for one fuel, or null when screening is skipped. */
function floorFor(fuel, prices) {
  const valid = prices.filter((p) => inBounds(fuel, p));
  let floor = bounds(fuel).min;
  if (valid.length >= MIN_SAMPLE_FOR_MEDIAN) {
    floor = Math.max(floor, median(valid) * MIN_MEDIAN_RATIO);
  }
  const dropped = prices.filter((p) => p < floor || !inBounds(fuel, p)).length;
  if (dropped > Math.max(MAX_ALWAYS_DROPPED, prices.length * MAX_DROP_SHARE)) return null;
  return floor;
}

/**
 * Remove implausible prices from one state's stations.
 * @returns {{stations: Array, dropped: Array<{id, name, fuel, price}>, accepts: (fuel, price) => boolean}}
 */
function screenStations(stations) {
  const floors = {};
  for (const fuel of FUELS) {
    const prices = stations
      .map((s) => s.prices && s.prices[fuel])
      .filter((p) => typeof p === 'number' && Number.isFinite(p));
    floors[fuel] = floorFor(fuel, prices);
  }

  const accepts = (fuel, price) => {
    const floor = floors[fuel];
    if (floor === null || floor === undefined) return true;
    return price >= floor && inBounds(fuel, price);
  };

  const dropped = [];
  const kept = [];
  for (const s of stations) {
    const prices = {};
    for (const [fuel, price] of Object.entries(s.prices || {})) {
      if (typeof price === 'number' && !accepts(fuel, price)) {
        dropped.push({ id: s.id, name: s.name, fuel, price });
      } else {
        prices[fuel] = price;
      }
    }
    if (Object.keys(prices).length) kept.push({ ...s, prices });
  }
  return { stations: kept, dropped, accepts };
}

module.exports = { SCREENED_STATES, MIN_MEDIAN_RATIO, bounds, screenStations };
