# Architecture

Sense Calibrator is a static page made of plain ES modules: no framework, no build step, no runtime dependency. What each rule protects (thresholds, locks, copy, telemetry) is in [CLAUDE.md](../CLAUDE.md). This file says where things live and why they are split that way.

## Layers

```
js/app.js            composition root: buttons → functions, start-up order, Esc, page exit
  │ imports
js/app/*             the page: DOM, state, one owner per piece of state
  │ imports
js/calib  js/ui  js/diag  js/ds5.js  js/telemetry*.js  js/game.js …
                     logic and widgets: no knowledge of the page
```

- Imports only go down, and the graph has no cycles. `test/helpers/page-modules.mjs` throws on a cycle, so every page test enforces it.
- Nothing outside `js/app.js` and `js/app/` imports from `js/app/`. The simulator (`ops/sim`) and the unit tests run `js/calib` and `js/ui` without a page.
- `js/ds5.js` is the only file that builds HID commands.

## Who owns what

A module exports its state as `export let x`. Importers see the live value but cannot assign it: the language allows only the owner to write. Changes go through the owner's functions. A change to `unsaved`, for example, is always a call to `setUnsaved`.

The table goes from the bottom of `js/app/` to the top.

| Module | Owns |
| --- | --- |
| `dom` `motion` `signal` `tab-flag` `local-store` | nothing: `$`, `log`, `toast`, `setLive`, motion tokens, `growBlock`, signals, `sessionStorage` flags, `localStorage` with its failure modes |
| `stick-dial` `dials` `aria-sync` | the dial canvases and their ×10 zoom; ARIA derived from bars and wizard dots |
| `translate-dom` `language` | the English of every translated text node; the chosen language and the observer that translates new text ([translations.md](translations.md)) |
| `session` | the connected controller (`ds5`), its info and salted key, the one-operation gate `ops` |
| `sticks` | the last stick reading; `stickSource` and `pageClock`, which `js/calib` runs on |
| `modals` | the open modal, focus trap, return focus, background `inert` |
| `diag-log` `telemetry` | the diagnostic recorder; local history, consent, revocation epoch, both upload queues |
| `nv` `power-cycle` `write-lock` | memory status; "restart this controller first"; what the controller's RAM holds and whether it may be written |
| `calib-events` | the unsaved period, the visit timeline, the last calibration event |
| `outcome-panel` `save-step` `flash` | the result panel; `unsaved`, the save block and its reminder; the Write modal and cycle |
| `previous-state` | what is shown again when a controller comes back (locks, a calibration never saved) |
| `diag-panel` | the recording panel, automatic start, the send offer and confirmation |
| `drift-test` | the running test and the last result |
| `hands-off` `controller-history` | the movement meter in the modals; what already failed on each controller in this page |
| `quick-flow` `guided-flow` (+ `guided-view`) `range-flow` | one modal and one calibration session each |
| `observers` | resting noise, release points, unstable contact: watched while nobody calibrates |
| `traces` | the raw trace recorder and its upload queue (`js/trace/`, [raw-traces.md](raw-traces.md)). It only listens: if it throws, it switches itself off |
| `consent` `tools` `live-view` | the sharing notice and checkboxes; precision test and local previews; the draw loop |
| `input-router` | nothing: takes each HID report and hands it to every consumer in a fixed order |
| `connection` | connect, disconnect, restart, and the pending restart confirmation |
| `hero` `device-card` `battery` `tab-title` | the matching piece of the page |

The locks that follow a controller are pure and testable without a page: `js/calib/controller-locks.js`, with an injected flag. `power-cycle` and `write-lock` bind them to the connected controller and the copy.

## Calling upwards

A low module sometimes has to tell a higher one that something happened. Importing it would close a cycle, so the low module owns a signal (`createSignal`) and the high one subscribes:

| Signal | Owner | Listener |
| --- | --- | --- |
| `diagChanged` | `diag-log` | `diag-panel` redraws |
| `backgroundChanged`, `allModalsClosed` | `modals` | `save-step` shows the reminder, reveals the save block |
| `writeLockChanged` | `power-cycle` | `save-step` redraws the Write lock |
| `outcomeShown` | `outcome-panel` | `diag-panel` may offer to send a recording |

Two registrations do the same job for a value: `nameBusyTitle` (`tab-title`, set by `range-flow`) and `holdKnownBy` (`hands-off`, set by the Quick and Guided flows). Use a signal only to break a cycle. Everything else is a plain call, which a search can follow.

## Two paths to know

**An input report.** `input-router` parses it, publishes the sticks, then feeds the recorder, drift test, range, wizard, meter, observers and battery in that order. Each consumer decides whether it cares. Measurements never run on a timer or on `requestAnimationFrame`; `live-view` only draws.

**A controller leaving.** `teardown` in `connection` is the only place where the page forgets a controller. It first closes what is still open (interrupted sessions, the unsaved period), then calls one `forget…` function per module. The order matters: the locks and the unsaved period are read before the state is cleared.

## Where to add things

- **A threshold or a decision**: `js/calib`, pure, with a unit test.
- **A sentence shown after a calibration**: `js/ui/outcome.js`.
- **Any sentence at all**: written in English where it is used, then added to every dictionary in `js/i18n/`. See [translations.md](translations.md).
- **A button**: its handler in the module that owns the behaviour, one line in `js/app.js`.
- **State tied to a controller**: in its owner, with a `forget…` called from `teardown`.
- **Something that reads the sticks**: a `feed…` function, called from `input-router`.
- **A new module**: a header comment saying what it owns, and a `modulepreload` tag in `index.html`. Without the tags the browser discovers modules one import level at a time. `test/public-surface.test.js` fails if the tags and the graph differ.

In page modules, write imports as `import { a, b } from './x.js';` and start top-level declarations at column 0: the test loader reads those forms.

## Tests on the real page

`test/helpers/app-harness.mjs` loads `js/app.js` and every `js/app/` module into a fresh `vm` context with a DOM stub, a virtual DualSense and a virtual clock. The pure modules are imported normally. `h.eval('name')` and `h.ctx` find a top-level name in whichever page module declares it, so such names must be unique across page modules.

## Kept whole on purpose

`quickCalibrate` and `wizardNext` are long, but each is one HID procedure read top to bottom, and the order of its steps is the safety property. `js/ui/outcome.js` (all result views) and `js/game.js` (a pure state machine plus its own shell) are large but already have one job and explicit inputs.
