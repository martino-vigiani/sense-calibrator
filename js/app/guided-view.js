// Il modale del wizard guidato: pallini, angoli, bottoni e testi. Nessuno
// stato: riceve ciò che mostra da guided-flow.js.

import { QUICK_CATASTROPHIC_PCT } from '../calib/quick-policy.js';
import { dialWizL, dialWizR } from './dials.js';
import { $, esc } from './dom.js';
import { lastNvStatus } from './nv.js';

// Posizioni del bersaglio: nel diagramma (coordinate SVG) e nei mini
// quadranti live (direzione normalizzata, ~angolo a piena corsa).
export const WIZARD_CORNERS = [
  { label: 'to the top left', x: 26, y: 26, tx: -0.7, ty: -0.7 },
  { label: 'to the top right', x: 94, y: 26, tx: 0.7, ty: -0.7 },
  { label: 'to the bottom left', x: 26, y: 94, tx: -0.7, ty: 0.7 },
  { label: 'to the bottom right', x: 94, y: 94, tx: 0.7, ty: 0.7 },
];

export function wizardSetDots(step) {
  [...$('wizard-dots').children].forEach((dot, i) => {
    dot.className = i < step ? 'done' : i === step ? 'active' : '';
  });
}

export function wizardShowCorner(i, note = '') {
  const c = WIZARD_CORNERS[i];
  $('wizard-diagram').classList.remove('hidden');
  $('wizard-line').setAttribute('x2', c.x);
  $('wizard-line').setAttribute('y2', c.y);
  $('wizard-target').setAttribute('cx', c.x);
  $('wizard-target').setAttribute('cy', c.y);
  $('wizard-msg').innerHTML = (note ? `${note}<br>` : '')
    + `Push <b>both sticks ${c.label}</b>, all the way into the corner (diagonally, not just sideways or up/down), then release them.<br>`
    + 'When they’ve returned to the center, press <b>Continue</b>.';
  // mini quadranti live: l'utente vede dove sta puntando davvero,
  // anche con la calibrazione attuale sballata
  $('wizard-live').classList.remove('hidden');
  dialWizL.target = { x: c.tx, y: c.ty };
  dialWizR.target = { x: c.tx, y: c.ty };
}

export function wizardHideLive() {
  $('wizard-live').classList.add('hidden');
  dialWizL.target = null;
  dialWizR.target = null;
}

export const WIZARD_SIDE_INDEX = { left: 0, right: 1 };
export function wizardSticksPhrase(sides, values) {
  const what = sides.length === 2 ? 'Both sticks' : `The ${sides[0]} stick`;
  const nums = sides.map(side => Math.round(values[WIZARD_SIDE_INDEX[side]] * 100));
  const amount = nums.length === 2 && nums[0] !== nums[1] ? `${nums[0]}% and ${nums[1]}%` : `${Math.max(...nums)}%`;
  return { what, amount, verb: sides.length === 2 ? 'stay' : 'stays', settle: sides.length === 2 ? 'settle' : 'settles' };
}

export function wizardResultHtml(cmp, escaped) {
  const rows = cmp.sticks.map(s => `${esc(s.name)}: ${esc(s.beforeLabel)} → <b>${esc(s.afterLabel)}</b>`).join('<br>');
  let tail;
  if (!cmp.measured) tail = 'The result could not be measured (the sticks were moving): check it with the drift test.';
  else if (cmp.afterWorst >= QUICK_CATASTROPHIC_PCT) {
    tail = '<b>This result reached the 15% safety ceiling.</b> Don’t write it to memory.'
      + (lastNvStatus === 'locked' ? ' Turn the controller off (hold PS for 10 s), which should discard it.'
        : ' Run Guided again, releasing both sticks fully before each Continue.');
  } else if (cmp.worse) {
    // Il consiglio di spegnere solo con la memoria confermata `locked` (C0-11).
    tail = '<b>This is worse than before.</b> Don’t write it to memory'
      + (lastNvStatus === 'locked' ? ': turn the controller off (hold PS for 10 s), which should discard it.' : '.');
  } else if (cmp.stickWorse?.length) {
    const changes = cmp.stickWorse.map(s => `${esc(s.name.toLowerCase())} stick ${esc(s.beforeLabel)} → ${esc(s.afterLabel)}`).join(', ');
    tail = `<b>Per-stick change: ${changes}.</b> The worst stick improved; check this change with the drift test before saving.`;
  } else if (cmp.axisWorse?.length) {
    // Il raggio può migliorare mentre un asse peggiora: va detto per nome.
    const axes = cmp.axisWorse.map(w => `${esc(w.stick.toLowerCase())} ${w.axis}`).join(', ');
    tail = `<b>Careful: the ${axes} axis moved further from center.</b> Check the result with the drift test before saving.`;
  } else tail = 'Check the result with the drift test.';
  const escapedNote = escaped ? '<br>The rest check was looser for some samples: the result may be less precise.' : '';
  return `Center calibration complete.<br>${rows}<br>${tail}${escapedNote}`;
}

// Solo lo stile: `hidden` resta com'è. Riscrivere className lo toglieva, e dopo
// "Try anyway" il Cancel ricompariva a sessione aperta, dove non fa nulla.
export function wizardResetButtons() {
  const btn = $('btn-wizard-next');
  btn.classList.remove('btn-secondary');
  btn.classList.add('btn', 'btn-primary');
  btn.setAttribute('data-autofocus', '');
  const cancel = $('btn-wizard-cancel');
  cancel.classList.remove('btn-primary');
  cancel.classList.add('btn', 'btn-ghost');
  cancel.removeAttribute('data-autofocus');
}
