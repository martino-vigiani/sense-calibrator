# A better approach to centering: what the data supports

**Status, 22 Dec 2026: one candidate, built, switched off, not wired.** Everything below comes from
collected telemetry (aggregates only) and has not been checked on hardware. Code: `ops/ml/`,
`js/calib/rest-point.js`, `test/rest-point.test.js`.

## Short version

- Quick centers the stick on the point where it happens to rest. After each release the stick rests
  somewhere slightly different, so that point is close to a random draw. The **median of a few
  releases** is a better center: about 1 LSB closer to later releases (20%) on held-out data.
- We cannot write a chosen center (no new HID commands), so the candidate is a choice rule: flick,
  let go, and calibrate when the stick rests near its usual point. Its measured gain on held-out
  data is small and **not yet proven** (−0.21 LSB, interval −0.93 to 0.53).
- **Neural networks did not beat simple methods in any of the four tasks tried**: finding the
  center, predicting a Quick, routing between Quick and Guided, and predicting the next pass.
- Learned routing (Quick, Guided, one more pass, stop) does not beat the fixed rules the page
  already has.

## Data and method

Telemetry v2, 27 Sep–19 Dec 2026: 14,231 events, 1,823 visits. Visits first seen before 1 December
are DEV (5-fold cross-validation by visit). Later visits are the TEST set. Models, constants and
win criteria were frozen in commit `1c9c389` (`ops/ml/README.md`) before the test was opened, and
it was opened once. Intervals are 95% cluster bootstraps by visit.

Limits that apply everywhere:

- A visit is a page load, not a controller. The same controller can be in DEV and TEST.
- Overall outcome counts, December included, were printed once while checking the data format. No
  model or rule was chosen from them.
- v1 sessions were not used: they have no signed axes and no releases.
- People chose their own actions, so every comparison between actions is confounded.

## B. Which rest point should the 12 samples represent?

Data: releases recorded after a Quick, with no Range, restart or reconnect in between. After K=4
releases each method estimates the center; the score is the mean distance of the *later* releases
from it. Calibrating only shifts the frame, so methods can be compared on the same releases, without
the confounding of comparing people.

| Center | DEV distance, LSB (195 sticks, 127 visits) | TEST distance, LSB (66 sticks, 40 visits) | TEST difference from Quick |
|---|---|---|---|
| Quick today | 3.89 [3.50, 4.33] | 4.91 [4.04, 5.87] | — |
| Last release | 4.01 [3.54, 4.50] | 4.50 [3.66, 5.42] | −0.41 [−1.01, 0.18] |
| Mean of 4 | 3.33 [2.97, 3.72] | 3.95 [3.29, 4.67] | −0.96 [−1.53, −0.48] |
| **Median of 4** (primary) | **3.30** [2.94, 3.69] | **3.94** [3.28, 4.68] | **−0.97 [−1.55, −0.48]** |
| Robust mean + rest point | 3.20 [2.84, 3.59] | 3.88 [3.19, 4.64] | −1.03 [−1.45, −0.68] |
| Kalman (random walk) | 3.27 [2.92, 3.65] | 3.93 [3.26, 4.64] | −0.98 [−1.47, −0.58] |
| Neural net, equivariant | 3.36 [2.97, 3.79] | 3.96 [3.28, 4.70] | −0.95 [−1.31, −0.64] |
| Neural net, free MLP | 3.30 [2.94, 3.70] | 4.06 [3.36, 4.80] | −0.85 [−1.29, −0.48] |

The equivariant net against the median on TEST: +0.02 [−0.24, 0.29]. No gain. Part of the
difference from Quick may be movement between the calibration and the first release rather than
averaging. The median against the last release, both measured at the same time, isolates averaging:
−0.56 [−1.08, −0.10] on TEST.

### The choice rule

Three releases at least; calibrate at the first one within 1 LSB of the median of the releases so
far; stop asking at eight and carry on as today.

| | DEV (108 sticks, 95 visits) | TEST (34 sticks, 27 visits) |
|---|---|---|
| Quick today, LSB | 4.21 | 4.39 |
| With the rule, LSB | 3.80 | 4.19 |
| Difference | −0.42 [−0.80, −0.05] | −0.21 [−0.93, 0.53] |
| Releases within one step | 30.9% → 36.3% | 29.2% → 36.1% (difference −3.7 to +16.5 points) |
| Better / worse by more than 1 LSB | 24% / 10% | 26% / 9% |
| Releases needed per stick | 4.3 | 4.4 |

In offset terms: about 3.4% to 3.3% on TEST, 3.3% to 3.0% on DEV. Most games hide that behind their
deadzone. The rule loses part of the median's gain because it can only pick a real rest point.

### Ceiling

On sticks with at least 10 releases, the best center found from all the *other* releases still
leaves 2.95 LSB on DEV (from 3.99; 146 sticks) and 3.38 on TEST (from 4.50; 45 sticks). About **a
quarter of the off-center distance after play is removable by any centering method**; the rest is
the stick stopping in different places. Even with that center only 45% of releases land within one
step. At rest, straight after a Quick, 88% of applied runs already are within one step (all dates,
n=2,557), and nothing can beat the 0.555% floor of the 8-bit readings.

### What this rests on

1. **A calibration shifts the cloud and does nothing else.** The direct check (releases, a second
   Quick, releases again) has only 12 stick pairs in 8 visits on DEV, and it does not support the
   assumption: correlation 0.24, and the prediction did worse than assuming no shift. Too few to
   decide, but this is the first thing to test on hardware.
2. People who make 7 or 11 releases and share data may have looser sticks than most.
3. The detector cannot tell a thumb resting still inside 15% from a release. The median limits the
   damage of a few of these, not of many.

## A. Predicting and choosing actions

Log loss, lower is better; the reference is a table of start offset by "did the last Quick fail".

| Quick reaches within one step (starts 1.25–15%) | DEV, n=1,801 | TEST, n=409 | TEST difference from table |
|---|---|---|---|
| Offset only | 0.447 | 0.477 | +0.049 [0.012, 0.090] |
| Board × offset | 0.434 | 0.479 | +0.052 [0.009, 0.099] |
| **Offset × last Quick failed** | 0.400 | 0.428 | — |
| Logistic regression | 0.374 | 0.405 | −0.022 [−0.058, 0.011] |
| Boosted trees | 0.379 | 0.415 | −0.013 [−0.039, 0.012] |
| Neural net (MLP) | 0.403 | 0.462 | +0.034 [−0.003, 0.070] |

- **What predicts failure is the previous failure.** After a Quick that missed, the next one reaches
  within one step in 28% (DEV, n=109) and 33% (TEST, n=33) of cases, against about 81–83% overall.
  Repeating Quick over and over on such a stick mostly does not help.
- **Routing.** Doubly robust estimates put always-Quick at 0.801 on TEST (observed mix: 0.687,
  n=521). Learned routers sent 0–2% of cases to Guided and changed the value by −0.004 to −0.002: no
  gain. This supports the Quick-first prompt already shipped below 15%. Quick runs blocked before
  starting carry no start offset and are left out, which flatters Quick.
- **One more pass or stop.** Boosted trees predict the next pass a little better than the offset
  table (TEST −0.038 [−0.077, −0.004]; 203 transitions), but stopping on that prediction loses
  ground on the final result: +0.68 points [−0.10, 1.88] on TEST and +0.83 [0.42, 1.28] on DEV, with
  12 centerings lost to avoid 3 regressions on DEV. Judging only the next pass hides this. The
  current stop rule stays.

## C. Deadzone and stick play from four releases

Formula `a + b × farthest of 4 releases`, aiming to cover 90% of later releases. It beats a single
deadzone for everyone (pinball loss on TEST −0.353 [−0.588, −0.136]; 58 sticks), and learned
quantile models add nothing clear (−0.022 [−0.054, 0.009]). But it **covered 83.6% on TEST, below
the 85% limit fixed in advance**, so it does not pass and is not built. The single deadzone also
fell short (82.3%): December's sticks were looser than the earlier ones. It deserves a retry with
more data and a safety margin.

The mean spread of four releases separates loose sticks from tight ones with AUC 0.78 [0.65, 0.90]
on TEST. "Loose" here means that releases usually stop more than one step from their own center. It
is not a diagnosis of wear: telemetry never says what state the hardware was in.

## Wiring, when it is approved

Nothing to change in `quick.js`, `ds5.js`, the guards, the Write locks or the telemetry contract.

1. In `js/app/observers.js`, next to `landingDetector`: a **separate** detector and
   `createRestPointAdvisor({ enabled: REST_POINT_SHADOW })`. The existing detector depends on the
   sharing choice; this one is local and must not.
2. Where the input reports are routed (`js/app/input-router.js`), feed the detector with the report time only when a controller is connected
   and nothing is running (`ops.busy`, flash, wizard, range), as `feedLandings` does, and `push`
   every landing. While something runs, `reset()` the detector.
3. Call the advisor's `reset()` in `setUnsaved(true)` (every commit changes the frame), `adopt`,
   `teardown` and after a Restart.
4. In `quickCalibrate` (`js/app/quick-flow.js`), before `beginOp`, read `status('left')` and `status('right')`.
   - Shadow: store them in the local event only. No text, no behavior.
   - Visible step: when a stick says `collect`, one line in the Quick modal: "Flick the left stick
     and let it go". The Calibrate button stays enabled. `ready` and `abstain` say nothing.
5. `ready` never skips a check. The 15% radius, the centered hold before every `calibBegin`, the 12
   samples and the verification all run as they do now.

## Staged rollout

| Step | What | Go on if |
|---|---|---|
| 0. Hardware | One spare controller, alternating ordinary Quick and the rule, 10 cycles each, 20 releases after every cycle. In half of the cycles also record 20 releases *before* | The cloud moves by the measured correction within 1 LSB. This tests assumption 1 |
| 1. Shadow | Advisor on, local event only. Replay the rule on diagnostic reports, which hold releases from before a Quick too | No effect on Quick; `ready` reached in at least 80% of cases |
| 2. More data | The same test on visits after 19 December. The paired difference has SD 1.96 LSB, so detecting 0.4 LSB with 80% power takes about 190 sticks with 11 or more releases: roughly 14 weeks at the current rate | Interval below 0 |
| 3. Hint | The line in the Quick modal, with a telemetry build bump | More releases within one step, and no drop in completed Quicks |

Shadow events stay in the browser, so step 1 tells us only about browsers we can inspect and reports
that people choose to send. The confirmation has to come from steps 0 and 2.

## Verdict

- **Choice rule: hardware check and local shadow, not a release.** Small expected benefit, not yet
  confirmed.
- **Neural networks: not worth it on this data.**
- **Learned routing and stopping: not worth it.** The current rules hold up.
- **Deadzone advice: needs data.**

No fitted weights exist in the repo. The rule has three constants, chosen on DEV, and no trained
parameters.
