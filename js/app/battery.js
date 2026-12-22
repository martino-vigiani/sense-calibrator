// La carica del controller: chip in alto e avviso nei modali di calibrazione.

import { $ } from './dom.js';
import { ds5 } from './session.js';

let battery = null;

function setBatteryChip() {
  const el = $('chip-battery');
  if (!battery) { el.classList.add('hidden'); updateBatteryHints(); return; }
  el.classList.remove('hidden');
  el.textContent = battery.charging ? `Charging · ${battery.level}%` : `Battery ${battery.level}%`;
  updateBatteryHints();
}

// Batteria bassa e non in carica: un controller che si spegne a metà
// calibrazione la interrompe. Solo un avviso: non blocca nulla.
const LOW_BATTERY_PCT = 20;
export function updateBatteryHints() {
  const low = !!battery && !battery.charging && battery.level <= LOW_BATTERY_PCT;
  const text = low
    ? `Battery at ${battery.level}% and not charging. If the controller shuts down mid-calibration, the calibration is interrupted: charge it first, or use a USB port that charges it.`
    : '';
  for (const id of ['quick-battery', 'wizard-battery']) {
    const el = $(id);
    el.textContent = text;
    el.classList.toggle('hidden', !low);
  }
}

let lastBattery = 0;
export function feedBattery(data, now) {
  if (now - lastBattery <= 2000 || !ds5) return;
  lastBattery = now;
  battery = ds5.parseBattery(data);
  setBatteryChip();
}
export function clearBattery() {
  lastBattery = 0;
  battery = null;
  setBatteryChip();
}
