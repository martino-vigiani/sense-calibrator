// Il misuratore nei modali Quick e Guided (js/ui/hands-off.js), alimentato
// dagli input report come ogni altra misura: niente timer, niente rAF.
// Vede solo il movimento: un pollice fermo è "Not moving". Quando la pagina SA
// già di una tenuta il livello diventa `held` ("Stick held: let go"), così il
// misuratore non contraddice il messaggio del modale.

import { createHandsOffMeter, HANDS_OFF_LABELS, renderHandsOff } from '../ui/hands-off.js';
import { updateBatteryHints } from './battery.js';
import { $ } from './dom.js';
import { sticks } from './sticks.js';

const handsOff = createHandsOffMeter();
// In ordine di precedenza: passando da Guided a Quick, il modale che si chiude
// è ancora a schermo e il misuratore vivo è quello di Quick.
const meters = [
  { modal: 'modal-quick', el: 'quick-handsoff', labels: HANDS_OFF_LABELS.quick, held: () => false },
  { modal: 'modal-wizard', el: 'wizard-handsoff', labels: HANDS_OFF_LABELS.guided, held: () => false },
];
// Chi possiede il modale dice qui come sa di una tenuta.
export function holdKnownBy(modal, held) { meters.find(m => m.modal === modal).held = held; }

export function feedHandsOff(now) {
  const meter = meters.find(m => !$(m.modal).classList.contains('hidden'));
  if (!meter) return;
  const level = handsOff.push(sticks, now);
  renderHandsOff($(meter.el), meter.held() ? 'held' : level, meter.labels);
}

export function resetHandsOff() {
  handsOff.reset();
  for (const meter of meters) renderHandsOff($(meter.el), 'unknown', meter.labels);
  updateBatteryHints();
}
