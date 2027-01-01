# ops/ml: offline experiments on the telemetry

Research code. Nothing here is loaded by the page. Results and the proposed wiring are in
[docs/new-algorithm.md](../../docs/new-algorithm.md) and, for rules against networks up to a million
parameters, [docs/model-comparison.md](../../docs/model-comparison.md).

| File | Question |
|---|---|
| `common.py` | Loading, split by visit and time, cluster bootstrap by visit |
| `landing_center.py` | B: which rest point should the 12 samples represent? Simple estimators, Kalman, two neural nets, the choice rule, the ceiling |
| `actions.py` | A: outcome of a Quick (A1), Quick or Guided (A2), one more pass or stop (A3) |
| `spread.py` | C: deadzone and stick play from the first releases |
| `model_comparison.py` | Rules, logistic regression, boosted trees and networks on five tasks; learning curves. `tasks.py` builds the rows, `nets.py` the networks |
| `traces/` | Benchmark for raw 250 Hz traces: adapter, synthetic traces, four models |
| `tests/test_ml.py` | No look-ahead in the inputs, network sizes, trace adapter |
| `synth.py` | Synthetic events in the v2 format, to run everything without telemetry |

```sh
python3 -m venv /some/scratch/venv && /some/scratch/venv/bin/pip install -r ops/ml/requirements.txt
export SENSE_EVENTS_V2=/path/to/data/telemetry/events-v2.jsonl   # read only
export SENSE_ML_OUT=/path/to/data/ml-YYYYMMDD                    # gitignored
python ops/ml/landing_center.py dev    # cross-validation, visits before 2026-12-01
python ops/ml/landing_center.py test   # final test, opens once per experiment
```

The comparison with networks uses a later split: DEV up to 2026-12-19, TEST from 2026-12-20, opened on
1 January 2027. Its plan is in the document.

```sh
python ops/ml/model_comparison.py select|curves|dev   # DEV only; the large networks take most of the time
python ops/ml/model_comparison.py test                # refuses a second opening
SENSE_DIAG_DIR=... python ops/ml/model_comparison.py reports   # counts from the diagnostic reports
python ops/ml/traces/trace_bench.py synthetic 1200    # SYNTHETIC: proves that the harness works
python ops/ml/traces/trace_bench.py DIR               # labelled real traces
python ops/ml/tests/test_ml.py                        # no telemetry needed
```

For real traces, `load_export(DIR)` reads the folder written by
`node ops/calib-telemetry/traces-report-cli.mjs --export DIR`, one `Trace` per Quick pass, without
labels. For another source, turn decoded reports and markers into a `Trace` with `from_reports()` in
`traces/trace_format.py`. The binary is decoded elsewhere. `load_dir` reads any format with a function registered under
`@decoder(magic)`; today that is only the provisional npz of the synthetic traces.

Never commit telemetry, anything derived from single events, or weights fitted on it.

## Plan of the first study, frozen before opening its test set

Written and committed after the work on DEV and before the first `test` run. Every model and
constant is the one in the code at that commit; models are refitted on all of DEV.
(The overall outcome counts for the whole file, December included, were printed once while checking
the data format. No model or rule was chosen from them.)

- **B, primary:** after K=4 releases, mean distance (LSB) of the later releases from the centre
  estimated by the `median`, minus the same for `zero` (what Quick did). Wins if the 95% interval is
  below 0. The equivariant net wins only if its interval against `median` is below 0.
- **B, rule:** first=3, tol=1 LSB, cap=8. The rule is worth a shadow run if B primary wins and its
  point estimate on the test is below 0.
- **A1:** a learned model wins if its log-loss difference from `offset x last Quick failed` has an
  interval below 0. **A2:** a router wins if its value minus always-Quick has an interval above 0.
  **A3:** a stop rule wins if the mean points lost on the final result have an interval below 0.
- **C:** `a + b x max of 4` wins against one deadzone for all if the pinball difference has an
  interval below 0 and coverage is within 0.85–0.95. A learned quantile model must beat that formula.
