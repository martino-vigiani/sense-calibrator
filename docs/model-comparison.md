# Rules, small models and neural networks: the comparison

**Status: plan frozen, TEST not opened yet.** Code: `ops/ml/model_comparison.py`, `tasks.py`, `nets.py`.

## Frozen plan

Written and committed before opening the new TEST set.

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
