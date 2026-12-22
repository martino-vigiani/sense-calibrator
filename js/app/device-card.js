// La scheda del controller: dati, seriale nascosto, avviso sul firmware.

import { FIRMWARE_UPDATE_LINE, FIRMWARE_WARNING, firmwareRefusesCalibration } from '../ui/outcome.js';
import { $, esc, setLive } from './dom.js';
import { deviceInfo } from './session.js';
import { recordEvent } from './telemetry.js';

// Il seriale identifica il controller: nascosto di default, perché chi
// condivide uno screenshot del risultato non lo pubblichi senza volerlo.
let serialShown = false;
const maskSerial = serial => (serial.length > 4 ? `Serial •••• ${serial.slice(-4)}` : 'Serial ••••');
function renderSerial() {
  const serial = deviceInfo?.serial;
  $('device-sub').textContent = serial ? (serialShown ? serial : maskSerial(serial)) : 'serial number not available';
  const btn = $('btn-serial');
  btn.classList.toggle('hidden', !serial);
  btn.textContent = serialShown ? 'Hide serial' : 'Show serial';
  btn.setAttribute('aria-pressed', String(serialShown));
}

export function toggleSerial() {
  serialShown = !serialShown;
  renderSerial();
}

export function renderDeviceInfo(info) {
  serialShown = false;
  renderSerial();
  const rows = [];
  if (info.color) rows.push(['Color', info.color]);
  if (info.board) rows.push(['Board', info.board]);
  if (info.buildDate) rows.push(['Firmware', info.buildDate]);
  if (info.fwversion) rows.push(['Version', '0x' + info.fwversion.toString(16)]);
  $('device-info').innerHTML = rows
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
    .join('');
  renderFirmwareWarning(info);
}

// Scheda + firmware su cui la calibrazione non è mai partita nei dati
// (firmwareRefusesCalibration): avviso nella scheda del controller, nessun
// blocco. Regione live: il testo si scrive solo quando cambia, e teardown lo
// svuota, così una nuova connessione lo annuncia di nuovo.
export function renderFirmwareWarning(info) {
  const device = { board: info?.board ?? null, fw: info?.fwversion ?? null };
  const on = firmwareRefusesCalibration(device);
  setLive($('fw-warning'), on ? FIRMWARE_WARNING : '');
  $('fw-warning').classList.toggle('hidden', !on);
  if (on) recordEvent('firmware-warning', device);
}
// La riga sull'aggiornamento in coda a un pannello di avvio fallito.
export const withFirmwareLine = (view, device, failedStart) => (failedStart && firmwareRefusesCalibration(device ?? {})
  ? { ...view, lines: [...view.lines, FIRMWARE_UPDATE_LINE] } : view);
