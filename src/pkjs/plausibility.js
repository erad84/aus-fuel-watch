/* Aus Fuel Watch — read-time screening of recorded prices.
 * Mirrors data/lib/plausibility.js so days collected before that screening
 * existed do not set the lows. Published files are never changed.
 * src/pkjs/plausibility.js and viewer/plausibility.js must stay identical. */
(function (root) {
  var SCREENED_STATES = ['SA'];
  var MIN_MEDIAN_RATIO = 0.65;
  var MIN_SAMPLE_FOR_MEDIAN = 10;
  var MAX_DROP_SHARE = 0.1;
  var MAX_ALWAYS_DROPPED = 2;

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

  /** Recorded min or max for day i of a series, or null when implausible. */
  function seriesValue(stateFile, series, fuel, key, i) {
    var v = at(series, key, i);
    if (v == null || !screens(stateFile && stateFile.state)) return v;
    return plausible(fuel, v, referenceAt(stateFile, series, fuel, i)) ? v : null;
  }

  /** Same check for one archived { avg, med, min, max, n } row. */
  function rowValue(state, fuel, row, key) {
    var v = row && isNum(row[key]) ? row[key] : null;
    if (v == null || !screens(state)) return v;
    var ref = isNum(row.n) && row.n < MIN_SAMPLE_FOR_MEDIAN ? null : isNum(row.med) ? row.med : row.avg;
    return plausible(fuel, v, ref) ? v : null;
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
      var map = {};
      day.s.forEach(function (row) {
        if (Array.isArray(row) && row.length >= 2) map[row[0]] = row[1];
      });
      var kept = screenPriceMap(state, map);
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
    screenPriceMap: screenPriceMap,
    screenDayFile: screenDayFile,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.Plausibility = api;
})(typeof window !== 'undefined' ? window : this);
