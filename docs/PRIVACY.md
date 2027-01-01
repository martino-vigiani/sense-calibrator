# Privacy details

## Telemetry & privacy

The tool has no account, ads or third-party analytics.

Calibration events are kept in your browser under `sense-calib-sessions`, with a limit of 200 entries. This local history is stored whether network sharing is enabled or not.

Nothing is uploaded until you choose **Keep sharing** in the notice. Sharing is on by default: the notice holds everything until you answer, and **Don't share** discards what was waiting and turns sharing off. You can change it later with the checkbox in the footer or in the Quick calibration dialog.

What is sent, if you share:

- **Complete Quick calibration** (endpoint v1, unchanged): timestamp, board revision, firmware version, before and after offset and noise, pass measurements and stability settings.
- **Typed events** (endpoint v2, `https://subralabs.com/api/calib/v2/events`), one small JSON object each:
  - `quick`, `guided`, `range`: one per calibration that ran (a Guided start that sent nothing is not one): its outcome class (for Quick: centered, within one step, worse than start, 15% or more, already centered, stopped because a stick moved or stalled, disconnected…), whether the controller's calibration may have changed, the per-stick before and after offset rounded to 0.01%, the result of each pass, the corner step reached or the range coverage, and the duration in whole seconds. Quick and Guided also send the signed left/right and up/down resting offset before and after; Quick sends it after each pass. These are per-axis medians, rounded to half an 8-bit stick step (1 step = 0.784% per axis), capped at ±64 steps; an unavailable measurement is `null`. Quick also includes up to two existing verification attempts per pass: offset, noise, stable fraction, the stability rule that passed, whether the retry hold passed, and whether the reading was accepted. Range includes each stick's reverse-turn progress and a fixed list of missing completion checks. Missing diagnostics from older pages remain unknown. No extra command is sent to the controller for telemetry;
  - `flash`: each Write to memory attempt, its result class (ok, not confirmed, memory state unknown, unlock or lock failed, other error) and the memory status read back;
  - `save`: how each calibration that was not yet saved ended (saved, controller disconnected, page closed), whether Write was locked and why (a fixed list of reasons, such as "15% or more" or "range incomplete"), how many times the Write dialog was opened (from the save block or from the reminder bar) or cancelled, whether the save block was ever on screen, and how long it took in whole seconds;
  - `rest`: a summary of 30 seconds of stick readings taken while the page is visible, no calibration or dialog is open and nobody moves the sticks, at most 8 per visit: report count and intervals, and per stick the distance from its resting point (median, 95th percentile, maximum), the spread per axis, how often it jumps 1, 2 or 4 steps, and the resting offset. Since 13 October 2026 it also says how long ago the last Quick or Guided calibration of the visit was (rounded to 10 seconds, at most one hour, `null` if there was none), which kinds of operation came after it (Range, Write, reconnecting the controller, a restart or confirmed power-off; each kind once, in order) and how many times a stick was let go since. This event contains only the summary.
  - `landing`: where each stick stopped after you pushed it at least 25% and let go, since the last calibration of the visit (or since the page opened, if there was none): per stick the number of releases, the median stopping point and how much the stopping points vary, and the last 20 stopping points, each as a signed left/right and up/down position rounded to half a step with its time since the calibration rounded to 10 seconds. At most two per visit: after 20 releases following a calibration, and when you leave the page. It only counts releases while no calibration or Write is running, never during Guided or Range. This event contains only the stopping points.
  - Every event also carries the board revision (and firmware, except `save` and `rest`), the release date of the page, its order in the visit and a random code created when the page loads. The code links the events and recordings of one visit, is never stored, and a reload creates a new one.
- **Controller recordings** (`https://subralabs.com/api/calib/v2/traces`), one per Quick, Guided or Range calibration:
  - everything the controller reports over USB, about 250 times per second: sticks, triggers, buttons, touchpad, motion sensors, battery and its internal counters, with the timing of each report. It starts 10 seconds before and ends 10 seconds after; after a Range it can go on for up to a minute;
  - what the page was doing: the steps of the calibration, which commands it sent and whether they were answered, and the result event described above;
  - at most 10 MB per visit. Recordings are not stored in your browser. The server deletes them after 12 months;
  - no name, and the page never adds the serial number. Some bytes the controller sends are undocumented, and we haven't yet checked on a real controller that none of them identifies it. The server adds only the day. Two recordings from the same controller could still be matched, because motion sensors and sticks differ slightly from one controller to another. A recording of a complete Quick can be matched to its v1 record, which has a timestamp. Recordings are used to study and improve calibration, not to recognise a person or a controller.

The v2 events never contain the serial number, a device identifier (the controller key used for local locks is salted and stays in the page), anything you type, error messages or a client timestamp; the server adds only the day it received the event. Every field is a number, a yes/no or a value from a fixed list, and the page and the server both reject anything else. The exact contract is `ops/calib-telemetry/contract/events-v2.schema.json`, also published in the [OpenAPI document](https://subralabs.com/openapi.json).

Like any web request, the upload reaches the server with network metadata such as your IP address. The telemetry service keeps it in memory only for its rate limits and never writes it to the telemetry records.

The web server in front of the service (nginx on subralabs.com, behind Cloudflare) does keep an access log, as it does for every page of the site, telemetry requests included. For each request it records the IP address, the exact time, the requested path and the browser's user agent. These logs are kept to debug the server and protect it from abuse, never to analyse the telemetry. They are deleted after 14 days (the logs rotate daily and the last 14 are kept). Cloudflare, which proxies the site, processes the same request data under its own policy.

## Diagnostic recording

A diagnostic recording is for a stick that drifts again soon after a calibration. It is not telemetry: it starts by itself when you connect a controller, it is kept in memory in that tab only, and it starts over every 30 minutes. Nothing from this recording is sent while it records. After a result worth looking at (a calibration that didn't end centered, a Range or Guided that failed, or a stick that drifts off center again after a centered calibration), the page asks once per visit whether you want to send it; **Review and send** opens the same confirmation as the panel, and **No thanks** closes the question. **Stop recording** in the panel opened from the footer link turns it off for the rest of the visit.

A report contains:

- times in milliseconds from the start of the recording, never a date or time of day;
- connections and disconnections, with the board revision and firmware version, and the memory (NVS) status;
- each drift test result (offset, noise and signed position per stick); the start of each Quick, Guided, Range, Write and Restart, and their results as the same typed events described above (outcome, before and after per axis, whether the calibration was committed, whether a power cycle is needed), built with a fixed code `00000000` instead of the visit code and their own numbering. The calibration results are the same values that telemetry sends (offsets, positions per axis, durations, board and firmware), so if you also share telemetry, a report can be matched to that visit's telemetry events and recordings by comparing them;
- whether the calibration in the controller became unsaved or saved, and whether the page asked for a power cycle;
- each release: where the stick stopped (signed position per axis in 8-bit steps, 0.1 step), how far it had been pushed, and how long it took to settle;
- once per second, per stick, the median position and spread of that second's readings, and how many readings there were. The report does not contain the raw readings (about 250 per second);
- the thresholds used to detect releases, and how many items were dropped if a cap was reached.

It never contains the serial number, the controller color, the firmware build date, a device identifier, error messages or typed text. The exact contract is `ops/calib-telemetry/contract/diagnostics-v1.schema.json`; the page and the server both reject any other field.

**Download JSON** saves the same report to your computer. **Send to the developer** first shows its size and contents and asks you to confirm; only then is it sent to `https://subralabs.com/api/calib/v2/diagnostics`. Your telemetry setting doesn't change, and you can send a report with sharing off. The server stores the report as it is, plus the day it was received, under a random code (`SC-` and 8 characters) that it shows you to quote in a GitHub issue. The file's modification date is set to midnight UTC of that day, so the time of receipt isn't kept either. Reports are deleted after 180 days. A connection can send at most 3 reports per hour and 6 per day; as for telemetry, the IP address is used in memory for that limit and appears in the web server's access log (14 days), never in the report. The server also accepts a limited number of reports per day overall; when that is reached, it refuses new ones until the next day.

If you accepted an earlier description, the notice appears again when the shared fields change. The updated events and the recordings are only sent after you choose **Keep sharing** again. Until then nothing from the visit is sent, including the Quick result you had already agreed to.


