# Aus Fuel Watch

A Pebble watchapp for Australian fuel prices: today's state average for your chosen fuel, the best
price among your favourite stations, and whether today is a good day to fill up.

All eight states and territories are supported.

## Repository layout

```
data/                     price history pipeline (plain Node, zero dependencies)
  lib/xlsx.js             minimal read-only xlsx reader
  lib/cyclefit.js         cycle detection and parameter fitting
  lib/history.js          rolling window, monthly archive, published file format
  lib/sources/            source adapters + API probe notes
  lib/plausibility.js     per-station price screening
  lib/suburbs.js          fallback suburb lookup for stations
  seed/bootstrap-published.js reset empty v1 files (live-only restart)
  collect.js              daily entry point for CI
docs/                     published data (lives on the `data` branch, gitignored on main)
src/                      watchapp: C UI and PebbleKit JS
viewer/                   browser dashboard (charts, map, cycle stages)
.github/workflows/        collect + heartbeat
```

The pipeline has **no npm dependencies**, so CI needs no install step. The xlsx reader parses the
zip container by hand and inflates with Node's built-in `zlib`.

## How the data pipeline works

`data/collect.js` runs on a schedule, fetches **station-level prices** from official
government adapters where available, aggregates them to capital-metro and state-wide
averages, records per-station daily boards under `docs/v1/stations/`, and falls back
to Petrolmate `/api/summary` only for jurisdictions that still lack a station source.
South Australia uses SAFPIS (`SA_FUEL_TOKEN`); Queensland uses Fuel Prices QLD
(`QLD_FUEL_TOKEN`); Victoria uses Servo Saver open data (`VIC_FUEL_API_KEY`);
NSW, ACT and Tasmania use NSW FuelCheck; WA uses FuelWatch RSS; NT uses MyFuel NT.
Days that roll out of the window are written to `docs/v1/archive/YYYY-MM.json` first
(aggregates) and `docs/v1/stations/archive/` (station shards).

Writes only ever fill an empty slot, so re-running is safe and a retry can never overwrite a good
reading. Three runs a day (23:07, 02:37 and 06:07 UTC) give two in-window attempts plus a catch-up.
None of this can be backfilled: a missed day is lost permanently.

Published data is committed to the `data` branch rather than `main`, so a year of daily commits
does not bury the watchapp's history. GitHub Pages serves that branch.

### Sanity gates

The feed is not trusted blindly. A reading is rejected, leaving the slot for a later run, when the
average is implausible, when the state-wide mean is built from fewer than 25 stations, when station
coverage collapses below 60% of its recent median, when the average jumps more than 50 c/L from its
trailing median, when avg falls outside 50–500 c/L, or when premium 95 is reported above premium 98.

These gates are not hypothetical. Petrolmate's Tasmanian feed is currently degraded, reporting ULP
at 277.2 c/L across 18 stations where the real figure is about 210 c/L across roughly 220 stations,
and reporting premium 95 above premium 98. On the first run all five TAS readings were correctly
rejected. See `data/lib/sources/petrolmate.md`.

South Australian station prices are also screened one by one, because a single mistyped
price passes the average gates but becomes the published minimum. A price outside the
same range, or below 65% of the statewide median for that fuel, is left out of today's
aggregates and station board. If more than 10% of a fuel's prices fail, none are dropped
and the gates above decide. Earlier days are never rewritten.

Days recorded before that screening keep their original values. The watch companion and
the viewer apply the same limits when reading them (`src/pkjs/plausibility.js` and
`viewer/plausibility.js`, which must stay identical). An implausible daily minimum is
replaced by the lowest plausible price on that day's station board, and skipped only when
no board exists. Implausible station prices and daily maximums are left out.

Replacement lows for completed days are bundled in that file, so the watch needs no extra
downloads for them. Days recorded after the table was built are derived from their boards
at read time (the watch fetches at most 7 extra boards per refresh). To refresh the table
from a checkout of the `data` branch:

```bash
DOCS_DIR=./docs node data/seed/derive-lows.js
```

## The fuel price cycle, and what state-wide data can actually tell us

City fuel prices are a sawtooth: a hike of 20 to 40 c/L overnight, then a slow drift down. That
shape is what makes "buy now or wait" answerable.

**State-wide averages do not have that shape.** Averaging across a whole state blends metro
stations that hike on a Tuesday with regional ones that follow days or weeks later, so the hike is
smeared out. In the seed data, VIC U91 spans 54.9 c/L across 88 days yet its largest single-day
move is only +4.5 c/L. There is no edge to detect.

So cycles are recovered from periodicity in the first differences (which removes the crude-oil
trend) plus turning points on a smoothed series, and amplitude is measured on the detrended
residual so it reflects the part of the movement a driver can actually time.

Fitting the 88-day seed window gives an honest and rather one-sided result:

| Series | Result |
| --- | --- |
| WA U91, P95, P98 | 7-day cycle, r=0.84, 13 cycles observed, 13-15 c/L amplitude, cheapest Tue/Wed |
| Everything else | no detectable cycle |

This is a limit of the data, not of the method. A 35 to 40 day eastern cycle cannot be established
from 88 days, because that is barely two cycles. It would need roughly six months at state level,
and the same applies to the data we collect ourselves.

Which is why the watch leads with **position in the recent range plus current direction** ("near the
bottom of the last few weeks and still falling") rather than cycle timing, and only quotes timing
where confidence is earned. Every fitted series carries a `confidence` of `good`, `fair` or `none`,
and the UI degrades with it. Cycle params are fitted from **our own collected series** once
45 days of history exist per state and fuel; there is no seed fallback.

### E10 vs U91 (energy-adjusted)

E10 is about **3% less energy-dense** per litre than U91. The watch compares both when a station
(or state average) lists them: E10 only wins if its price is more than ~3% below U91
(`E10 < U91 × 0.97` in the same units). Otherwise U91 is the better buy for money, even when E10
looks slightly cheaper on the board. LPG uses the same rule with a **25%** energy gap
(`LPG_ENERGY_RATIO = 0.75`). Logic lives in `data/lib/fuelEconomics.js` and
`src/pkjs/fuelEconomics.js` (and thin `e10Economics` re-exports). At favourite stations (phone
settings / area API later), the same rule applies per site.

### Scope snapshot (phone + viewer)

Each collect run embeds a `snapshot` block in `{STATE}.json` with per-scope
`totalStations`, per-fuel stocking `n`, cheapest station, and E10/LPG vs U91 compare blobs.
The watch and viewer should read this for “today’s summary” without downloading
`v1/stations/.../days/*.json` (those remain map / suburb / favourites history only).

**Minimal phone fetch set**

| Need | Fetch |
| --- | --- |
| Today’s scope mean, direction, range | `{STATE}.json` series + `params` |
| Cheapest in metro / fuel compares / counts | `{STATE}.json` → `snapshot.scopes[scope]` |
| Favourite station prices | one latest day file per fav state (user-specific) |
| Suburb band | on demand (viewer); not required for watch home |

Prices in `snapshot` are tenths of a cent (same as series).

## Data sources and attribution

**Live and historical prices** come from official government feeds where available
(NSW FuelCheck, SAFPIS, Fuel Prices Queensland, WA FuelWatch, NT MyFuel, VIC Servo Saver),
with Petrolmate `/api/summary` as a state-wide fallback when a station adapter is unavailable.
Attribution for each source appears in the published data files and in app settings.
Each state file's `source` names the feed that supplied its latest readings.

## Credentials

Some jurisdictions need an API key. They are read from the environment, never from a file in
the repository. Copy `.env.example` to `.env` and fill in what you have; `.env` is gitignored.

| Variable | Covers | Register at |
| --- | --- | --- |
| `FUELCHECK_API_KEY` / `FUELCHECK_API_SECRET` | NSW, ACT, TAS | [api.nsw.gov.au](https://api.nsw.gov.au/Product/Index/22), free, 2500 calls/month |
| `QLD_FUEL_TOKEN` | QLD | [fuelpricesqld.com.au](https://www.fuelpricesqld.com.au/) |
| `SA_FUEL_TOKEN` | SA | [SAFPIS publishers](https://www.safuelpricinginformation.com.au/publishers.html) |
| `VIC_FUEL_API_KEY` | VIC | [Servo Saver Public API](https://service.vic.gov.au/find-services/transport-and-driving/servo-saver/help-centre/servo-saver-public-api) |

Western Australia's FuelWatch feed and NT MyFuel need no credentials. The collector fails with an explicit
message when a required credential is missing, rather than quietly publishing an empty day.

Node 22 loads the file natively, so the pipeline stays dependency-free — there is no `dotenv`.

## Running it locally

```bash
# Reset published files to empty (before a live-only restart)
node data/seed/bootstrap-published.js

# Collect today's prices
node --env-file=.env data/collect.js --catchup

# See what a run would change without writing
node --env-file=.env data/collect.js --dry-run

# Check one source's coverage and aggregates against the live API
node --env-file=.env data/seed/verify-source.js fuelcheck

# Run the pipeline tests
node --test data/test/*.test.js
```

## One-time repository setup

Everything is committed locally on `main`; published JSON lives on branch `data`
(`docs/v1/*.json` on that branch).

1. **Create an empty GitHub repository** (no README) e.g. `aus-fuel-watch`.

2. **Push both branches** from WSL:

   ```bash
   cd "/mnt/e/Mark/webdev/Pebble watch/Aus Fuel Watch"
   git remote set-url origin https://github.com/erad84/aus-fuel-watch.git
   git push -u origin main
   git push -u origin data
   ```

3. **Repository secrets and Pages** — follow [.github/ACTIONS_SETUP.md](.github/ACTIONS_SETUP.md)
   (four API secrets, workflow write permission, Pages on `data` / root).

4. **Run the collector** — Actions → `collect` → Run workflow.

Scheduled times (UTC): 23:07, 02:37, 06:07. The `heartbeat` workflow keeps crons alive
past GitHub's 60-day inactivity cutoff.

## Pebble watchapp

Targets **basalt** (Time / Time 2) and **chalk** (Time Round / Round 2); **aplite** is
best-effort. The phone companion (`src/pkjs`) fetches `{dataBase}/v1/` with a **3-hour
cache**, builds a compact AppMessage payload, and opens
[`viewer/settings.html`](https://erad84.github.io/aus-fuel-watch/viewer/settings.html)
on GitHub Pages (map, suburb, favs, fuel, theme, Costco, radii). Dial stage uses viewer
**defaults** (`arcpath` + default turn tunes) — those controls are not in the settings UI.

### Build / sideload

Requires the [Pebble SDK](https://developer.rebble.io/) (or Rebble toolchain) and Node:

```bash
cd "/mnt/e/Mark/webdev/Pebble watch/Aus Fuel Watch"
npm install   # if using pebble-tool wrappers
pebble build
pebble install --phone <ip>   # or emulator
```

Output: `build/aus-fuel-watch.pbw`.

### Watch navigation

| Action | Screen |
| --- | --- |
| Open | Main: title, cycle dial, rank bar, Best Buy |
| Up | 90d scope mean graph → default station graph |
| Down | Top 5 favs → suburb → state/scope |
| Select | Near-me (GPS) list |
| Back | Previous |

On touch-capable Round builds, swipe/tap mirrors Up / Down / Select / Back.

### Companion unit tests

```bash
node src/pkjs/test_pack.js
```

