/* Aus Fuel Watch — read-time screening of recorded prices.
 * Mirrors data/lib/plausibility.js so days collected before that screening
 * existed do not set the lows. An implausible daily low is replaced by the
 * lowest plausible price on that day's station board. Published files are
 * never changed.
 * src/pkjs/plausibility.js and viewer/plausibility.js must stay identical. */
(function (root) {
  var SCREENED_STATES = ['SA'];
  var MIN_MEDIAN_RATIO = 0.65;
  var MIN_SAMPLE_FOR_MEDIAN = 10;
  var MAX_DROP_SHARE = 0.1;
  var MAX_ALWAYS_DROPPED = 2;
  var DAY_MS = 86400000;
  /* Mirrors data/lib/regions.js. */
  var CAPITALS = { SA: { lat: -34.9285, lng: 138.6007, radiusKm: 45 } };

  /* Lows derived from station boards for completed days:
   * state -> scope -> fuel -> [[first day, [low per day, 0 = none]], ...].
   * `archive` covers rows already in the monthly archive when generated.
   * Regenerate with data/seed/derive-lows.js. */
  var DERIVED_LOWS = /* derived-lows:start */ {
    "SA": {
      "archive": {
        "P95": [["2026-09-08",[2105]]]
      },
      "metro": {
        "DSL": [["2026-12-05",[2185,2185,2185,2099,2099,2185,2185,2185,2185,2199,2199,2199,2175,2175,2175,2175,2195,2199,2185,2185,2185,2185,2185,2185,2185]]],
        "PDSL": [["2026-11-23",[2327]],["2026-12-16",[2187]]],
        "U91": [["2026-12-05",[1695,1695,1695,1599,1599,1692,1692,1688,1699,1688,1705,1705,1679,1705,1705,1705,1705,1705,1705,1499,1699,1699,1699,1699,1769]]]
      },
      "regional": {
        "DSL": [["2026-11-24",[2399]],["2026-12-24",[2245,2245,2245,2245,2249,2249]]],
        "LPG": [["2026-10-02",[1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069,1069]]],
        "U91": [["2026-12-08",[1809,1835,1795]],["2026-12-24",[1789,1789,1789,1789,1789,1835]]]
      },
      "state": {
        "DSL": [["2026-11-24",[2295]],["2026-12-05",[2185,2185,2185,2099,2099,2185,2185,2185,2185,2199,2199,2199,2175,2175,2175,2175,2195,2199,2185,2185,2185,2185,2185,2185,2185]]],
        "LPG": [["2026-10-02",[995,995,995,995,995,995,995,995,995,995,995,985,985,985,995,995,995]]],
        "PDSL": [["2026-11-23",[2327]],["2026-12-16",[2187]]],
        "U91": [["2026-12-05",[1695,1695,1695,1599,1599,1692,1692,1688,1699,1688,1705,1705,1679,1705,1705,1705,1705,1705,1705,1499,1699,1699,1699,1699,1769]]]
      }
    }
  } /* derived-lows:end */;
  var table = null;
  /* Lows derived at runtime for days missing from the table. */
  var runtimeLows = {};

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function screens(state) {
    return SCREENED_STATES.indexOf(state) >= 0;
  }

  function bounds(fuel) {
    return fuel === 'LPG' ? { min: 200, max: 3000 } : { min: 500, max: 5000 };
  }

  function inBounds(fuel, price) {
    var b = bounds(fuel);
    return price >= b.min && price <= b.max;
  }

  /** Is a recorded aggregate min or max plausible beside that day's median? */
  function plausible(fuel, price, reference) {
    if (!isNum(price) || !inBounds(fuel, price)) return false;
    return !isNum(reference) || price >= reference * MIN_MEDIAN_RATIO;
  }

  function at(series, key, i) {
    if (!series) return null;
    var v = Array.isArray(series) ? series[i] && series[i][key] : series[key] && series[key][i];
    return isNum(v) ? v : null;
  }

  /** Statewide median for one day, falling back to the scope's own figures. */
  function referenceAt(stateFile, series, fuel, i) {
    var wide = stateFile && stateFile.scopes && stateFile.scopes.state && stateFile.scopes.state[fuel];
    var n = at(wide, 'n', i);
    if (n != null && n < MIN_SAMPLE_FOR_MEDIAN) return null;
    var ref = at(wide, 'med', i);
    if (ref == null) ref = at(wide, 'avg', i);
    if (ref == null) ref = at(series, 'med', i);
    if (ref == null) ref = at(series, 'avg', i);
    return ref;
  }

  function dayNum(iso) {
    return Math.round(Date.parse(String(iso).slice(0, 10) + 'T00:00:00Z') / DAY_MS);
  }

  function isoOf(n) {
    return new Date(n * DAY_MS).toISOString().slice(0, 10);
  }

  function lowKey(state, iso, scope, fuel) {
    return state + '|' + iso + '|' + scope + '|' + fuel;
  }

  function tableLow(state, iso, scope, fuel) {
    if (!table) {
      table = {};
      Object.keys(DERIVED_LOWS).forEach(function (st) {
        Object.keys(DERIVED_LOWS[st]).forEach(function (sc) {
          Object.keys(DERIVED_LOWS[st][sc]).forEach(function (f) {
            DERIVED_LOWS[st][sc][f].forEach(function (run) {
              var first = dayNum(run[0]);
              run[1].forEach(function (v, i) {
                if (v) table[lowKey(st, isoOf(first + i), sc, f)] = v;
              });
            });
          });
        });
      });
    }
    return table[lowKey(state, iso, scope, fuel)] || null;
  }

  function replacementLow(state, iso, scope, fuel, ref) {
    var v = tableLow(state, iso, scope, fuel) || runtimeLows[lowKey(state, iso, scope, fuel)];
    return v && plausible(fuel, v, ref) ? v : null;
  }

  function scopeOf(stateFile, series, fuel) {
    var scopes = stateFile.scopes || {};
    var names = Object.keys(scopes);
    for (var i = 0; i < names.length; i++) {
      if (scopes[names[i]] && scopes[names[i]][fuel] === series) return names[i];
    }
    return stateFile.defaultScope || stateFile.granularity || 'metro';
  }

  function badLow(stateFile, series, fuel, i) {
    var v = at(series, 'min', i);
    return (
      v != null &&
      screens(stateFile && stateFile.state) &&
      !plausible(fuel, v, referenceAt(stateFile, series, fuel, i))
    );
  }

  /** Recorded min or max for day i. An implausible min becomes the derived
   * low; null when there is no usable value. */
  function seriesValue(stateFile, series, fuel, key, i) {
    var v = at(series, key, i);
    if (v == null || !screens(stateFile && stateFile.state)) return v;
    var ref = referenceAt(stateFile, series, fuel, i);
    if (plausible(fuel, v, ref)) return v;
    if (key !== 'min' || !stateFile.start) return null;
    var iso = isoOf(dayNum(stateFile.start) + i);
    return replacementLow(stateFile.state, iso, scopeOf(stateFile, series, fuel), fuel, ref);
  }

  function rowRef(row) {
    return isNum(row.n) && row.n < MIN_SAMPLE_FOR_MEDIAN ? null : isNum(row.med) ? row.med : row.avg;
  }

  /** Same for one archived { avg, med, min, max, n } row. */
  function rowValue(state, fuel, row, key, iso, scope) {
    var v = row && isNum(row[key]) ? row[key] : null;
    if (v == null || !screens(state)) return v;
    var ref = rowRef(row);
    if (plausible(fuel, v, ref)) return v;
    if (key !== 'min' || !iso) return null;
    var archived = tableLow(state, iso, 'archive', fuel);
    if (archived && plausible(fuel, archived, ref)) return archived;
    return replacementLow(state, iso, scope || 'metro', fuel, ref);
  }

  /** Days, newest first, whose implausible low has no replacement yet. */
  function missingLowDays(stateFile, scope, fuel) {
    var out = [];
    if (!stateFile || !stateFile.start || !screens(stateFile.state)) return out;
    var block = (stateFile.scopes && stateFile.scopes[scope]) || stateFile.fuels;
    var series = block && block[fuel];
    if (!series) return out;
    var len = Array.isArray(series) ? series.length : (series.min || []).length;
    for (var i = len - 1; i >= 0; i--) {
      if (badLow(stateFile, series, fuel, i) && seriesValue(stateFile, series, fuel, 'min', i) == null) {
        out.push(isoOf(dayNum(stateFile.start) + i));
      }
    }
    return out;
  }

  function inMetro(meta, state) {
    var cap = CAPITALS[state];
    if (!cap || !meta || meta.lat == null || meta.lng == null) return false;
    var rad = Math.PI / 180;
    var dLat = (meta.lat - cap.lat) * rad;
    var dLng = (meta.lng - cap.lng) * rad;
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(cap.lat * rad) * Math.cos(meta.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) <= cap.radiusKm;
  }

  /** Lowest plausible price per scope and fuel on one station board. */
  function boardLows(state, map, catalog) {
    var stations = (catalog && catalog.stations) || {};
    var clean = screenPriceMap(state, map || {});
    var out = { metro: {}, regional: {}, state: {} };
    function take(scope, fuel, p) {
      if (out[scope][fuel] == null || p < out[scope][fuel]) out[scope][fuel] = p;
    }
    Object.keys(clean).forEach(function (id) {
      var scope = inMetro(stations[id], state) ? 'metro' : 'regional';
      Object.keys(clean[id]).forEach(function (fuel) {
        var p = clean[id][fuel];
        if (!isNum(p)) return;
        take(scope, fuel, p);
        take('state', fuel, p);
      });
    });
    return out;
  }

  /** Remember one day's derived lows for later reads. */
  function rememberLows(state, iso, lows) {
    if (!lows) return;
    Object.keys(lows).forEach(function (scope) {
      Object.keys(lows[scope] || {}).forEach(function (fuel) {
        if (isNum(lows[scope][fuel])) runtimeLows[lowKey(state, iso, scope, fuel)] = lows[scope][fuel];
      });
    });
  }

  function median(values) {
    var sorted = values.slice().sort(function (a, b) {
      return a - b;
    });
    var mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function floorFor(fuel, prices) {
    var valid = prices.filter(function (p) {
      return inBounds(fuel, p);
    });
    var floor = bounds(fuel).min;
    if (valid.length >= MIN_SAMPLE_FOR_MEDIAN) {
      floor = Math.max(floor, median(valid) * MIN_MEDIAN_RATIO);
    }
    var dropped = prices.filter(function (p) {
      return p < floor || !inBounds(fuel, p);
    }).length;
    return dropped > Math.max(MAX_ALWAYS_DROPPED, prices.length * MAX_DROP_SHARE) ? null : floor;
  }

  /** Copy of { id: { fuel: tenths } } without implausible prices. */
  function screenPriceMap(state, map) {
    if (!map || !screens(state)) return map;
    var ids = Object.keys(map);
    var byFuel = {};
    ids.forEach(function (id) {
      var prices = map[id] || {};
      Object.keys(prices).forEach(function (fuel) {
        if (!isNum(prices[fuel])) return;
        (byFuel[fuel] = byFuel[fuel] || []).push(prices[fuel]);
      });
    });
    var floors = {};
    Object.keys(byFuel).forEach(function (fuel) {
      floors[fuel] = floorFor(fuel, byFuel[fuel]);
    });
    var out = {};
    ids.forEach(function (id) {
      var prices = map[id] || {};
      var kept = {};
      Object.keys(prices).forEach(function (fuel) {
        var p = prices[fuel];
        var floor = floors[fuel];
        if (isNum(p) && floor != null && (p < floor || !inBounds(fuel, p))) return;
        kept[fuel] = p;
      });
      if (Object.keys(kept).length) out[id] = kept;
    });
    return out;
  }

  function dayMap(day) {
    if (!day) return {};
    if (day.stations && typeof day.stations === 'object' && !Array.isArray(day.stations)) return day.stations;
    var map = {};
    (day.s || []).forEach(function (row) {
      if (Array.isArray(row) && row.length >= 2) map[row[0]] = row[1];
    });
    return map;
  }

  /** Copy of a published station day file without implausible prices. */
  function screenDayFile(state, day) {
    if (!day || !screens(state)) return day;
    var out = {};
    Object.keys(day).forEach(function (k) {
      out[k] = day[k];
    });
    if (day.stations && typeof day.stations === 'object' && !Array.isArray(day.stations)) {
      out.stations = screenPriceMap(state, day.stations);
    } else if (Array.isArray(day.s)) {
      var kept = screenPriceMap(state, dayMap(day));
      out.s = Object.keys(kept).map(function (id) {
        return [id, kept[id]];
      });
    }
    return out;
  }

  var api = {
    screens: screens,
    plausible: plausible,
    referenceAt: referenceAt,
    seriesValue: seriesValue,
    rowValue: rowValue,
    badLow: badLow,
    missingLowDays: missingLowDays,
    boardLows: boardLows,
    rememberLows: rememberLows,
    dayMap: dayMap,
    screenPriceMap: screenPriceMap,
    screenDayFile: screenDayFile,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.Plausibility = api;
})(typeof window !== 'undefined' ? window : this);
