// La posizione corrente degli stick. La scrive solo l'instradamento degli
// input report (input-router.js); chi vuole ogni campione si iscrive a
// `stickSource`, la stessa interfaccia che usa il simulatore.

import { measureOffset as measureOffsetFrom, waitForStable as waitForStableFrom } from '../calib/sampling.js';
import { sleep } from './dom.js';

export let sticks = { lx: 0, ly: 0, rx: 0, ry: 0 };

// Chi attende campioni stick (waitForStable) viene notificato dagli input
// report HID: continuano ad arrivare anche quando i timer della pagina sono
// throttlati (finestra in background durante la calibrazione).
const stickListeners = new Set();
export let lastStickReportAt = null;
export function setSticks(next) {
  sticks = next;
  for (const fn of stickListeners) fn();
}
export function publishSticks(next, handledAt, eventAt) {
  // Il timestamp dell'evento risale al report, non al momento in cui il main
  // thread riesce a gestirlo. Rifiutiamo formati epoch o valori impossibili.
  lastStickReportAt = Number.isFinite(eventAt) && eventAt > 0
    && eventAt <= handledAt + 50 && eventAt >= handledAt - 60_000 ? eventAt : handledAt;
  setSticks(next);
}
// Fuori da un controller i quadranti non disegnano l'ultima posizione; nessun
// avviso agli iscritti, perché non è un campione.
export function centerSticks() {
  sticks = { lx: 0, ly: 0, rx: 0, ry: 0 };
}

// Sorgente e orologio per js/calib: gli stessi input report e timer di sempre,
// passati come dipendenze così che il simulatore possa sostituirli.
export const stickSource = {
  subscribe(fn) {
    stickListeners.add(fn);
    return () => { stickListeners.delete(fn); };
  },
  get sticks() { return sticks; },
  get reportTime() { return lastStickReportAt; },
  now: () => performance.now(),
};
// Arrow function, non i riferimenti nudi: `window.setTimeout` chiamato come
// metodo di un altro oggetto lancia "Illegal invocation".
export const pageClock = {
  sleep,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
};
export const waitForStable = options => waitForStableFrom(stickSource, pageClock, options);
export const measureOffset = (ms, options) => measureOffsetFrom(stickSource, pageClock, ms, options);
