# Rules, small models and neural networks: the comparison

**Status, 1 January 2027: done. No network wins, at any size.** Telemetry results are aggregates from
real visits. The trace benchmark has only ever seen synthetic traces. Code: `ops/ml/`.

## Short version

- **Networks of 1,000 to 1,000,000 parameters were tried on five tasks. None beat boosted trees**
  on the new TEST set. On `quick_bad` the chosen network was probably a little worse.
- **Size made no difference.** From the smallest network to the largest, TEST log loss moves by 0.01
  or less. The limit is the information in the summaries and the number of visits, not the model.
- **Boosted trees beat the simple table clearly on one task only**, `quick_bad`. On the other four
  they look better, but the intervals touch or include zero. On no task did their warnings prove
  more useful than the table's. Nothing here justifies a change to the page.
- **Every learned model is still improving with more visits.** About ten times today's visits might let a
  large network draw level on two tasks out of five. The gain would be small: 0.01–0.02 of log loss.
- **The trace harness is ready**: one adapter, four models, one benchmark. Its scores on synthetic
  traces say nothing about real controllers.

## Result on TEST

Visits from 20 December 2026 to 1 January 2027, opened once. Log loss, lower is better; brackets are
95% bootstrap intervals by visit. "Rare cases" counts the less common outcome.

| Task | Rows, visits, rare cases | Table | Logistic | Boosted trees | Network chosen on DEV | Network minus trees |
|---|---|---|---|---|---|---|
| `quick_ok` | 340, 172, 69 | 0.415 | 0.391 | 0.378 | 0.385 (1M) | +0.007 [−0.010, 0.024] |
| `quick_bad` | 340, 172, 26 | 0.214 | 0.206 | 0.183 | 0.207 (1k) | +0.024 [0.001, 0.054] |
| `guided_done` | 152, 113, 64 | 0.593 | 0.572 | 0.581 | 0.582 (1M) | +0.002 [−0.034, 0.040] |
| `next_pass` | 105, 34, 9 | 0.301 | 0.302 | 0.268 | 0.305 (1M) | +0.038 [−0.017, 0.080] |
| `blocked` | 558, 204, 128 | 0.441 | 0.424 | 0.421 | 0.425 (1M) | +0.004 [−0.005, 0.013] |

With the 99% intervals fixed in the plan, all five include zero: no network wins, and none is proven
worse. `next_pass` has nine successes in 34 visits and decides nothing.

| Task | Trees minus table | AUC, table → trees | AUC, network | Calibration error, trees |
|---|---|---|---|---|
| `quick_ok` | −0.036 [−0.076, 0.000] | 0.77 → 0.82 | 0.83 | 0.04 |
| `quick_bad` | **−0.031 [−0.065, −0.003]** | 0.77 → 0.82 | 0.79 | 0.03 |
| `guided_done` | −0.012 [−0.059, 0.034] | 0.73 → 0.79 | 0.78 | 0.12 |
| `next_pass` | −0.034 [−0.099, 0.052] | 0.72 → 0.79 | 0.68 | 0.05 |
| `blocked` | −0.020 [−0.041, 0.001] | 0.76 → 0.80 | 0.80 | 0.04 |

AUC intervals are wide: ±0.05 to ±0.07 for most tasks, 0.65 to 0.92 for trees on `quick_bad`.

Size sweep, TEST log loss (mean of 5 networks; single networks of one size were up to 0.044 apart):

| Task | 1k | 10k | 100k | 1M |
|---|---|---|---|---|
| `quick_ok` | 0.387 | 0.387 | 0.387 | 0.385 |
| `quick_bad` | 0.207 | 0.208 | 0.208 | 0.208 |
| `guided_done` | 0.578 | 0.584 | 0.584 | 0.582 |
| `next_pass` | 0.305 | 0.306 | 0.308 | 0.305 |
| `blocked` | 0.426 | 0.424 | 0.425 | 0.425 |

DEV had said the same: in cross-validation the network was level on `quick_ok`, slightly behind on
`quick_bad` (+0.006 [−0.002, 0.015]), and behind on `guided_done` (+0.019 [0.007, 0.031]) and
`next_pass` (+0.034 [0.008, 0.061]).

## What a prediction would change in practice

Warning before the action at the thresholds fixed in the plan, boosted trees, TEST:

| Task | Attempts warned | Warnings that were right | Failures caught | Net benefit per 100, minus the table's |
|---|---|---|---|---|
| `quick_ok` | 12% | 70% | 41% | +1.2 [−1.6, 4.2] |
| `quick_bad` | 7% | 58% | 54% | +0.4 [−0.5, 1.5] |
| `guided_done` | 42% | 81% | 59% | −3.9 [−10.6, 2.7] |
| `next_pass` | 89% | 92% | 90% | +2.2 [−11.7, 14.7] |
| `blocked` | 17% | 68% | 49% | +0.4 [−0.6, 1.4] |

- None passes the criterion. The 1k network on `quick_ok` does show +2.6 [0.3, 5.1], but it was not
  the chosen size and it is one of many cells looked at.
- A right warning is not a better calibration. People chose their own actions, so these data cannot
  say what would have happened had they done something else.
- `next_pass`: only 9% of further passes landed within one step on TEST, 19% on DEV. That does not
  mean stopping is better: the earlier study found that stopping early lost ground on the final
  result ([new-algorithm.md](new-algorithm.md)). The stop rule stays.
- On DEV the most useful inputs were ordinary ones: the previous failures and the baseline noise for
  Quick, the starting offset for Guided, the previous block for `blocked`. Baseline noise was
  not used in the earlier study.

## How much data would change the ranking

Out-of-fold log loss on DEV by number of training visits:

| Task | Visits | Table | Logistic | Trees | Net 1k | Net 1M |
|---|---|---|---|---|---|---|
| `quick_ok` | 230 / 461 / 922 | .426 / .418 / .410 | .391 / .374 / .363 | .398 / .378 / .363 | .391 / .376 / .365 | .394 / .374 / .365 |
| `quick_bad` | 230 / 461 / 922 | .217 / .212 / .207 | .201 / .193 / .183 | .208 / .195 / .178 | .208 / .198 / .185 | .202 / .205 / .192 |
| `guided_done` | 191 / 383 / 766 | .601 / .594 / .588 | .596 / .578 / .569 | .585 / .571 / .556 | .615 / .593 / .578 | .645 / .590 / .578 |
| `next_pass` | 48 / 96 / 192 | .480 / .463 / .455 | .475 / .460 / .446 | .485 / .439 / .406 | .491 / .475 / .466 | .500 / .484 / .451 |
| `blocked` | 289 / 578 / 1155 | .437 / .434 / .433 | .441 / .425 / .417 | .436 / .420 / .410 | .445 / .433 / .420 | .447 / .436 / .420 |

- **Table**: the best choice only on `blocked`, up to about 140 visits. After a few hundred visits it
  hardly improves on any task.
- **Logistic regression and trees**: ahead of the table from the smallest sizes tried (about 50
  visits) on the other tasks, from 300–600 on `blocked`. Still improving.
- **Networks**: level with logistic regression from about 230 visits on `quick_ok`, close to it at
  about 1,150 on `blocked`, still behind at 766 on `guided_done`. They have not passed the trees.

Fitting `a + b × visits^−c` to each curve and bootstrapping by visit, the 1M network against the trees:

| Task | Share of resamples where it is level or ahead by 10× the visits | Network minus trees at 10× (size chosen on DEV) |
|---|---|---|
| `quick_ok` | 89% (74% already today: a tie) | −0.012 [−0.038, 0.009] |
| `blocked` | 87% | −0.021 [−0.040, 0.012] |
| `quick_bad` | 25% | +0.014 [−0.018, 0.026] |
| `guided_done` | 10% | +0.017 [−0.007, 0.041] |
| `next_pass` | 0% | +0.105 [0.040, 0.138] |

Ten times is about 8,000 to 12,000 training visits (1,900 for `next_pass`): more than a year and a
half for the two Quick tasks and `blocked`, at the 96–132 visits a week given in the raw-trace specification. Ten times the visits would improve the trees too, by 0.014 to 0.055.

**Do not read this as a forecast.** Five points per curve, spanning a factor of 16, are extended by another
factor of 10. The intervals cover the sampling of visits only: not the choice of formula, a new page
version, returning controllers, or the noise of the 1M network at small sizes, which bends its curve.
The sharp `next_pass` figure shows the formula failing more than it shows a fact.

### Against the estimates in the raw-trace specification (section 10)

- **Agree**: a few hundred visits with the event are enough for a small model. Here AUC reaches 0.80
  [0.77, 0.83] on DEV for `quick_ok`.
- **Agree**: a million parameters makes no sense on this volume, and 10,000 visits is an
  optimistic floor. On these summaries 10,000 visits buys a tie or a gain that is hard to notice.
- **Disagree in part**: a first network trial at 3,000 visits would detect only a large gain.
  Detecting 0.01 of log loss on `quick_ok` with 80% power needs about 2,300 visits in the *test* set
  alone. With 750 test visits the smallest gain it could see is about 0.018. Traces may offer that much,
  summaries did not.
- **Not covered**: these curves come from summaries. Traces hold different information (motion,
  timing, the whole session), so neither estimate says how steep their curve will be.

## Trace benchmark, ready for later

`ops/ml/traces/` takes 250 Hz sequences of the four stick axes and six motion channels, with the
phases before, during and after the calibration session. Two outputs: is a thumb on a stick while the
session is open, and how far do the readings shift (four axes, in LSB).

- **Adapter.** `trace_format.py` is the only file that knows the layout. `from_reports()` takes
  decoded reports (63 bytes each) and markers, as in the raw-trace specification, and returns a `Trace`. It is not a second
  binary decoder. Motion offsets are **not confirmed on hardware**. It has not been run on the real
  decoder's output yet.
- **No look-ahead.** The models never see anything after `calibEnd`, which is when a decision is too
  late. A test checks it.
- **Split by group**, visit or controller, never by window.

**SYNTHETIC traces only.** The shapes of tremor, bumps and shifts are invented. These numbers prove
that the harness runs and can learn, nothing else. 500 test traces, 1,200 for training:

| Model (synthetic) | Parameters | File | CPU time per trace | Contact, AUC | Shift error, LSB |
|---|---|---|---|---|---|
| Rule | 3 | – | 0.7 ms | 0.929 | 0.37 |
| Features + trees | 18,966 tree nodes | 1.9 MB | 16 ms | 0.999 | 0.13 |
| Small CNN | 10,829 | 43 KB | 4.5 ms | 0.969 | 0.54 |
| Large CNN | 1,047,621 | 4.1 MB | 9.6 ms | 0.967 | 0.59 |

The trees do well partly because the same person wrote their features and the synthetic traces.
Training the large network took 13 minutes, against 6 seconds for the trees.

With 150 training traces both convolutional networks were close to useless on both outputs, while the rule worked from the
start. Times are PyTorch on one CPU thread of a busy Mac (Apple M5), one trace at a time, preparation
included, so they are rough. **Nothing was measured in a browser.** Sizes are unquantised 32-bit weights for the networks and a
Python pickle for the trees.

Real traces still need labels. Nothing in a trace says whether a thumb was there: that takes a bench
set recorded with known truth.

## Diagnostic reports, described only

25 reports, 7,021 one-second rows, 59 calibrations (44 Quick, 15 Guided). Too few to fit anything.
`session-shift.mjs` finds usable data for 41 runs. Axes that read at least 1.5 LSB differently while
the session was open: 20, in 11 reports; 14 of them ended off center, against 24 of the 144 steady axes.
In 14 of the 20 the residual was opposite to the shift, in line with the hypothesis that the firmware stores a shifted center. A resting
thumb would leave the same sign, and these are reports people chose to send.

## Limits

- A visit is a page load, not a controller. The same controller can be in DEV and TEST.
- TEST is 13 days and a single app version. Guided finished in 42% of cases against 58% on DEV. That may be the period,
  the page or the people, and it is why every model is miscalibrated there.
- Only people who share data are here, and `next_pass` sees only runs the page decided to continue.
- Dense networks on summaries were tried; networks over the ordered list of events, or pretrained ones, were not.
- The `next_pass` task was narrowed on DEV, before the plan was committed: passes already within one
  step were removed because today's page stops there.
- The DEV report was stopped before the fifth task to spare the laptop. For `blocked`, the DEV figures come from the
  selection and learning-curve runs. Training took roughly 100 minutes in all, mostly on one thread at low priority: more than the 60 planned.

## Verdict

- **Large network: no.** Not on summaries, and not by collecting more of the same.
- **Boosted trees: the opponent to beat**, not something to ship. No practical gain over the table is proven.
- **Next**: bench traces with known thumb contact, then the same benchmark on real traces, split by
  controller, with the rule and the trees in the race.

## Frozen plan

Committed in `932920c`, before opening the new TEST set, and unchanged since.

**Split.** DEV is every visit first seen up to 19 December 2026; TEST is every visit first seen from
20 December on. Everything is split, resampled and bootstrapped by visit. DEV choices use 5-fold
cross-validation. TEST is opened once, with models refitted on all of DEV.

**What had been seen before opening it.**

- The coordinator of this work had already seen aggregate outcome rates for the new period.
- The author of this comparison saw only counts of events by type, the number of visits and the app
  version in the new period. No outcome, no rate.
- Part of DEV (1–19 December) was the TEST of the earlier study and its results are public in
  [new-algorithm.md](new-algorithm.md).

**A limit known in advance.** All of TEST comes from app version 20261219, which hardly appears in
DEV. TEST measures a later period and a changed page together, and cannot tell them apart.

**Tasks.** One row per attempt.

| Task | Rows | Predicted | Warn when |
|---|---|---|---|
| `quick_ok` | Ordinary Quick, measured start above 1.25%, not blocked | Ends within one step (1.25%) | P(ok) < 0.5 |
| `quick_bad` | Same | Calibration changed and the result is unknown, 5% or more, or over 0.8 points worse than the start | P(bad) ≥ 0.2 |
| `guided_done` | Every Guided that sent a command | Completed | P(done) < 0.5 |
| `next_pass` | A verified Quick pass still above 1.25%, followed by another verified pass | The next one is within one step | P(ok) < 0.3 |
| `blocked` | Every ordinary Quick, blocked or not | Blocked before the first command | P(blocked) ≥ 0.5 |

**Inputs, all available before the action.** Board and whether the firmware is the latest; counts and
results of earlier calibrations in the visit; the last full 30 s rest window and the 20-release
summary, when they came earlier. Then the signed offsets measured at the start (not for `blocked`:
that event has none) and, for Quick, the noise of the baseline taken before the first command.
`next_pass` also sees the checks of the passes already made. Left out on purpose: the event's own
result fields, duration, Guided step, timeouts and escape; `save` events and everything sent on
leaving the page, which can be written while a run is failing; the app version.

**Models.** Base rate; a shrunken table (offset band × last Quick failed; 15% or more × last attempt;
offset band × did this pass improve; last attempt); logistic regression; boosted trees; dense
networks of about 1,000, 10,000, 100,000 and 1,000,000 parameters, with dropout, weight decay, early
stopping on held-out visits, averaged over 5 seeds. Three settings per family, chosen on DEV
(`FROZEN` in `model_comparison.py`).

**Comparisons and win criteria.**

- *A network wins a task* if its log loss minus that of the best simple model on DEV has a **99%**
  interval below 0 (95% corrected for five tasks). One network size per task, the best on DEV:
  about 1,000 parameters for `quick_bad`, about 1,000,000 for the others. The simple opponent is
  boosted trees in all five.
- *A learned model beats the table* if its difference has a 95% interval below 0.
- *It is worth using* if its warnings also have a higher net benefit than the table's, with the
  interval above 0. A right warning counts 1, a wrong one minus the odds of the threshold above.
- Everything else (AUC, calibration, other sizes) is descriptive.

**Expected from DEV:** no network wins.
