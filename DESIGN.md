# Design

Sense Calibrator is a measuring instrument for one physical object. The page is
the printed form; the controller fills it in.

**The rule everything follows: the form is black, what the controller measured
is blue.** Like ballpoint readings on a calibration sheet.

## Tokens (`:root` in `css/style.css`)

| Token | Value | Use |
|---|---|---|
| `--bg` | `#e8eaeb` | The sheet: page, sections, modal panels |
| `--surface` | `#ffffff` | Dial faces, result panel, notes, fields. White means "read this" |
| `--ink`, `--ink-2`, `--ink-3` | `#14171a`, `#3f454a`, `#585e63` | Text, secondary text, labels (all ≥4.5:1 on both grounds) |
| `--edge` | `#6f7579` | Component edges, guides, ticks (≥3:1). `MID` in `js/app/stick-dial.js` is the same value |
| `--line`, `--line-2` | `#d3d7d9`, `#bcc1c4` | Rules inside white, rules on the sheet |
| `--read` | `#0046b8` | Measured values only |
| `--stop`, `--caution` | `#b3261e`, `#8a4b00` | A result not to save, a result to check |
| `--radius` | `3px` | Everything that has a corner |
| `--motion-*`, `--ease-*` | see the file | Motion. Rules in `CLAUDE.md`, Accessibility |

The canvases can't read CSS variables: `INK`, `GRID`, `FACE`, `READ` and `MID`
in `js/app/stick-dial.js` and `js/game.js` repeat these values.

## Type

One family, Archivo (self-hosted, OFL). Headings and large readings use it
narrow (`--narrow`, 78%) and bold; text uses it at normal width, 16px and up.
Labels go down to 14px. Readings use its tabular figures. `--mono` is
for code only: the HID log, the serial, the report code.

## Layout

- Content sits on the sheet, separated by space and rules. A box is for
  something that interrupts: a result, a warning, a modal.
- The home and the guides share a 5/7 split: heading left, content right.
- The connected page is a bench: what the test says and what to do next on the
  left, the two dials on the right, always in view.
- One black button per moment. Quick is the first procedure, so it has a full-width
  button; the others are rows.

## Do

- Draw real quantities: 36 rim ticks are the 36 range sectors, the dots are the
  byte lattice, the ruler has one tick per 0.784%, the 100 ticks are
  `FIX_RATE`. Tests tie them to their constants.
- Say the state in words. Colour and the dot in the verdict mark only repeat it.
- Underline text links in ink.

## Don't

- Blue on a link, a button, a heading or an ornament.
- Cards in a grid, pills, eyebrow labels, uppercase labels, side stripes,
  shadows, gradients. The wordmark is the only capitals.
- Monospace or a grid background to look technical.
- Animate dials, meters, progress or live readings.
- Soften or reword warnings to fit a layout: change the layout.
