// Gli strumenti che leggono solo gli stick: test di precisione e, in anteprima
// locale, Sensitivity Finder e Gameplay Lab.

import { initGame } from '../game.js';
import { cancelDriftTest, lastDriftResult } from './drift-test.js';
import { closeModal, openModal } from './modals.js';
import { deviceInfo, ds5, ops } from './session.js';
import { sticks, stickSource } from './sticks.js';
import { recordEvent } from './telemetry.js';

// Sensitivity Finder e Gameplay Lab restano disponibili per sviluppo con
// `?preview=1`, ma non fanno parte del prodotto pubblico finché non sono pronti.
// I loro moduli si scaricano solo lì (openPreview): per chiunque altro restano null.
const LOCAL_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const EXPERIMENTAL_PREVIEW = LOCAL_PREVIEW_HOSTS.has(location.hostname)
  && new URLSearchParams(location.search).has('preview');

// Test di precisione: il gioco legge solo gli stick (deps), nessun comando HID.
// I campioni arrivano per input report (stickSource), mai per frame; il
// seriale serve solo alla chiave locale salata di "Previous" (game.js).
const game = initGame({
  getSticks: () => sticks,
  subscribe: fn => stickSource.subscribe(() => fn(sticks, performance.now())),
  getSerial: () => deviceInfo?.serial ?? null,
  isAvailable: () => !!ds5 && !ops.busy,
  onReport: res => recordEvent('game', res),
  showModal: () => openModal('modal-game'),
  hideModal: () => closeModal('modal-game'),
});
export function openGame(bypassGate = false) {
  if (!bypassGate && (!ds5 || ops.busy)) return;
  cancelDriftTest(); // libera la card drift dal suo loop prima di giocare
  game.open(bypassGate);
}

let sensitivityFinder = null;
let playtest = null;
async function loadExperimentalTools() {
  const [{ initSensitivityFinder }, { initPlaytest }] = await Promise.all([
    import('../sensitivity.js'), import('../playtest.js'),
  ]);
  // Sensitivity Finder: usa esclusivamente lo stick destro e conserva il report
  // nel browser. Non modifica la calibrazione e non richiede servizi esterni.
  sensitivityFinder = initSensitivityFinder({
    getSticks: () => sticks,
    isAvailable: () => !!ds5 && !ops.busy,
    getMeasuredRightDrift: () => lastDriftResult
      ? { ...lastDriftResult.right, unstable: lastDriftResult.unstable === true }
      : null,
    showModal: () => openModal('modal-sensitivity'),
    hideModal: () => closeModal('modal-sensitivity'),
  });
  playtest = initPlaytest({
    getSticks: () => sticks,
    isAvailable: () => !!ds5 && !ops.busy,
    showModal: () => openModal('modal-playtest'),
    hideModal: () => closeModal('modal-playtest'),
    onReport: result => recordEvent('playtest', result),
  });
}
function openSensitivityFinder(bypassGate = false) {
  if (!bypassGate && (!ds5 || ops.busy)) return;
  cancelDriftTest();
  sensitivityFinder.open(bypassGate);
}

function openPlaytest(bypassGate = false) {
  if (!bypassGate && (!ds5 || ops.busy)) return;
  cancelDriftTest();
  playtest.open(bypassGate);
}

export function feedPlaytest(now) { playtest?.feedSample(sticks, now); }

// Al teardown: ferma i loop rAF degli strumenti, non solo la classe .hidden.
export function closeTools() {
  game?.close();
  sensitivityFinder?.close();
  playtest?.close();
}

export function updateToolSwitch(mode) {
  for (const button of document.querySelectorAll('[data-tool]')) {
    const active = button.dataset.tool === mode;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

export function switchControllerTool(mode, bypassGate = false) {
  if (mode !== 'calibration' && !EXPERIMENTAL_PREVIEW) return;
  if (!bypassGate && (!ds5 || ops.busy)) return;
  if (mode === 'calibration') {
    sensitivityFinder?.close();
    playtest?.close();
  } else if (!playtest) {
    return; // moduli non ancora arrivati
  } else if (mode === 'sensitivity') {
    playtest.close();
    openSensitivityFinder(bypassGate);
  } else if (mode === 'playtest') {
    sensitivityFinder.close();
    openPlaytest(bypassGate);
  } else return;
  updateToolSwitch(mode);
}

// Preview condivisibile senza HID per controllare gli esperimenti in sviluppo.
// __senseSimulate alimenta gli stick senza un controller collegato.
export async function openPreview() {
  if (!EXPERIMENTAL_PREVIEW) return;
  await loadExperimentalTools();
  for (const element of document.querySelectorAll('[data-experimental]')) element.hidden = false;
  window.__senseSensitivityOpen = () => openSensitivityFinder(true);
  window.__sensePlaytestOpen = () => switchControllerTool('playtest', true);
  if (location.hash === '#sensitivity-demo') openSensitivityFinder(true);
  if (location.hash === '#playtest-demo') switchControllerTool('playtest', true);
}

export function openToolFromTab(mode) { switchControllerTool(mode, EXPERIMENTAL_PREVIEW); }
