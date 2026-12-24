// I sei quadranti della pagina, il loro zoom e la densità dello schermo.

import { CENTERED_MAX } from '../calib/lattice.js';
import { $ } from './dom.js';
import { DIAL_ZOOM, StickDial } from './stick-dial.js';

export const dialL = new StickDial($('dial-l'));
export const dialR = new StickDial($('dial-r'));
export const dialRangeL = new StickDial($('dial-range-l'), { traceMode: true });
export const dialRangeR = new StickDial($('dial-range-r'), { traceMode: true });
export const dialWizL = new StickDial($('dial-wiz-l'), { dotRadius: 4 });
export const dialWizR = new StickDial($('dial-wiz-r'), { dotRadius: 4 });
const allDials = [dialL, dialR, dialRangeL, dialRangeR, dialWizL, dialWizR];

// Zoom ×10, per quadrante: è solo disegno, non tocca misure né verdetti.
export function watchDials() {
  for (const [side, dial, name] of [['l', dialL, 'Left'], ['r', dialR, 'Right']]) {
    const btn = $(`btn-zoom-${side}`);
    const canvas = $(`dial-${side}`);
    btn.addEventListener('click', () => {
      const on = btn.getAttribute('aria-pressed') !== 'true';
      dial.setZoom(on ? DIAL_ZOOM : 1);
      btn.setAttribute('aria-pressed', String(on));
      canvas.setAttribute('aria-label', on
        ? `${name} stick position, center zoomed ×10: edge 10%, dashed ring ${CENTERED_MAX}%`
        : `${name} stick position`);
    });
  }
  watchDpr();
}

// Il DPR non ha un evento dedicato: si osserva con una media query costruita
// sul valore corrente, che scatta appena quel valore smette di essere vero.
// Va riarmata a ogni cambio, perché la query è legata al DPR di allora.
let dprQuery = null;
function watchDpr() {
  dprQuery?.removeEventListener('change', onDprChange);
  dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  dprQuery.addEventListener('change', onDprChange);
}
function onDprChange() {
  // applyDpr azzera il canvas: i quadranti attivi si ridisegnano al frame
  // successivo, gli altri quando il loro modale torna visibile.
  for (const d of allDials) d.applyDpr();
  watchDpr();
}
