# Sense Calibrator

Test and recalibrate stick drift on a PS5 DualSense in your browser.

**[Open the tool](https://martino-vigiani.github.io/sense-calibrator/)**

You need a computer with Chrome or Edge, a standard DualSense and a USB data cable. There is nothing to install and no account. DualSense Edge, DualShock 4, Bluetooth calibration, Safari, Firefox and phones are not supported.

The page measures where each stick rests and can change the calibration stored in the controller. Calibration corrects a steady offset or the stick's travel range. It cannot repair a worn, dirty or damaged stick. This is an unofficial tool, not affiliated with Sony.

![Drift test: the left stick rests 4.0% off center and is labeled Marked drift; the right stick rests at 0.6%, the lowest reading the controller can report](docs/images/drift-test.png)

*The drift test. Screenshot made with a simulated controller.*

## Fix a drifting stick

1. Connect the DualSense by USB and open the tool.
2. Select **Connect DualSense** and approve the browser's request. Connecting only reads from the controller.
3. Put the controller on a stable surface and leave both sticks alone while the drift test runs.
4. Follow the result. For most offsets that means **Quick calibration**. If nothing is off, there is nothing to calibrate.
5. Compare the before and after readings.
6. Select **Write to memory** to keep the result.

Keep the cable connected during a calibration. Each completed pass changes the controller's working calibration at once, and the tool cannot bring back an earlier one.

![Result of a Quick calibration: the left stick went from 4.0% to 0.6% off center, followed by the Write to memory step](docs/images/quick-result.png)

*A Quick result and the save step. Screenshot made with a simulated controller, which re-centers more cleanly than a real one may.*

## Limits

- A stick that is noisy, stops in a different place after each release or jumps on its own probably has a hardware fault. Calibration will not fix it.
- A calibration can end worse than it started. The page says so and asks again before saving.
- A centered DualSense reads about 0.6% rather than 0%, because each axis reports whole-byte steps. **Within 1 step** means the reading is next to that floor.
- A Range calibration may move the center. The page measures the center again afterwards. Whether Range causes the move is [not yet confirmed on hardware](docs/hardware-checks.md) (H12).
- In data shared up to 19 December 2026, only 2 of 36 calibration attempts on board BDM-050 with firmware `0x010F0000` applied a result. The page warns on connect and suggests a firmware update.
- Some recovery behavior has not been tested on a physical controller. See [hardware checks](docs/hardware-checks.md).

**What shared results show.** Of 3,263 complete Quick calibrations shared from the page between 16 September and 19 December 2026, 79% ended with both sticks centered (under 1.2%) and 87% within one step (up to 1.25%). Runs that did not start or did not finish are not counted. The sample is made of people who chose to share, so it is not a promise for your controller, and a worn stick can drift again later. The figures live in [`js/ui/outcome.js`](js/ui/outcome.js).

## Tools on the page

| Tool | What it does | Changes the controller? |
| --- | --- | --- |
| Drift test | Measures resting offset and signal noise | No |
| Precision test | Compares resting position, stability, return and range with the controller's previous result | No |
| Quick calibration | Re-centers both sticks automatically | Yes |
| Guided calibration | Re-centers with a four-corner procedure, for sticks resting 15% or more off center | Yes |
| Range calibration | Recalibrates the full travel of both sticks. It does not fix drift | Yes |

There is also a diagnostic recording, linked in the footer, for a stick that drifts again soon after a calibration. It stays in the tab unless you send it (see [Telemetry & privacy](#telemetry--privacy)).

## Saving and safety

A calibration is temporary until you select **Write to memory**, provided the page shows the controller's memory as locked. If the memory state is unknown, a change may not be temporary, so read the warning before calibrating.

With memory locked, turning the controller off before saving should return it to the saved calibration. That has not been confirmed on hardware yet (H10). Unplugging the cable alone has not been verified either (H11).

The page also limits what it will do:

- Quick calibration sends no command until both sticks have been still and within 15% of center, based on live controller reports.
- Writing to memory is disabled after results such as a stick 15% or more off center, an incomplete range or a controller that stopped answering.
- A result that is worse than the starting one, or could not be verified, needs a second confirmation.
- If a Quick or Guided calibration is cut off partway, the page asks you to restart or turn off the controller before it calibrates again.

## How it works

The site is static HTML, CSS and JavaScript (ES modules). It has no build step and no runtime dependencies. It talks to the controller through [WebHID](https://developer.mozilla.org/en-US/docs/Web/API/WebHID_API): stick positions come from input report `0x01`, calibration uses feature reports `0x82` and `0x83`, and memory status and Write use `0x80` and `0x81`. Each command waits one second for a reply. After a timeout the page sends nothing more until you reconnect.

A Quick calibration runs up to four passes of 12 samples each. A pass that cannot collect all its samples is abandoned without being applied.

| Path | Contents |
| --- | --- |
| [`js/ds5.js`](js/ds5.js) | DualSense HID protocol, no DOM |
| [`js/calib/`](js/calib) | Measurement and calibration logic, no DOM and no direct HID access |
| [`js/ui/`](js/ui) | Result rules and messages, no DOM |
| [`js/app/`](js/app), [`js/app.js`](js/app.js) | The page, one module per flow, and its wiring. See [the architecture](docs/ARCHITECTURE.md) |
| [`js/diag/`](js/diag) | Diagnostic recording |
| [`ops/sim/`](ops/sim) | Headless simulator with a virtual DualSense |
| [`server/calib-telemetry/`](server/calib-telemetry) | The telemetry service |

The page and the simulator run the same calibration code. Simulator results are **model-verified**: they show what the code does against a model of the controller, not what a physical controller does.

## Run and test locally

```sh
git clone https://github.com/martino-vigiani/sense-calibrator.git
cd sense-calibrator
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [http://localhost:8000](http://localhost:8000) in Chrome or Edge. Opening `index.html` as a file does not work, because WebHID needs a secure context. Localhost counts as one.

Tests need Node.js 22 or newer (CI uses 24). They run without a controller or a browser.

```sh
npm test              # page and calibration code, against a simulated controller
npm run test:server   # telemetry service (installs its dependencies first)
```

The screenshots above are generated by [`ops/ui-check/readme-shots.mjs`](ops/ui-check/readme-shots.mjs), which needs a local Playwright install. See the comment at the top of the file.

Sensitivity Finder and Gameplay Lab are unfinished experiments. They appear only on localhost with `?preview=1`.

## Telemetry & privacy

The tool keeps up to **200 calibration events** in your browser, even when sharing is off. Sharing is selected by default, but nothing is uploaded until you choose **Keep sharing**. **Don't share** discards queued data and turns uploads off. You can change this later with the sharing checkboxes.

Shared data covers calibration results and signed stick positions, Quick verification stability, missing Range checks, memory-write attempts, saving outcomes, short resting-noise summaries and where the sticks stop after you let go. Times are only relative: seconds since the last calibration of the visit, rounded to 10 seconds. It includes hardware and firmware information; complete Quick uploads include a timestamp. A random code links events within one visit. Controller serial numbers, device identifiers, typed text and error messages are excluded.

Uploads also carry network details. The telemetry service does not store your IP address in its records, but website access logs include IP addresses, request times, paths and browser information. Those logs are kept for **14 days**. Cloudflare also processes request data under its own policy.

**Diagnostic recording** is separate from telemetry. It starts by itself when you connect a controller and starts over every 30 minutes; **Stop recording** in the footer panel turns it off for the visit. For up to 30 minutes it keeps, in that tab only, connections, each calibration and Write, where each stick stops after you let go, and its resting position once per second. Times count from the start of the recording, never the time of day; there is no serial number, device ID or raw stick report. It leaves the browser only when you press **Send to the developer** (or **Review and send**, which the page offers once per visit after a result worth a look) and confirm, whatever your telemetry setting. Its calibration results are the same values telemetry sends, so if you also share telemetry, a report can be matched to that visit's events. The server keeps it for **180 days** and gives you a code (`SC-…`) to quote in a GitHub issue. You can also download the JSON and attach it yourself.

[Read the full privacy details](docs/PRIVACY.md) for every shared field, the data contracts, storage and consent.

## Guides and project notes

- [Stick drift test guide](https://martino-vigiani.github.io/sense-calibrator/guides/ps5-controller-stick-drift-test/)
- [How much stick drift is normal?](https://martino-vigiani.github.io/sense-calibrator/guides/dualsense-stick-drift-percentage/)
- [PS5 stick drift fix: calibration or repair?](https://martino-vigiani.github.io/sense-calibrator/guides/ps5-stick-drift-fix/)
- [DualSense calibration guide](https://martino-vigiani.github.io/sense-calibrator/guides/calibrate-dualsense-controller/)
- [Stick drift came back after calibrating](https://martino-vigiani.github.io/sense-calibrator/guides/stick-drift-after-calibration/)
- [Sense Calibrator vs dualshock-tools](https://martino-vigiani.github.io/sense-calibrator/guides/sense-calibrator-vs-dualshock-tools/)
- [Changelog](CHANGELOG.md), [open hardware checks](docs/hardware-checks.md) and [telemetry tools](ops/calib-telemetry/README.md)
- [ARTICLE.md](ARTICLE.md), the launch write-up, which describes an earlier version

## Contributing

Controller results with before and after measurements are especially useful, because much of the behavior is checked only against a simulator. [Report a result or a bug](https://github.com/martino-vigiani/sense-calibrator/issues/new/choose), or read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Remove serial numbers and other device identifiers from reports, screenshots and fixtures.

## License and credits

[MIT License](LICENSE). The calibration protocol is derived from [dualshock-tools](https://github.com/dualshock-tools/dualshock-tools.github.io) by the_al, also under the MIT License; the original notice is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
