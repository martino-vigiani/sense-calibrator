// L'unico punto in cui entra un input report: aggiorna gli stick, poi li passa
// a chi misura, sempre nello stesso ordine. Chi riceve decide da sé se gli
// interessa.

import { parseSticks } from '../calib/measure.js';
import { feedBattery } from './battery.js';
import { feedDiag } from './diag-panel.js';
import { driftSample } from './drift-test.js';
import { feedWizard } from './guided-flow.js';
import { feedHandsOff } from './hands-off.js';
import { feedContactFault, feedLandings, feedRestNoise } from './observers.js';
import { feedRange } from './range-flow.js';
import { publishSticks } from './sticks.js';
import { feedPlaytest } from './tools.js';
import { feedTrace } from './traces.js';

export function onInputReport(event) {
  const handledAt = performance.now();
  // Prima di tutto e con ogni report, anche quelli che la pagina non legge.
  feedTrace(event, handledAt);
  const parsed = parseSticks(event.reportId, event.data);
  if (!parsed) return;
  publishSticks(parsed, handledAt, event.timeStamp);
  feedDiag();
  feedPlaytest(performance.now());

  driftSample();

  // Copertura del range e verifica dagli input report (~250 Hz), mai da rAF:
  // a 60 Hz una rotazione veloce saltava metà dei settori, e in una tab in
  // background rAF si ferma del tutto.
  feedRange();
  // Raggiungimento dell'angolo del wizard, anch'esso dagli input report.
  feedWizard();

  const now = performance.now();
  feedHandsOff(now);
  feedRestNoise(now);
  feedLandings(now);
  feedContactFault(now);
  feedBattery(event.data, now);
}
