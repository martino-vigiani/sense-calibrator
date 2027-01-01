# Raw traces: specification

**Status: page side built, tested with a simulated controller only.** Nothing here has run on a real controller ([H-T1 to H-T4](#12-acceptance-checks)). A fourth upload channel: every input report the controller sends during a calibration run, losslessly, with markers for each HID command and phase. The maintainer has decided to collect everything at full precision. This document says how.

"Must" marks what an implementation is checked against ([Acceptance checks](#12-acceptance-checks)). Open choices are in [Decisions](#11-decisions-for-the-maintainer); each has a default. D1 is decided.

How sure each statement is:

- **C**: confirmed by code in this repository that already relies on it.
- **P**: known only from public documentation of the DualSense report (the Linux `hid-playstation` driver and community protocol notes), written here from memory and **not confirmed on our hardware**.
- **M**: measured, as aggregates, on shared telemetry. "Recent" is 4–31 Dec 2026 (28 days).
- **S**: computed on synthetic reports, because no real full report has ever been recorded.
- **A**: assumption.

## 1. Scope and limits

- A trace covers one Quick, Guided or Range run, including runs that were blocked, refused, stopped or cut off by a disconnection.
- No new HID command. No change to the timing, order or number of existing ones. The recorder only copies reports that already arrive.
- Recording must never break a calibration. Any exception inside the recorder switches it off for the page load and is otherwise ignored.
- No serial number, MAC, device key, controller colour, firmware build date, free text, error message, user agent or clock time.
- v1 and the v2 event contract do not change.

## 2. What is in a report

Over USB the page receives input report `0x01`. Offsets below are into `event.data`, which excludes the report ID. The public layout is 63 bytes (**P**). The code only requires at least 4 bytes for the sticks and 53 for the battery, so the real length is **not confirmed**: the recorder stores the length it sees.

**Only five bytes are confirmed by this code: 0–3 and 52.** Nothing in `js/` reads the motion sensors, triggers, buttons, touchpad, counter or timestamps. All 63 bytes are stored exactly as they arrive, so an error in the P rows costs nothing: the meaning can be corrected later, the data cannot be lost.

Questions: **1** shift while a session is open, **2** predicting a bad Quick, **3** hand contact, **4** Guided failures, **5** blocked Quick starts, **6** worn or recalibratable.

| Offset | Size | Encoding | Content | Source | Serves |
|---|---|---|---|---|---|
| 0 | 1 | u8, nominal center 127.5 | Left X | C | all |
| 1 | 1 | u8 | Left Y | C | all |
| 2 | 1 | u8 | Right X | C | all |
| 3 | 1 | u8 | Right Y | C | all |
| 4 | 1 | u8, 0 = released | L2 position | P | 3 |
| 5 | 1 | u8 | R2 position | P | 3 |
| 6 | 1 | u8, wraps | Report counter | P | 5, missed reports |
| 7 | 1 | bits 0–3 d-pad (8 = released), 4–7 square, cross, circle, triangle | Buttons | P | 3 |
| 8 | 1 | bits L1, R1, L2, R2, Create, Options, L3, R3 | Buttons. L3/R3 are direct evidence of a thumb on a stick | P | 3, 4 |
| 9 | 1 | bits PS, touchpad click, mute; the others unknown or for the Edge | Buttons | P | 3 |
| 10 | 1 | unknown | Kept as is | P | – |
| 11–14 | 4 | u32 LE | Counter of unknown meaning | P | 5 |
| 15–20 | 6 | 3 × i16 LE | Gyroscope, uncalibrated. Axis order to be confirmed | P | 1, 3, 4, 5 |
| 21–26 | 6 | 3 × i16 LE | Accelerometer, uncalibrated | P | 1, 3, 4, 5 |
| 27–30 | 4 | u32 LE, 1/3 µs steps, wraps in about 24 min | Motion sensor timestamp | P | 1, 5 |
| 31 | 1 | i8 | Temperature (the Linux driver calls it reserved) | P | 6 |
| 32–35 | 4 | bit 7 = no contact, 7-bit contact ID, 12-bit X, 12-bit Y | Touchpad contact 1 | P | 3 |
| 36–39 | 4 | same | Touchpad contact 2 | P | 3 |
| 40 | 1 | u8 | Touchpad timestamp | P | 3 |
| 41–42 | 2 | 4-bit fields | Right and left adaptive trigger state | P | – |
| 43–46 | 4 | u32 LE | Host timestamp, echoed from output reports | P | – |
| 47 | 1 | 4-bit fields | Active trigger effects | P | – |
| 48–51 | 4 | u32 LE | Device timestamp | P | 1, 5 |
| 52 | 1 | low 4 bits level, high 4 bits charging state | Battery | C | 5, 6 |
| 53 | 1 | bits | Headphones, microphone, mute, USB data and power | P | 5 |
| 54 | 1 | bits | More status, partly unknown | P | – |
| 55–62 | 8 | bytes | Described as an authentication code (AES-CMAC) that changes with every report | P | none known |

Two limits of the data itself:

- The stick bytes have 8 bits. At rest most axes show one or two values, so 250 readings a second carry little more than one about a slow drift. Recording more does not add resolution.
- The motion sensors and the timestamps change in every report. They are where the new information is, and most of the size.

### Does any byte identify a person or a controller?

- **In the public layout, no byte holds the serial number or the MAC address.** In this code the serial comes from feature report `0x81`, and board, firmware and build date from `0x20`. Public notes put the MAC in feature report `0x09`, which the page never reads. None of these enters a trace.
- **Not verified on hardware.** The unknown bytes (10, 11–14, 41–42, 47, 54, 55–62) have never been looked at on a real controller. Check H-T1 in section 12 must pass before release.
- **Bytes 55–62**: if they are an authentication code, they are not an identifier anyone can read. Whether someone holding Sony's keys could tie them to a controller is unknown. They are random-looking, cannot be compressed and take about 40% of the upload (S). See D3.
- **Counters and timestamps (11–14, 27–30, 48–51)** appear to run from power-on. They are not identities, but two visits made without turning the controller off can be recognised as consecutive.
- **Bytes 43–46** repeat a value sent by the host. The page never sends output reports, so they should stay constant. Other software using the same controller could in theory put a time there. See D7.

Feature report contents must never be copied into a trace, except the 4-byte status word of `0x83`. In particular the recorder must not listen to the `DS5` logger: it prints the reply that contains the serial.

## 3. When it records

| State | Meaning |
|---|---|
| Off | Sharing is off, storage is unavailable, no controller, the recorder failed, or the server closed the channel |
| Ready | The last 10 s of reports are kept in a ring buffer in memory, overwritten continuously |
| Recording | A run is active |
| Tail | The run has ended, post-roll in progress |
| Waiting | The trace is complete, in memory, waiting for the notice, for encoding or for its turn |

While the sharing notice is open the recorder works in memory and nothing leaves, like the v2 queue. **Don't share** discards the ring, the active trace and everything waiting.

**Start of a run**: right after `ops.beginOp()` in `quickCalibrate`, in `wizardNext` (each press of Start is its own trace, including those that send nothing) and in `startRange`.

**Pre-roll: 10 s.** It shows the stick in the calibrated frame before any command, the hand putting the controller down, and often the end of the automatic drift test. Question 1 needs at least 2–4 s of undisturbed rest before `calibBegin`; question 5 needs what happened before the click.

**Post-roll: 10 s** of report time after the run ends. It normally contains the drift test that starts by itself after Quick, and the sticks' behaviour after the last commit. For a complete Range, the verification lap is recorded too, until 10 s after the lap ends or 60 s after `rangeEnd`, whichever comes first.

The tail ends early when a new run starts, the controller disconnects or the page is hidden. A page timer of 12 s only closes a tail that receives no reports; it never measures anything.

**Page hidden**: the ring is emptied and stays empty until the page is visible again, because the controller may be in use elsewhere. A run in progress keeps recording.

**Overlap**: when two runs are less than 20 s apart, the same report can be in both traces. `ordinal0` (section 6) makes that exact: readers must remove duplicates before counting.

Free-rest and release windows outside runs are **not** part of this channel: see D2.

## 4. Phase markers

A marker is 16 bytes, little endian:

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | `i`: reports recorded in this trace before the marker (0 = before the first) |
| 4 | i32 | `t`: `performance.now()` at the marker, in µs from the trace's zero |
| 8 | u8 | `code` |
| 9 | u8 | `a` |
| 10 | u16 | `b` |
| 12 | u32 | `v` |

The trace's zero is the event time of its first report. Unused fields are 0. Order of arrival is kept. At most 4,096 markers per part; beyond that they are counted and dropped.

### Commands

They come from one optional observer in `DS5.request()`, called synchronously: before `sendFeature`, after it resolves, and after the reply or the failure. The observer must not return a promise or be awaited, and a throw inside it must be swallowed. Commands sent by the repair inside `calibBegin` then appear without special handling.

| Code | Name | `a` | `b` | `v` |
|---|---|---|---|---|
| 0x10 | `HID_SEND` | command | sequence number in this trace | 0 |
| 0x11 | `HID_SENT` | command | same number | 0 |
| 0x12 | `HID_REPLY` | command | same number | `0x83` status word, big-endian value as in `calibCommand`; 0 for other commands |
| 0x13 | `HID_FAIL` | command | same number | 1 timeout, 2 send failed, 3 receive failed, 4 reply truncated or not matching, 5 refused because poisoned |

Commands: 1 center begin, 2 center sample, 3 center end, 4 range begin, 5 range end, 6 NVS status, 7 NVS unlock, 8 NVS lock, 9 restart. Any other request, the serial number included, must produce no marker. A reply with a refusal word is a `HID_REPLY`: the word says it was refused.

For question 1, a shift caused by the session starts between `HID_SEND` and `HID_REPLY` of command 1 and ends around command 3. Both ends are in the trace.

### Phases

| Code | Name | When | `a`, `b`, `v` |
|---|---|---|---|
| 0x01 | `RUN_START` | after `beginOp` | `a`: 1 Quick, 2 Guided, 3 Range |
| 0x02 | `RUN_END` | the run has its result | 0 |
| 0x03 | `COMMITTED` | the page learns that RAM changed | 0 |
| 0x04 | `SESSION_LEFT_OPEN` | the power-cycle lock is marked | 0 |
| 0x20 | `Q_SETTLE` | first hold starts | 0 |
| 0x21 | `Q_BASELINE` | 1 s baseline starts | 0 |
| 0x22 | `Q_BASELINE_END` | baseline ends | `a`: 1 usable, 0 rejected |
| 0x23 | `Q_HOLD` | hold before a pass or a second verification starts | `a`: pass |
| 0x24 | `Q_HOLD_END` | that hold ends | `a`: pass, `b`: 1 passed, 0 not |
| 0x25 | `Q_REFERENCE` | in-session reference taken | `a`: pass |
| 0x26 | `Q_GATE_TIMEOUT` | a sample wait expired | `a`: pass, `b`: gate × 1000 |
| 0x27 | `Q_STALL` | stall prompt shown | `a`: pass |
| 0x28 | `Q_VERIFY` | verification starts | `a`: pass, `b`: attempt |
| 0x29 | `Q_VERIFY_END` | verification ends | `a`: pass, `b`: attempt, `v`: 1 accepted, 0 not |
| 0x40 | `G_SETTLE` | hold after Start | 0 |
| 0x41 | `G_BASELINE` | start measurement | 0 |
| 0x42 | `G_BASELINE_END` | it ends | `a`: 1 accepted, 0 rejected |
| 0x43 | `G_WAIT` | Continue pressed: reference or sample wait starts | `a`: step 0–4 |
| 0x44 | `G_WAIT_END` | that wait ends | `a`: step, `b`: 0 accepted, 1 corner not reached, 2 moving, 3 far from the reference, 4 no data |
| 0x45 | `G_CORNER` | a corner is shown | `a`: step 1–4 |
| 0x46 | `G_ESCAPE` | looser check confirmed | `a`: step |
| 0x47 | `G_STOP` | Stop confirmed | `a`: step |
| 0x48 | `G_VERIFY` | final measurement starts | 0 |
| 0x49 | `G_VERIFY_END` | it ends | `a`: 1 stable, 0 not |
| 0x60 | `R_CAN_FINISH` | Done or Finish anyway first enabled | `a`: 1 complete, 2 anyway |
| 0x61 | `R_FINISH` | the person finishes | `a`: 1 complete, 2 anyway |
| 0x62 | `R_CHECK` | verification lap starts | 0 |
| 0x63 | `R_CHECK_END` | it ends | `a`: 1 measured, 0 skipped |
| 0x70 | `DRIFT_START` | a drift test starts | `a`: 1 automatic |
| 0x71 | `DRIFT_END` | it ends | `a`: 1 stable, 0 unstable |
| 0x72 | `PAGE_HIDDEN` | visibility changes | `a`: 1 hidden, 0 visible |
| 0x73 | `POISONED` | a timeout closed the connection to commands | 0 |
| 0x74 | `DISCONNECT` | the controller is gone | 0 |

`runQuick` gets an optional `onMark(code, a, b, v)` dependency, called synchronously, for the 0x20 group. Do not add phases to `onProgress`: the page and the tests read those. New codes may be added later; a reader must accept codes it does not know, and the server must accept any `code`.

Thresholds are not stored. `app` identifies the release, and the algorithm can be replayed on the reports.

## 5. Result labels

The header carries the **same v2 event object** that the page built for the run (`event`), so there is one set of labels, already validated. It holds the outcome, before and after, passes, verification, Guided step, Range completion, `committed` and `needsPowerCycle`.

Three cases need more than the v2 event:

- **Guided starts that sent nothing** have no v2 event. `event` is `null` and `notStarted` is one of `moving`, `no-data`, `noisy`, `already-centered`, `quick-zone`, `far-start`.
- **Blocked Quick starts** have an event without the reason. `preflight` carries what `runQuick` already returns: `stage`, `reason`, `side`, `offset`.
- **No result**: an orphan loop after an unplug can take several seconds to notice. A closed trace waits up to 30 s for its event, then leaves with `event: null`. Past the 60-events cap there is no event to wait for, and it leaves at once. The wait holds memory only, inside the recorder's limits (section 3).

Whether the calibration was written to memory comes from joining the v2 `save` event on `sid` and `ref`.

The labels describe the page's verdict. They do **not** say whether a thumb was on the stick or whether the sensor is worn. No field in this channel does (see section 10).

## 6. Binary layout

### Limits that shape it

- Trace: at most 225,000 reports (15 min at 250 Hz). In all data, 99% of Guided runs last under 611 s (M). Past the cap, recording stops, `capped` is true, markers and the result are still added.
- Part: a trace is cut into consecutive parts of at most **12,000 reports** (48 s). Each part is one request and can be decoded alone. Even with no compression a part stays under 1,000,000 bytes, so no run is ever lost to a body limit.

### One part

All integers are little endian.

| Offset | Size | Field |
|---|---|---|
| 0 | 4 | Magic `53 43 52 54` ("SCRT") |
| 4 | 1 | Container version: 1 |
| 5 | 1 | Method: 0 stored, 1 gzip |
| 6 | 2 | `H`, header length, 2–16,384 |
| 8 | 4 | `U`, payload length before compression |
| 12 | 4 | `Z`, payload length as sent |
| 16 | 4 | CRC-32 (IEEE, as in zlib) of the uncompressed payload |
| 20 | `H` | Header: UTF-8 JSON, one object |
| 20+`H` | `Z` | Payload |

The body length must equal `20 + H + Z`. With method 0, `Z = U`.

### Uncompressed payload

`n` = reports in the part, `L` = `rowLen`, `m` = markers. Sections follow each other without padding.

1. **Reports, `n × L` bytes, by column.** For each byte offset `c` from 0 to `L−1`, `n` bytes: the first is the byte of the part's first report, each following one is `(value − previous value) mod 256`. No knowledge of the fields is needed, and it is exactly reversible. Full-width deltas on 16- and 32-bit fields saved 0–12% more on synthetic data (S): not worth depending on unconfirmed offsets.
2. **Event time, `4n` bytes.** `T[k]` is the report's `event.timeStamp` in µs from the trace's zero, rounded, i32. `D[0] = T[0]`, then `D[k] = T[k] − T[k−1]` (i32, may be zero or negative). Stored as four planes of `n` bytes: all lowest bytes, then the next ones, up to the highest.
3. **Handling delay, `4n` bytes.** `performance.now()` in the handler minus the event time, µs, i32, in the same four planes, without deltas. It separates a pause of the controller from a pause of the page.
4. **Markers, `16m` bytes**, in order. A marker belongs to the part that contains report `i`; one placed after the last report goes in the last part. `i` stays relative to the whole trace.
5. **Irregular reports.** For each: u32 `i`, i32 `t`, u8 report ID, u8 length, u16 zero, then the bytes. Used for a report ID other than `0x01` or a length different from `rowLen`. At most 32 per part and 128 bytes each; the rest are counted.

`U = n(L + 8) + 16m + irregular bytes`. `rowLen` is the length of the first `0x01` report of the trace and must be 1–64; a longer one makes every report irregular.

Example of section 1 with `L = 2` and reports `[10, 20]`, `[11, 19]`, `[11, 21]`: `0A 01 00 14 FF 02`.
Example of section 2 with times 0, 4000, 8000: `00 A0 A0 00 0F 0F 00 00 00 00 00 00`.

If `event.timeStamp` fails the check that `publishSticks` already applies, use the handler time, a delay of 0, and count it in `badTimes`.

### Header

Strict JSON, validated in the page and on the server with the existing JSON Schema subset. Unknown fields are rejected. All fields are required; "null" means allowed to be null.

| Field | Type | Meaning |
|---|---|---|
| `v` | 1 | Header version |
| `scope` | integer ≥ 6 | Description the person accepted |
| `sid` | 8 hex | The v2 visit code |
| `app` | integer | `TELEMETRY_APP_BUILD` |
| `board`, `fw` | v2 enum / integer, null | As in v2 |
| `kind` | `quick`, `guided`, `range` | |
| `start` | `normal`, `forced`, `recovery`, null | Quick only |
| `trace` | 0–255 | Trace number in the visit |
| `part`, `parts` | 0–18, 1–19 | |
| `reports`, `reportsTotal` | integers | In this part, in the trace |
| `rowLen` | 1–64 | 1 when the trace has no regular report |
| `ordinal0` | integer | Regular reports received since the page opened, before this part's first one |
| `pre` | integer | Regular reports before `RUN_START` in the trace |
| `markers`, `irregular` | integers | In this part |
| `markersDropped`, `irregularDropped`, `badTimes` | integers | In the trace |
| `end` | `complete`, `new-run`, `disconnect`, `hidden`, `no-reports` | How the tail ended |
| `capped` | boolean | |
| `skipped` | 0–255 | Runs of this visit not recorded or dropped so far because of a cap |
| `event` | v2 event, null | Must pass the v2 validator; its `sid`, `type`, `board` and `fw` must equal the header's |
| `notStarted` | enum, null | Section 5 |
| `preflight` | object, null | `stage`: settle, baseline, hold; `reason`: no-input, gaps, moving, off-center, settled, unknown; `side`: left, right, null; `offset`: 0–200, null |

The contract lives in `ops/calib-telemetry/contract/` (`traces-v1.schema.json` and `traces-v1.fixtures.json`, with binary parts in base64), with byte-identical copies and pinned hashes as for the other two. `build-traces-fixtures.mjs` writes the fixtures with an encoder of its own, so they also check the page's.

### Settled while building

What the sections above left open, agreed between page and server:

- **Regular and irregular reports.** `reports`, `reportsTotal`, `pre`, `ordinal0` and every `i` count regular reports only (ID `0x01`, `rowLen` bytes). Row `k` of a part has ordinal `ordinal0 + k`. Irregular reports have no ordinal, so dropping one shifts nothing.
- **Rules between fields**, refused with 400 by both sides: `part < parts`; `parts = max(1, ceil(reportsTotal / 12000))`; every part but the last has 12,000 reports; `pre ≤ reportsTotal`; `start` is not null exactly for Quick; `notStarted` needs a Guided with `event: null`; `preflight` needs a Quick; the embedded event is valid and has the header's `sid`, kind, `board` and `fw`. `event.app` is not compared.
- **Gzip**: exactly one member, no optional header fields, ending where the body ends.
- **Irregular entries** have at most 128 bytes and a zero `u16`; the payload must end exactly after the last one. The values of `i`, `t` and `code` in markers and irregular entries are not checked by the server.

Choices made while building the page:

- **Parts are encoded one at a time, right before sending**, so encoded data never piles up: the 10 MB limit on encoded data waiting can't be reached. Raw traces count against the 32 MB memory limit until sent.
- **A part that fails for good drops the rest of its trace.** The parts already sent stay valid on their own.
- `DRIFT_END` has `b` = 1 when the test ended without a measurement.
- The command observer also sees the restart command (`a` = 9), which doesn't go through `request()`.
- **Sharing turned off in another tab** counts here at once, through the `storage` event: everything held is discarded (v1, v2 and traces), even if sharing is already on again when the event arrives. The listener writes nothing and never answers an open notice. The queue also treats any "off" it reads, or a consent it can't read, as a revocation.
- **Export, localhost only** (D4): `__senseTraceKeep()` in the console records even with sharing off and uploads nothing; `__senseTraceSave()` downloads the last 20 traces. The file is a sequence of a `u32` length and a part, for every part. Neither function exists on the public site.

### Missed reports

Nothing is filled in or reordered. A gap is visible in the event time, the handling delay and, if byte 6 is confirmed, the counter. Reports with the same timestamp are kept as they are.

### Compression

`CompressionStream('gzip')`, level chosen by the browser. Per public documentation every browser that has WebHID also has it (Chromium 89 against 80; P). If it is missing or fails, send method 0: same bytes, larger body, same limits. Never reduce precision instead.

Encoding runs after the tail, never while `ops.busy`. It works in slices with a yield between them, and pauses if a run starts. On the development Mac a full part took about 7 ms to lay out and 22 ms to compress (S), so slices are needed: one column at a time, and input to the stream in pieces of at most 32 KB.

## 7. Size

No real report has been recorded, so these are **synthetic estimates**: gzip level 6 on generated reports with realistic timing and three levels of sensor noise. Replace them after the first real captures.

| | Mean recorded time | Reports | Uncompressed | Compressed |
|---|---|---|---|---|
| Quick | 30 s (run 9.9 + 20) | 7,500 | 0.53 MB | 0.13–0.16 MB |
| Guided | 123 s (103 + 20) | 30,800 | 2.2 MB | 0.54–0.64 MB |
| Range | 73 s (38 + 15 for the lap, assumed, + 20) | 18,300 | 1.3 MB | 0.41–0.47 MB |

About 18–25 bytes per report, 8 of them the unexplained last bytes.

Recent volume is 43.6 Quick, 13.6 Guided and 8.0 Range a day (M; close to the 43, 15 and 8 given for this work). That is about 890,000 reports a day.

| Share of current sharers who accept | Per day | Per 30 days | Per year |
|---|---|---|---|
| 100% | 16–20 MB | 0.5–0.6 GB | 6–7 GB |
| 60% | 10–12 MB | 0.3–0.35 GB | 3.6–4.3 GB |
| 30% | 5–6 MB | 0.15–0.18 GB | 1.8–2.1 GB |

Without any compression: 63 MB a day, 1.9 GB a month. Guided starts that send nothing are not in today's telemetry, so their number is unknown and not included. The busiest recent day had 2.2 times the average calibration time.

## 8. Upload, limits and storage

### In the page

- Order: finish the tail, wait for the result, encode, upload. One part at a time, in order, and no new work while `ops.busy`. A request already in flight may continue.
- **Right before each part's `fetch`**, and before encoding, check sharing on, scope accepted, notice closed and the revocation epoch unchanged, with the same rules as `sendV2`. Turning sharing off also aborts the request in flight.
- `POST https://subralabs.com/api/calib/v2/traces`, `Content-Type: application/octet-stream`, no credentials, 60 s timeout. Not `keepalive`: browsers cap it at 64 KB in total.
- One retry, after at least 30 s, for a network error or a 5xx other than 507. On 429 or 507 stop sending traces for this visit. On 404 or 410 turn the recorder off for this visit.
- A failed upload shows nothing to the person and changes nothing else.
- Everything stays in memory. What has not been sent when the page closes is lost.

Losing traces on page close matters for question 4: a person who gives up on Guided may just close the tab. The v2 event is still sent, so the loss can be measured by comparing `guided` events with traces. See D6.

### What is dropped first

Whole later traces, never precision. When a limit is reached, the next run is not recorded and `skipped` grows.

| Limit in the page | Value |
|---|---|
| Reports in memory, active and waiting | 32 MB |
| Encoded parts waiting | 10 MB |
| Traces per visit | 40 (the largest visit so far had 35 runs, M) |
| Uploaded per visit | 10 MB |

### On the server

| Limit | Value | Answer |
|---|---|---|
| Body | 1,000,000 bytes, checked while reading | 413 |
| Per IP | 20 parts a minute, 80 parts and 15 MB a day | 429 |
| All senders | 100 MB a day | 507 with `Retry-After` |
| Folder | 12 GB, warning at 80% | 507 |

100 MB a day is about twice the busiest day expected. At that rate the folder takes at least 120 days to fill. IP addresses stay in memory for the limits only, in a bucket of their own, as for the other endpoints. Free disk space, and the proxy's body limit for this path (1 MB by default), must be checked at deployment.

Order of checks: origin, content type, daily quota, per-IP quota, body size, prefix, header schema, embedded event, decompression with output capped at the declared `U` (itself at most 960,000), exact length, CRC. Any failure is a 400 and nothing is stored. Success is 204.

**Storage**: one append-only file per UTC day, `traces/YYYY-MM-DD.sctp`, mode 600 in a folder 700. Each record is u32 LE length, then the part's bytes unchanged. The day is only in the file name. One file per part would keep the time of receipt in the file system's metadata; a daily file keeps only the order within the day and the time of the last write. A torn last record is skipped by the reader thanks to the length and the CRC.

**Retention: 365 days** from the day of receipt, by deleting daily files at start-up and once a day. Section 10 shows why 180 days would end before several questions can be answered. Local copies follow the same rule: the pull script must delete what the server has deleted. Traces are private data: only under `data/`, never committed, not even as examples. Fixtures are synthetic.

The Express service is the specification and the Rust port runs in production: both get the endpoint, and the parity bench covers it. Publish the server first.

## 9. Privacy

### What linking means

Traces carry the v2 `sid`, and the v2 event itself. This is needed: without it a trace could not be joined to what came after it (saving, resting noise, releases). The code is random, lives in memory and changes at each page load.

Consequences to state openly:

- A trace belongs to a visit whose other events we also have.
- **A complete Quick also goes to v1 with the time of day.** Its before and after values are the same as in the v2 event, so a trace of such a run can be matched to a clock time. The trace has no time in it, but "no clock time" is not true of the whole set.
- The web server's log has IP address and time of each upload for 14 days. With few uploads a day, whoever reads both could connect an address to a trace by order. The log must never be used for that.

### Recognising a controller

Real, not only theoretical. The report carries uncalibrated motion data, and each sensor has its own offset. What could be combined, all **A** until measured:

| Signal | Rough information |
|---|---|
| Gyroscope offset at rest, 3 axes, blurred by temperature | 8–12 bits |
| Accelerometer offset and scale; needs several positions | 2–4 bits |
| Speed of the controller's clock against the computer's, over a minute | 2–4 bits |
| Board and firmware | 3–4 bits |
| Stick and trigger rest positions; change with calibration | 1–3 bits |

Around 16–25 bits if independent, which they are not entirely. Today's sharers make about 142 visits a week, some 7,400 a year, or 13 bits. So **recognising the same controller in two visits of this data set is plausible**, and two visits without a power-off in between could be linked through the counters. Published work has shown the same for phone sensors.

What it is not: a trace contains no name, account, serial number or address. Recognising a controller says "the same controller came back", not whose it is. Someone would need a trace from a known controller to put a name to it.

The recordings also show a person's hands: how they hold, press and move for a few minutes. That is behaviour, and weakly personal. Buttons and touchpad could reveal what someone does with the controller in the 10 s before and after; the page must be visible for those seconds, which limits it. There is no sound, and no text.

**Rules**: do not use traces to recognise a person or a controller across visits (see D5); do not publish single traces or anything derived from one; do not call the recordings "anonymous" in any text.

### Consent

The mechanism can stay: `TELEMETRY_SCOPE` goes from 5 to 6, returning sharers see the notice again, and nothing leaves until **Keep sharing**. Only that button and the footer checkbox accept the scope, as today.

Notice (texts shortened at the maintainer's request, 1 January 2027; "the moments" and not "10 s" because a Range is recorded for up to a minute after it ends):

> Sharing sends your calibration results and **a full recording of the controller during each calibration**, plus the moments before and after. It's on by default; nothing is sent until you choose. [Details](PRIVACY.md)

Footer and Quick dialog: "Share calibration results and controller recordings", with a Details link in the footer. The Quick checkbox still does not accept the scope.

The list of signals, the 10 seconds before and after, the 12 months and the possible matching of two recordings are in `PRIVACY.md` only, once. The test that pinned the old list of v2 categories now pins this content.

**One choice covers everything, on by default** (decided by the maintainer on 1 January 2027, D1). There is no separate checkbox for recordings. What makes this acceptable stays fixed: nothing leaves until the person answers the notice, returning sharers included; the notice names the full recording plainly and links to the details; **Don't share** is as easy to find as before; turning sharing off discards what is waiting and aborts a request in flight. The known cost: people who refuse the recording also stop sending the results. Nobody has reviewed this as legal advice. In the page, one function (`traceConsent` in `js/app/traces.js`) decides whether traces are allowed.

### Sentences in PRIVACY.md that become false

| Today | Why | Replace with |
|---|---|---|
| "What is sent, if you share:" followed by two items | There is a third | Add **Controller recordings**: content, 10 s before and after, 12 months, not stored in the browser, matching possible |
| `quick`…: "No extra readings are taken for telemetry" | Reports are now kept for sharing | "No extra command is sent to the controller for telemetry" |
| `rest`: "The readings themselves never leave the browser." | A rest window can overlap a pre- or post-roll | "This event contains only the summary." |
| `landing`: "The individual readings never leave the browser." | Same | "This event contains only the stopping points." |
| "The code links the events of one visit" | It links recordings too | "…the events and recordings of one visit" |
| Diagnostic recording: "Nothing is sent while it records." | A trace can be sent meanwhile | "Nothing from this recording is sent while it records." |
| Report contents: "The raw readings (about 250 per second) never leave the browser" | False for sharers | "The report does not contain the raw readings" |
| "if you also share telemetry, a report can be matched to that visit's telemetry events" | Incomplete | Add "and recordings" |
| "The updated events are only sent after you choose **Keep sharing** again." | Incomplete | "The updated events and the recordings…" |

Still true, but to be read again: "The v2 events never contain…" (only about events), the IP paragraph, the log paragraph.

Also to change: the same statements in `README.md`; the four places in `index.html` that say "anonymous" (notice, footer, Quick dialog, FAQ text and its structured data) with their translations and generated language pages; "never raw reports" and "three separate channels" in the telemetry document; the server README; and the public API description and privacy page, which live in another repository.

## 10. How much data is enough

### Method

- **The unit is the visit.** Readings 4 ms apart repeat each other, samples in a run share one hand and one stick, and runs in a visit share the controller: the correlation of a miss between two Quicks of the same visit is 0.55 (M). Recent Quick runs are 1,220 in 444 visits, worth roughly 340 independent runs (design effect 3.6). So each visit counts once.
- Visits are not controllers: a controller that comes back counts twice. The real numbers are somewhat worse.
- **Usable share 85%** (A): lost to closed pages, failed uploads and caps.
- Weeks = visits needed ÷ (visits per week × 0.85 × acceptance).
- **Acceptance is relative to the people who share today**, because the volumes come from them. 100% means every current sharer accepts the new description, not every visitor. How many visitors refuse today is unknown. Earlier scope raises (1 and 12 Oct 2026) caused no visible collapse in daily visits, but they asked for much less.

### Recent weekly rates (M)

| Visits per week with | |
|---|---|
| any calibration run | 132 |
| a committed Quick | 96 |
| a Quick ending above 1.25% | 16 |
| a Quick ending with an axis 2 steps or more off | 16 |
| a Quick worse than the start, or at 15% or more | 6 |
| a Quick at 15% or more | 0.75 |
| a blocked Quick start (22% of runs) | 29 |
| a Guided from 15% or more that did not finish | 27 |
| … at step 0 or 1 | 24 |
| a Guided from 15% or more that finished | 11 |
| two or more committed Quicks, none within one step | 2.75 |

### Visits and weeks

| Question | Needed | Calculation | 100% | 60% | 30% |
|---|---|---|---|---|---|
| 1a. Does the reading step when the session opens? | 30 visits | If none of 30 shows it, it happens in under 10% (rule of three) | 1 | 1 | 2 |
| 1b. Same, on each common board | 30 per board | Slowest of the five common boards: 9.75 visits a week | 4 | 6 | 12 |
| 1c. Is the residual minus the shift? | 44 visits with a shift | Slope known to ±0.3; residual scatter and shift spread both 3 LSB; a shift in 30% of the 16 visits (all A) | 11 | 18 | 37 |
| 2a. Predict a Quick above 1.25% | 250 such visits | 150 to fit about 10 features, 100 to test: AUC 0.80 ± 0.05 against 500 good ones | 18 | 31 | 61 |
| 2b. Predict a harmful Quick | 250 | Same | 49 | 82 | 163 |
| 2c. Predict 15% or more | 100 | Test set only | 157 | 261 | 523 |
| 3. How often a hand is on the stick | 126 visits, **plus a labelled set** | Share of 30% ± 8 points, once a detector exists | 2 | 3 | 5 |
| 4. Why Guided fails at steps 0–1 | 150 failures | Any cause's share ± 8 points. 62 finished runs for comparison take about as long | 7 | 12 | 24 |
| 5. Why Quick is blocked | 150 blocked visits | Same | 6 | 10 | 21 |
| 6. Worn or recalibratable | 200 visits that keep missing | Only a stand-in for wear | 86 | 143 | 285 |

Reading it:

- **First answers in one to four weeks**, causes of Guided failures and blocked starts in one to three months, prediction in four months or more.
- 1c and 2 depend on the acceptance more than on anything we can build.
- 2c is out of reach. Treat those runs one by one.
- **Questions 3 and 6 cannot be answered by these traces alone**, whatever the volume, because nothing says what was true. They need a bench set (D4). For 3: about 150 free and 100 held windows, from at least 10 controllers and 8 people; 150 free windows without a false alarm put the false alarm rate under 2% (upper bound) only if the windows are close to independent. For 6: at least 30 sticks known to be worn and 30 known to be good, opened or replaced.

### A network with about one million parameters

Not on this data, and not soon.

- **From scratch, with labels**: an optimistic floor is 10,000 independent labelled runs, and 100,000 is more usual. At 96 visits a week the first takes 122 weeks at 100%, 204 at 60%, 407 at 30%. Only one visit in six holds a miss.
- **Pretraining on unlabelled readings** looks better than it is. A year gives about 325 million reports, but from some 5,800 usable visits. Cut into one-second pieces they are 1.3 million, heavily repeated. The network could learn sensor noise and hand movement. What it knows about sticks is limited by 8-bit values that hardly change at rest.
- Pretraining does not create labels. The final step is still trained and tested on the 16 misses a week.
- A reasonable first trial is at 3,000 visits (27, 45 or 89 weeks), with a small network of 10,000–50,000 parameters, tested once on later visits against a handful of hand-made features. The earlier networks on summaries did not beat simple rules ([new-algorithm.md](new-algorithm.md)). Go on only if the gain's interval excludes zero.
- Split by visit and by time, never by reading or by window: neighbouring windows in both sets would show a success that is not there.

## 11. Decisions for the maintainer

| | Question | Default in this specification | Recommendation |
|---|---|---|---|
| D1 | One choice for everything, or a separate one for recordings? | One, with the raised scope | **Decided, 1 Jan 2027 (maintainer)**: one single choice, on by default |
| D2 | Windows outside calibrations: one 10 s rest after connecting and up to four releases of 4 s per visit? About 26 s, 0.13 MB a visit, 15% more in total | Not collected | Decide after four weeks of traces. They help 3 and 6, but widen the recording beyond calibrations |
| D3 | Bytes 55–62: 40% of the size, no known use | Collected | Keep for the first month. If they look random on several controllers, ask again |
| D4 | A bench set with known truth (hand or no hand, worn or good) | Not planned | Do it: without it, questions 3 and 6 stay open. A localhost-only export of a trace is enough |
| D5 | Promise never to recognise a controller across visits? It also gives up splitting training and test data by controller | Promise it | Keep the promise, split by visit and time |
| D6 | Send finished parts of a long Guided while it waits for a click, so that closing the page loses less | No | Measure the loss first; reconsider above 20% of failed runs |
| D7 | Buttons, touchpad and the host timestamp: kept, though buttons and touchpad show what a person does and bytes 43–46 might hold a host time | Collected | Keep, if H-T2 shows a constant |
| D8 | Retention | 365 days, local copies included | 365. With 180, only 1, 4, 5 and the field part of 3 can be finished at 60% acceptance |

## 12. Acceptance checks

Before release, on real hardware (spare controller, no upload):

- **H-T1, identity.** Capture 60 s from at least two controllers, twice each, with a power-off between. Search each report for the serial number, as text and as binary digits, and for the MAC (read from the operating system, not through a new command), in both byte orders. Any run of bytes that is constant across power-offs and different between controllers blocks the release until explained. Delete the captures afterwards.
- **H-T2, layout.** Report length; byte 6 increases by one; timestamps advance as described; buttons, triggers, touchpad and motion bytes react; bytes 43–46 constant. Move confirmed rows from P to C.
- **H-T3, size.** Replace section 7 with real figures.
- **H-T4, timing.** A Quick, a Guided and a Range with the recorder on and off: same commands, no visible change.

Calibration safety:

1. With the virtual controller and its virtual clock, the log of commands (bytes, order, times) is identical with the recorder off, on, and throwing in every method, for success, stall, refusal, timeout, unplug and repair.
2. Golden simulator runs do not change. `npm test` and `npm run bench` pass.
3. The report handler's added time, measured in the real page: median under 20 µs, 99th percentile under 200 µs. Memory is taken in blocks, never per report.
4. Nothing is encoded while `ops.busy`. A run started during encoding pauses it. No slice blocks the page for more than 8 ms.

Recording:

5. Round trip: decoded reports, times and markers equal the originals bit for bit, for random reports, `rowLen` 4, 63 and 64, equal and backward times, irregular reports, 0 reports, 1, 12,000, 12,001 and the 225,000 cap.
6. Method 0 gives the same payload as method 1. The largest possible part is under 1,000,000 bytes.
7. Every way out of Quick, Guided and Range produces exactly one trace with the right `event`, `notStarted` or `preflight`: including blocked, already centered, quick-zone, far start, Stop, refusal, poisoned and disconnected.
8. Both frames are visible: reports exist before `HID_SEND` of a begin and after `HID_REPLY` of an end.
9. An orphan loop never writes into the next controller's trace.
10. Two close runs share reports, and `ordinal0` identifies them.

Privacy:

11. No trace contains the serial, device key, build date, colour or any `0x80`, `0x81` or `0x20` byte, checked with a fake controller that returns known values. There is no absolute time.
12. Notice open: nothing leaves. **Don't share**: nothing is encoded or sent later, even if sharing is turned on again. Turning sharing off between two parts stops the second and aborts one in flight. With sharing off there is no ring buffer.
13. A person who accepted scope 5 sees the notice again, and no trace, v1 or v2 upload leaves before the answer.
14. Hiding the page empties the ring.
15. The texts in section 9 are changed in the same release, translations and language pages included. `TELEMETRY_SCOPE` is 6 and `TELEMETRY_APP_BUILD` is raised.

Server:

16. Every limit in section 8 is refused with the right status in both services. A compressed body that expands past `U` stops at `U`. Fuzzed bodies never crash the service or store anything.
17. Stored bytes equal sent bytes. Files older than 365 days disappear; other files are untouched. No IP or time of receipt in the records or the service log.
18. An old page without traces and a new page with a server that answers 404 both calibrate normally.

Reading:

19. A local tool decodes a day, skips a torn record, rejoins parts by `sid`, `trace` and `part`, removes repeated parts and shared reports, and reports missing parts.
20. The first weekly check compares v2 events with traces by outcome. If failed runs lose clearly more traces than successful ones, the answers to question 4 are biased: say so next to any result.
