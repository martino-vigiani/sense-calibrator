// Il disegno a ogni frame: quadranti e letture. Solo disegno, mai misure.
// Gira solo con un controller collegato: sulla pagina iniziale i quadranti sono
// nascosti e non c'è nulla da disegnare.

import { dialL, dialR, dialWizL, dialWizR } from './dials.js';
import { $, setLive } from './dom.js';
import { drawRange, rangeBusy } from './range-flow.js';
import { ds5 } from './session.js';
import { sticks } from './sticks.js';

let drawing = false;
let lastReadout = 0;
export function startDrawing() {
  if (drawing) return;
  drawing = true;
  // La scia del controller precedente non riappare con quello nuovo.
  dialL.clearTrail();
  dialR.clearTrail();
  requestAnimationFrame(frame);
}

function frame(ts) {
  if (!ds5) { drawing = false; return; }
  dialL.push(sticks.lx, sticks.ly);
  dialR.push(sticks.rx, sticks.ry);
  dialL.drawIfChanged();
  dialR.drawIfChanged();

  if (!$('wizard-live').classList.contains('hidden')
      && !$('modal-wizard').classList.contains('hidden')) {
    dialWizL.push(sticks.lx, sticks.ly);
    dialWizR.push(sticks.rx, sticks.ry);
    dialWizL.draw();
    dialWizR.draw();
  }

  if (rangeBusy()) drawRange(ts);

  if (ts - lastReadout > 100) {
    lastReadout = ts;
    const f = v => (v >= 0 ? '+' : '') + v.toFixed(3);
    setLive($('ro-lx'), f(sticks.lx));
    setLive($('ro-ly'), f(sticks.ly));
    setLive($('ro-rx'), f(sticks.rx));
    setLive($('ro-ry'), f(sticks.ry));
    setLive($('ro-lo'), (Math.hypot(sticks.lx, sticks.ly) * 100).toFixed(1) + '%');
    setLive($('ro-ro'), (Math.hypot(sticks.rx, sticks.ry) * 100).toFixed(1) + '%');
  }
  requestAnimationFrame(frame);
}
