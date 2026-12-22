# Contributing to Sense Calibrator

Contributions are welcome when they make the tool safer, clearer or easier to verify.

## Report a result or a bug

You do not need to write code to help. Much of the calibration behavior is checked only against a simulator, so results from real controllers are valuable. Use the [issue forms](https://github.com/martino-vigiani/sense-calibrator/issues/new/choose) and search the open issues first.

If you have a spare standard DualSense, you can also run one of the [open hardware checks](docs/hardware-checks.md) and report what you saw. `docs/hw-probe-protocol.md` and `docs/hw-probe-bdm040.md` describe research procedures that write calibration values into the controller's RAM. Read them fully first and use only a spare controller.

Never include a controller serial number, USB path or another device identifier. Remove those from screenshots and console output too.

## Run the project

There is no build step and there are no runtime dependencies.

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open `http://localhost:8000` in desktop Chrome or Edge. Calibration needs a standard DualSense on a USB data cable. Add `?preview=1` only when working on an experimental tool locally.

Without a controller, you can still work on most of the logic: the tests run the real calibration code and the real page wiring against a virtual DualSense (`ops/sim/fake-dualsense.mjs`).

## Run the tests

Use Node.js 22 or newer (CI uses 24).

```sh
npm test              # page, calibration logic and telemetry contracts
npm run test:server   # telemetry service
```

CI runs both on every push and pull request. There is no linter.

The tests do not replace a run on a real controller. Label anything you measured only in the simulator as **model-verified**. See [the simulator notes](ops/sim/README.md).

Some checks need a browser and are run by hand with a local Playwright install: the scripts in `ops/ui-check/`, including `readme-shots.mjs`, which regenerates the README images.

## Where things are

[`CLAUDE.md`](CLAUDE.md) is the most detailed map of the architecture and of the safety rules the code must keep. It is written for coding agents and is useful to people too.

- Calibration logic belongs in `js/calib/`, without DOM or direct HID access, so the page and the simulator share it.
- Comments in the JavaScript are in Italian. Text shown to users is in English. Comments in your pull request may be in English.
- Telemetry and diagnostic reports follow fixed JSON Schemas in `ops/calib-telemetry/contract/`. Changing one also means updating the server copy, the pinned hashes and the generated module. Open an issue before you start.
- Real telemetry is private. Never commit it, or anything derived from individual records.

## Make a focused change

Keep each pull request about one problem. Explain what changed, why and how you tested it. Include before and after measurements when controller behavior is involved.

Changes that send calibration commands need extra care. A completed calibration pass cannot be undone, and a session left open can block the controller until it restarts. Test the temporary result before writing it to memory, report any interruption or recovery path you tried, and do not claim hardware support you could not test.

## Code and text

The project uses plain HTML, CSS and JavaScript. Follow the style of the surrounding file and do not add a dependency when the browser already provides what is needed.

Write for someone holding a controller. Use short instructions, state limits directly and keep protocol details in the technical documentation. Tests pin some public text, so run them after editing copy.

By submitting a contribution, you agree that it can be released under the [MIT License](LICENSE).
