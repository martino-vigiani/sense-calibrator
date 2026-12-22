// Il controller collegato e l'operazione in corso: chi è (`ds5`, null senza
// controller), cosa ha detto di sé, la sua chiave locale e il cancello che
// ammette una sola operazione HID alla volta. Scrive solo connection.js,
// attraverso le funzioni qui sotto; tutti gli altri leggono.

import { createOpGate } from '../calib/ops.js';

export let ds5 = null;
export let deviceInfo = null;

// Una operazione HID alla volta (ex flag `busy`): vedi js/calib/ops.js.
export const ops = createOpGate();

// Chiave locale del controller collegato (null se il seriale non è leggibile).
export let deviceKey = null;

export function attachController(controller) { ds5 = controller; }
export function describeController(info) { deviceInfo = info; }
export function identifyController(key) { deviceKey = key; }
export function detachController() { ds5 = null; }
export function forgetController() {
  ds5 = null;
  deviceInfo = null;
  deviceKey = null;
}

// Scheda e firmware come li portano eventi e pannelli.
export const currentDevice = () => ({ board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null });

// Sale casuale per pagina: la chiave non è confrontabile tra pagine né
// riconducibile al seriale, e non esce mai dal browser.
const DEVICE_KEY_SALT = crypto.getRandomValues?.(new Uint8Array(16)) ?? null;

export async function localDeviceKey(rawSerial) {
  const serial = String(rawSerial ?? '').replace(/\0/g, '').trim();
  if (!serial || !DEVICE_KEY_SALT || !crypto.subtle) return null;
  try {
    const text = new TextEncoder().encode(serial);
    const buf = new Uint8Array(DEVICE_KEY_SALT.length + text.length);
    buf.set(DEVICE_KEY_SALT);
    buf.set(text, DEVICE_KEY_SALT.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}
