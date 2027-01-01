---
name: telemetry-analysis
description: How to answer questions about Sense Calibrator's real usage data - how Quick, Guided, Range and saving are doing, whether a release made things better or worse, whether a rollback rule is met. Use it before writing any analysis of data/telemetry, so the definitions stay the same from one session to the next.
---

# Reading the telemetry

Use `compare-builds.mjs` first. Don't rewrite its counts in a new script: if a question needs a new metric, add it there with a test. Run commands from the repository root of the main checkout, because `data/` is gitignored and is missing in worktrees.

## Get the data

```sh
scripts/pull-telemetry.sh      # read-only copy from the server into data/
```

State the day of the last pull in the answer. `data/` is private: never commit it, its output, or anything derived from single records.

## Commands

```sh
# Two builds. End "before" the day before the new build appeared.
node ops/calib-telemetry/compare-builds.mjs \
  --before-app 20261019 --before-from 2026-11-01 --before-to 2026-12-18 --after-app 20261219

# Two periods of one build, as JSON
node ops/calib-telemetry/compare-builds.mjs --json \
  --before-app 20261219 --before-to 2026-12-24 --after-app 20261219 --after-from 2026-12-26

node ops/calib-telemetry/events-report-cli.mjs --since 2026-12-19    # saving, resting noise, landings, axes
node ops/calib-telemetry/quality-report-cli.mjs --summary            # the v1 KPI
node ops/calib-telemetry/session-shift.mjs                           # diagnostic reports
```

If a worktree needs the data, pass `--input` and `--sessions` with the paths in the main checkout.

## Definitions

- **Visit**: one `sid`, one page load. Results are per visit, whatever the board.
- **Result**: the worse of the two sticks. **Measured**: applied, with both sticks read at the end.
- **Centered**: below 1.2%, the KPI. **Within one step**: at or below 1.25%. **Severe**: 15% or more.
- **Start zone**: the `js/calib/lattice.js` tier of the worse stick at the start.
- **Applied**: `committed`. Guided rates are out of runs started, unless the label says measured.
- **Preflight then Quick**: a Quick applied after the first block in the same visit.
- **Saved**: the save period that closes after the calibration. Replaced calibrations are left out; unknown ones stay in the total.
- **Interval**: 95%, resampling whole visits with a fixed seed. `*` marks an event too rare for that: Wilson on visits.
- **Expected**: before's rate in each start zone, weighted by after's starts. Observed minus expected is the change that the start mix doesn't explain.

## Traps

- A visit is not a controller or a person: one visit can hold two controllers, and one person can make many visits.
- People repeat a run when it goes badly. Per-run rates lean toward difficult controllers, so read the per-visit lines and the concentration table too.
- People choose Quick, Guided or Range. Comparing them, or visits that did and didn't do something, is not an experiment. Neither is before against after: boards, traffic and season change too, and only the start zone is adjusted.
- Only visits that share data are here, so visits per week is not site traffic.
- A missing `save` means unknown, not lost.
- `rest` and `landing` describe where a stick sits after releases. Off center there depends mostly on whether the stick was released, and long visits send many windows: count each centering once (`byCalibration`).
- Some releases kept the previous build number: the tool warns. Splitting by day helps, but cached pages blur it. **A release that keeps its build number needs a line in `RELEASES_BY_BUILD`.**
- v1 has no build and no visit: the rollback figures are chosen by day, include old cached pages and ignore repeated runs.
- A group under 5 visits has counts and no rate. Don't compute one by hand.
- The table has about 25 intervals: one or two can exclude zero by chance.

## Rollback rules (v1, matched cohort: start above 1.24%, fw 1234 excluded)

- Immediate: a run that started below 15% crosses 15% **after** the first pass. Crossing on the first pass doesn't count.
- From 150 runs: pass rate below 66%, or worsened above 8%.
- From 400 runs: pass rate below 70.4%, or worsened above 6.4%.

The immediate rule looks at every start below 15%, not only matched ones. The tool reports the status. Only the maintainer decides a rollback.

## How to report

1. Answer first, in plain words, then the figures as `k/n`, rate and interval.
2. An interval that includes zero means "no difference shown", not "no difference".
3. For a change in rates, give observed beside expected, and say if a few visits carry the failures.
4. Repeat the tool's warnings that touch the answer, above all mixed releases and cut visits.
5. Say what the data can't show. It is observed use, not proof of cause or of hardware behavior.
