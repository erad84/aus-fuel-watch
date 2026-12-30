'use strict';

// Entry point for the scheduled collect job (up to six times per AEST day).
//
// Fetches station-level prices from official adapters, aggregates to state and
// capital-metro averages, and falls back to Petrolmate /api/summary only for
// jurisdictions without a station source this run (and only into empty today
// slots, so Petrolmate never clobbers a good official census). Also records
// per-station daily prices under docs/v1/stations/.
//
// Today's aggregate slots are overwritten whenever a reading passes checks.
// Station day files are freshened: fuels present in the census overwrite;
// missing stations/fuels keep earlier same-day values. Past calendar days are
// not rewritten by this job.
//
// Usage:
//   node --env-file=.env data/collect.js
//   node --env-file=.env data/collect.js --catchup   (accepted; no-op alias)
//   node --env-file=.env data/collect.js --dry-run

const fs = require('fs');
const path = require('path');
const sources = require('./lib/sources');
const aggregate = require('./lib/aggregate');
const plausibility = require('./lib/plausibility');
const history = require('./lib/history');
const stationHistory = require('./lib/stationHistory');
const cyclefit = require('./lib/cyclefit');
const { FUELS } = require('./lib/fuels');
const { STATES, localParts } = require('./lib/states');
const DOCS_DIR = process.env.DOCS_DIR || path.join(__dirname, '..', 'docs');

const MIN_STATIONS = 25;
const MIN_STATIONS_SAMPLED = 10;
// FuelCheck under-reports these; verified against live API 2026-09-03.
const MIN_STATIONS_OVERRIDE = {
  TAS: { E10: 2 },
  ACT: { DSL: 10 },
};
// Autogas networks are thin vs ULP; WA statewide LPG is only ~36 sites.
const MIN_STATIONS_LPG = 8;
const MIN_STATIONS_LPG_SAMPLED = 3;
const MIN_COVERAGE_RATIO = 0.6;
const MAX_DAILY_MOVE = 500;
const REANCHOR_MIN_DAYS = 45;

function fmt(tenths) {
  return tenths === null || tenths === undefined ? '-' : (tenths / 10).toFixed(1);
}

function minStations(state, fuel, sampled) {
  if (fuel === 'LPG') return sampled ? MIN_STATIONS_LPG_SAMPLED : MIN_STATIONS_LPG;
  const byFuel = MIN_STATIONS_OVERRIDE[state];
  if (byFuel && byFuel[fuel] !== undefined) return byFuel[fuel];
  return sampled ? MIN_STATIONS_SAMPLED : MIN_STATIONS;
}

function checkReading(file, fuel, iso, reading, premiumInverted, opts) {
  const sampled = opts && opts.sampled;
  const state = opts && opts.state;
  const scope = opts && opts.scope;
  let minN = minStations(state, fuel, sampled);
  // Regional markets are thinner; still useful above a modest floor.
  if (scope === 'regional') minN = Math.min(minN, 10);

  if (reading.avg === null) return 'avg missing or non-numeric';
  const { min: minP, max: maxP } = plausibility.bounds(fuel);
  if (reading.avg < minP || reading.avg > maxP) {
    return `avg ${fmt(reading.avg)}c outside plausible range`;
  }
  if (premiumInverted && (fuel === 'P95' || fuel === 'P98')) {
    return 'premium grades inverted (P95 above P98)';
  }
  if (reading.n !== null && reading.n < minN) {
    return `only ${reading.n} stations`;
  }

  const medN = history.trailingMedian(file, fuel, iso, 14, 'n', scope);
  if (medN !== null && reading.n !== null && reading.n < MIN_COVERAGE_RATIO * medN) {
    return `station count ${reading.n} below ${Math.round(MIN_COVERAGE_RATIO * 100)}% of trailing median ${medN}`;
  }

  const medAvg = history.trailingMedian(file, fuel, iso, 14, 'avg', scope);
  if (medAvg !== null && Math.abs(reading.avg - medAvg) > MAX_DAILY_MOVE) {
    return `avg ${fmt(reading.avg)}c is ${fmt(Math.abs(reading.avg - medAvg))}c from trailing median ${fmt(medAvg)}c`;
  }
  return null;
}

function seriesFromFile(file, fuel) {
  const out = [];
  if (!file.start) return out;
  const s = file.fuels[fuel];
  const startNum = cyclefit.isoToDayNum(file.start);
  for (let i = 0; i < file.days; i++) {
    const v = s.avg[i];
    if (v === null || v === undefined) continue;
    out.push({ date: cyclefit.dayNumToISO(startNum + i), cents: v / 10 });
  }
  return out;
}

function resolveParams(file) {
  const out = {};
  for (const fuel of FUELS) {
    const own = seriesFromFile(file, fuel);
    if (own.length >= REANCHOR_MIN_DAYS) {
      const f = cyclefit.fit(own);
      out[fuel] = {
        confidence: f.confidence,
        hasCycle: f.hasCycle,
        cycleLenDays: f.cycleLenDays,
        cycleStrength: f.cycleStrength,
        amplitude: f.amplitude,
        lastTurn: f.lastTurn,
        declineRatePerDay: f.declineRatePerDay,
        riseRatePerDay: f.riseRatePerDay,
        dowBias: f.dowBias,
        p10Offset: f.p10Offset,
        p90Offset: f.p90Offset,
        rangeSpread: f.rangeSpread,
        observedDays: own.length,
        source: 'observed',
      };
    } else {
      out[fuel] = { confidence: 'none', hasCycle: false, observedDays: own.length, source: 'none' };
    }
  }
  return out;
}

function statsToReading(s) {
  if (!s) return null;
  return { avg: s.avg, gmean: s.gmean, mode: s.mode, med: s.med, min: s.min, max: s.max, n: s.n };
}

/** Metro / regional / statewide readings from one state's aggregate buckets. */
function readingsByScope(scopes) {
  const out = {};
  for (const scope of history.SCOPES) {
    out[scope] = {};
    for (const fuel of FUELS) {
      const r = statsToReading(scopes[scope]?.[fuel]);
      if (r) out[scope][fuel] = r;
    }
  }
  return out;
}

async function fetchAllStations() {
  const stations = [];
  const attributions = [];
  const notes = [];
  const sampledStates = new Set();
  const sourceByState = {};

  for (const adapter of sources.stationSources()) {
    try {
      const snap = await adapter.fetchStations();
      stations.push(...snap.stations);
      if (snap.attribution) {
        attributions.push(snap.attribution);
        for (const st of snap.states || []) sourceByState[st] = snap.attribution;
      }
      for (const st of snap.sampled || []) sampledStates.add(st);
      for (const n of snap.notes || []) notes.push(`${adapter.NAME}: ${n}`);
    } catch (err) {
      notes.push(`${adapter.NAME}: FAILED (${err.message})`);
    }
  }

  return { stations, attributions, notes, sampledStates, sourceByState };
}

function readingsFromPetrolmate(state, snap) {
  const byFuel = snap.states[state];
  if (!byFuel) return {};
  const readings = {};
  for (const fuel of FUELS) {
    const v = byFuel[fuel];
    if (!v) continue;
    readings[fuel] = {
      avg: v.avg,
      gmean: null,
      mode: null,
      med: null,
      min: v.min,
      max: v.max,
      n: v.n,
    };
  }
  return readings;
}

async function main() {
  const args = process.argv.slice(2);
  // --catchup kept as a no-op alias for older workflow_dispatch / docs.
  const catchup = args.includes('--catchup');
  void catchup;
  const dryRun = args.includes('--dry-run');

  const fetched = await fetchAllStations();
  const { attributions, notes: srcNotes, sampledStates, sourceByState } = fetched;
  let stations = fetched.stations;
  console.log(`station rows: ${stations.length}`);
  for (const n of srcNotes) console.log(`  ${n}`);

  // Screen before aggregating so both the series and the station board are clean.
  const acceptsByState = {};
  for (const state of plausibility.SCREENED_STATES) {
    const own = stations.filter((s) => s.state === state);
    if (!own.length) continue;
    const screened = plausibility.screenStations(own);
    acceptsByState[state] = screened.accepts;
    stations = stations.filter((s) => s.state !== state).concat(screened.stations);
    for (const d of screened.dropped) {
      console.log(`  ${state}: dropped implausible ${d.fuel} ${fmt(d.price)}c at ${d.name || d.id}`);
    }
  }

  const agg = aggregate.aggregate(stations);
  const stationStates = new Set(Object.keys(agg));

  let petrolmateSnap = null;
  const needsFallback = STATES.some((st) => !stationStates.has(st));
  if (needsFallback) {
    try {
      petrolmateSnap = await sources.get('petrolmate').fetchSnapshot();
      console.log(
        `petrolmate fallback: generated ${petrolmateSnap.generatedAt}, states ${Object.keys(
          petrolmateSnap.states
        ).join(' ')}`
      );
    } catch (err) {
      console.log(`petrolmate fallback failed: ${err.message}`);
    }
  }

  const attributionParts = [...attributions];
  if (petrolmateSnap && petrolmateSnap.attribution) attributionParts.push(petrolmateSnap.attribution);

  const now = new Date();
  let changedFiles = 0;
  let wrote = 0;
  let rejected = 0;
  let skipped = 0;
  let stationDaysWrote = 0;
  let stationRowsWrote = 0;

  for (const state of STATES) {
    const scopes = agg[state];
    const fromStations = Boolean(scopes);
    const scopedReadings = fromStations
      ? readingsByScope(scopes)
      : petrolmateSnap
      ? { state: readingsFromPetrolmate(state, petrolmateSnap) }
      : {};

    const primaryScope = fromStations
      ? scopedReadings.metro && Object.keys(scopedReadings.metro).length
        ? 'metro'
        : 'state'
      : 'state';
    const readings = scopedReadings[primaryScope] || {};

    if (!Object.keys(readings).length && !Object.values(scopedReadings).some((r) => Object.keys(r || {}).length)) {
      console.log(`${state}: no readings`);
      continue;
    }

    const { day, hour } = localParts(now, state);
    const file = history.load(DOCS_DIR, state);

    history.roll(DOCS_DIR, file, day);
    stationHistory.rollState(DOCS_DIR, state, day);

    const premiumInverted =
      readings.P95 &&
      readings.P98 &&
      readings.P95.avg !== null &&
      readings.P98.avg !== null &&
      readings.P95.avg > readings.P98.avg;

    const notes = [];
    const wroteBefore = wrote;
    const skippedBefore = skipped;

    for (const scope of history.SCOPES) {
      const scopeReadings = scopedReadings[scope] || {};
      for (const fuel of FUELS) {
        const reading = scopeReadings[fuel];
        if (!reading) continue;

        const checkOpts = { sampled: sampledStates.has(state), state, scope };
        const existing = history.getDay(file, fuel, day, scope);

        // Petrolmate must not overwrite a day already written from stations.
        if (!fromStations && existing) {
          skipped++;
          continue;
        }

        const reason = checkReading(file, fuel, day, reading, premiumInverted, checkOpts);
        if (reason) {
          if (scope === primaryScope) {
            const rec = file.rejects[fuel] || { count: 0, last: null };
            if (!rec.last || rec.last.date !== day) {
              rec.count++;
              rec.last = { date: day, reason };
              file.rejects[fuel] = rec;
            }
          }
          notes.push(`  reject ${scope}/${fuel}: ${reason}`);
          rejected++;
          continue;
        }

        history.setDay(file, fuel, day, reading, scope);
        notes.push(
          `  ${existing ? 'refresh' : 'wrote'} ${scope}/${fuel}: avg ${fmt(reading.avg)}c  n ${reading.n}`
        );
        wrote++;
      }
    }

    // Per-station board for this local day (states with a station adapter).
    if (fromStations && !dryRun) {
      const stateStations = stations.filter((s) => s.state === state);
      const stWrite = stationHistory.writeDay(DOCS_DIR, state, day, stateStations, {
        freshen: true,
        accepts: acceptsByState[state],
      });
      if (stWrite.wrote) {
        stationDaysWrote++;
        stationRowsWrote += stWrite.stations;
        notes.push(`  stations: freshened ${stWrite.stations} outlet(s)`);
      } else if (!stationHistory.isDayEmpty(DOCS_DIR, state, day)) {
        notes.push('  stations: unchanged');
      }
    } else if (fromStations && dryRun) {
      const stateStations = stations.filter((s) => s.state === state && Object.keys(s.prices || {}).length);
      notes.push(`  stations: would freshen ~${stateStations.length} outlet(s)`);
    }

    file.params = resolveParams(file);
    file.generated = new Date().toISOString();
    file.defaultScope = fromStations ? 'metro' : 'state';
    history.syncPrimaryFuels(file);
    // Prefer official adapter timestamp; only stamp Petrolmate when this state used it.
    if (!fromStations && petrolmateSnap) {
      file.sourceGeneratedAt = petrolmateSnap.generatedAt;
    } else {
      file.sourceGeneratedAt = file.generated;
    }
    // Name the source behind the readings this run actually wrote. A fallback
    // that only tops up a day already collected keeps the earlier name.
    const source = fromStations ? sourceByState[state] : petrolmateSnap && petrolmateSnap.attribution;
    if (source && wrote > wroteBefore && skipped === skippedBefore) file.source = source;
    file.attribution = attributionParts.join('; ');

    console.log(
      `${state}: local ${day} ${String(hour).padStart(2, '0')}h refresh, scopes metro/regional/state, default=${file.defaultScope}, ${file.days} day(s) held`
    );
    for (const n of notes) console.log(n);

    if (!dryRun && history.save(DOCS_DIR, file)) changedFiles++;
  }

  if (!dryRun) {
    stationHistory.writeIndex(DOCS_DIR, STATES);
    const index = {
      v: history.SCHEMA,
      source: attributionParts.join('; '),
      windowDays: history.WINDOW_DAYS,
      units: 'tenths of a cent per litre',
      fuels: FUELS,
      states: STATES.map((s) => ({ code: s, file: `${s}.json` })),
      stations: {
        index: 'stations/index.json',
        note: 'Per-station daily prices (not downloaded by the watch)',
      },
    };
    const indexPath = path.join(DOCS_DIR, 'v1', 'index.json');
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    const next = JSON.stringify(index, null, 1) + '\n';
    if (!fs.existsSync(indexPath) || fs.readFileSync(indexPath, 'utf8') !== next) {
      fs.writeFileSync(indexPath, next);
    }
  }

  console.log(
    `\n${dryRun ? '[dry run] ' : ''}wrote ${wrote}, rejected ${rejected}, skipped ${skipped}, files changed ${changedFiles}` +
      `, station-days ${stationDaysWrote} (${stationRowsWrote} outlet rows)`
  );
}

main().catch((err) => {
  console.error(`collect failed: ${err.message}`);
  process.exit(1);
});
