// Collegare, scollegare e riavviare il controller. `teardown` è l'unico punto
// in cui la pagina dimentica un controller: ogni modulo con stato per
// dispositivo offre qui il suo `forget…`.

import { DS5, DS5_PID, HID_FILTERS, isOldFirmware, POISONED_MESSAGE, SONY_VID } from '../ds5.js';
import { MARK } from '../trace/marks.js';
import { clearBattery } from './battery.js';
import { calTimeline, closeSaveChapter } from './calib-events.js';
import { renderDeviceInfo, renderFirmwareWarning } from './device-card.js';
import { diagNote } from './diag-log.js';
import { autoStartDiag, noteDiagDisconnect } from './diag-panel.js';
import { $, log, setLive, toast } from './dom.js';
import { forgetDrift, startDriftTest } from './drift-test.js';
import { flashing, forgetFlash } from './flash.js';
import { forgetWizard, interruptWizard } from './guided-flow.js';
import {
  setConnChip, setConnecting, showConnectError, showConnectHelp, showHeroError, showUnsupported,
} from './hero.js';
import { onInputReport } from './input-router.js';
import { startDrawing } from './live-view.js';
import { activeModalEl, closeAllModals, forgetReturnFocus } from './modals.js';
import {
  forgetNv, lastNvStatus, NV_PENDING_MESSAGE, NV_UNKNOWN_STATE_MESSAGE, NV_UNLOCKED_MESSAGE, refreshNv, setNvChip,
} from './nv.js';
import { forgetObservations } from './observers.js';
import { clearOutcome } from './outcome-panel.js';
import { clearPowerCycle, powerCycleApplies, writeLockChanged } from './power-cycle.js';
import {
  noteLostSave, reapplyCenterWriteLock, reapplyLostSave, reapplyPowerCycle, reapplyRangeWriteLock,
} from './previous-state.js';
import { forgetQuick } from './quick-flow.js';
import { forgetRange, interruptRange } from './range-flow.js';
import { setUnsaved, tabUnsavedFlag, unsaved, unsavedOnExitMessage } from './save-step.js';
import {
  attachController, describeController, detachController, deviceKey, ds5, forgetController, identifyController,
  localDeviceKey, ops,
} from './session.js';
import { centerSticks, pageClock } from './sticks.js';
import { syncBusyTitle } from './tab-title.js';
import { recordEvent } from './telemetry.js';
import { closeTools } from './tools.js';
import { markTrace, traceCommand, traceConnected, traceDisconnected } from './traces.js';
import { currentWriteLock, forgetOutcomes } from './write-lock.js';

// Il DS5 ha smesso di rispondere (timeout): nessun altro comando su questa
// connessione. Se il comando appeso era un commit la RAM (o la NVS) può essere
// cambiata, quindi lo stato "non salvato" si alza per prudenza.
function onControllerPoisoned(controller, error) {
  if (ds5 !== controller) return;
  markTrace(controller, MARK.POISONED);
  if (error.committed) setUnsaved(true);
  setNvChip({ status: 'poisoned' });
  writeLockChanged.emit();
  log(`Controller not responding: ${error.message}.`);
  // Durante il flash il messaggio giusto è quello sullo stato della memoria,
  // mostrato da doFlash.
  if (!flashing) toast(POISONED_MESSAGE, 8000, { alert: true });
}

const isDualSense = device => device?.vendorId === SONY_VID && device?.productId === DS5_PID;
const isUsbDevice = device => !new DS5(device).isBluetooth();

export async function connect() {
  if (!navigator.hid) {
    showHeroError('<b>WebHID not available.</b> Use Chrome or Edge: Safari and Firefox don’t support access to HID devices.');
    return;
  }
  if (adopting) return;
  const previousFocus = document.activeElement;
  $('hero-error').classList.add('hidden');
  setLive($('hero-error'), '', { html: true });
  setLive($('connect-help-status'), '');
  $('connect-help').classList.add('hidden');
  try {
    const devices = await navigator.hid.requestDevice({ filters: HID_FILTERS });
    // Selettore vuoto o chiuso senza scegliere: il browser non dice quale dei
    // due, quindi la lista vale per entrambi.
    if (devices.length === 0) {
      showConnectHelp('No controller was selected. If yours was missing, try the checks below.');
      return;
    }
    await adopt(devices.find(isUsbDevice) ?? devices[0], { explicit: true, previousFocus });
  } catch (error) {
    showConnectError(error);
    log(`Connection error: ${error.name ? `${error.name}: ` : ''}${error.message || error}`);
  }
}

// Un solo adopt alla volta: auto-connessione al boot, evento `connect` e click
// su Connect arrivavano tutti qui, e due adopt paralleli producevano due eventi
// connect e due catene di test drift. `aborted` lo alza la disconnessione del
// dispositivo in corso di adozione, anche prima che diventi `ds5`.
let adopting = null; // { device, aborted }
let autoDriftTimer = null;

async function adopt(device, { explicit = false, previousFocus = document.activeElement } = {}) {
  if (adopting || (ds5 && ds5.device === device)) return;
  const attempt = { device, aborted: false };
  adopting = attempt;
  setConnecting(true);
  try {
    if (!device.opened) await device.open();
    if (attempt.aborted) return;
    const candidate = new DS5(device, log, {
      timers: pageClock,
      onPoison: error => onControllerPoisoned(candidate, error),
      onCommand: (step, command, value) => traceCommand(candidate, step, command, value),
    });

    if (candidate.isBluetooth()) {
      await candidate.close();
      showHeroError('<b>Controller on Bluetooth.</b> Calibration requires a <b>USB cable</b> connection: plug it in and try again.');
      return;
    }

    attachController(candidate);
    traceConnected();
    startDrawing();
    log(`Connected: ${device.productName}`);
    setConnChip(true);

    device.oninputreport = onInputReport;

    // Info dispositivo e stato NVS: solo letture. Dopo ogni await il
    // controller può essere stato scollegato (teardown ha già mostrato la
    // hero): allora questo adopt non tocca più nulla.
    const info = await candidate.getInfo();
    if (ds5 !== candidate) return;
    describeController(info);
    renderDeviceInfo(info);
    diagNote('connect', { board: info.board, fw: info.fwversion });
    autoStartDiag();
    const key = await localDeviceKey(info.serial);
    if (ds5 !== candidate) return;
    identifyController(key);
    calTimeline.connected(key);
    const nv = await refreshNv();
    if (ds5 !== candidate) return;
    reapplyCenterWriteLock();
    reapplyRangeWriteLock(key);
    reapplyPowerCycle();
    reapplyLostSave(key);

    // La connessione esplicita porta al test, salvo una nuova scelta di link
    // durante l'I/O. Quella automatica sposta solo il fuoco rimasto nella
    // vista che stiamo nascondendo: BODY e le altre parti della pagina restano.
    const active = document.activeElement;
    const inHero = $('view-hero').contains?.(active) === true;
    const choseAnotherLink = active?.tagName === 'A' && active !== previousFocus;
    const handoffFocus = explicit
      ? !choseAnotherLink && (inHero || active === document.body || active === $('btn-connect'))
      : inHero;
    $('view-hero').classList.add('hidden');
    $('view-device').classList.remove('hidden');
    $('hero-error').classList.add('hidden');
    $('connect-help').classList.add('hidden');
    if (handoffFocus && !activeModalEl()) $('drift-card').focus();

    recordEvent('connect', {
      color: info.color ?? null,
      build: info.buildDate ?? null,
    });

    if (nv?.status === 'unlocked') {
      log(NV_UNLOCKED_MESSAGE);
      toast(NV_UNLOCKED_MESSAGE, 8000);
    } else if (nv?.status === 'pending_reboot') {
      toast(NV_PENDING_MESSAGE, 6000);
    } else if (nv?.status !== 'locked') {
      log(`NVS status: ${nv?.status ?? 'n/a'}. ${NV_UNKNOWN_STATE_MESSAGE}`);
    }
    if (isOldFirmware(info.buildDate)) log(`Old firmware (${info.buildDate}): calibration will ask for confirmation.`);

    // test drift automatico dopo un breve assestamento; il timer è di questa
    // connessione e teardown lo cancella.
    autoDriftTimer = setTimeout(() => {
      autoDriftTimer = null;
      if (ds5 === candidate) startDriftTest(true);
    }, 900);
  } finally {
    if (adopting === attempt) adopting = null;
    setConnecting(false);
  }
}

function teardown(message = null) {
  // Prima di chiudere i modali e togliere la vista del controller: il loro
  // owner gestisce la chiusura, poi riprendiamo solo il fuoco che scompariva.
  const active = document.activeElement;
  const restoreConnectFocus = $('view-device').contains?.(active) === true
    || [...document.querySelectorAll('.modal')].some(modal => modal.contains?.(active));
  // Prima di azzerare lo stato: il blocco di Write letto qui è ancora quello
  // del controller che se ne va.
  // Fra due click non c'è una promise in attesa: il catch non vedrà lo stacco.
  interruptWizard();
  interruptRange();
  // Una calibrazione salvabile mai scritta: al ricollegamento dello stesso
  // controller il pannello lo dice (unsavedLostView). Letto prima di azzerare.
  if (unsaved && currentWriteLock().mode === 'allowed') noteLostSave(deviceKey);
  closeSaveChapter('disconnected');
  forgetObservations();
  calTimeline.disconnected();
  noteDiagDisconnect();
  const hadUnsaved = unsaved;
  const nvAtExit = lastNvStatus;
  forgetController();
  traceDisconnected();
  forgetFlash();
  renderFirmwareWarning(null);
  forgetRange();
  if (adopting) adopting.aborted = true;
  clearTimeout(autoDriftTimer);
  autoDriftTimer = null;
  forgetDrift();
  // Stato per dispositivo: niente deve sopravvivere al controller che l'ha
  // prodotto (i quadranti disegnavano l'ultima posizione, il verdetto drift
  // del vecchio controller veniva confrontato col nuovo).
  centerSticks();
  forgetWizard();
  forgetQuick();
  forgetReturnFocus();
  ops.reset();
  // L'esito e il blocco di Write sono del controller che se ne va.
  forgetOutcomes();
  clearOutcome();
  setConnChip(false);
  forgetNv();
  clearBattery();
  setUnsaved(false);
  closeTools();
  closeAllModals();
  $('view-device').classList.add('hidden');
  $('view-hero').classList.remove('hidden');
  if (restoreConnectFocus && !activeModalEl()) $('btn-connect').focus();
  if (message) toast(message);
  // La calibrazione in RAM non è stata scritta. Cosa faccia lo scollegamento
  // (H11) non è verificato: il testo non promette né che sia persa né che resti.
  if (hadUnsaved) toast(unsavedOnExitMessage(nvAtExit), 10000);
  syncBusyTitle();
}

// Disconnect chiede conferma come Restart: con una calibrazione non salvata o
// in corso l'utente perde lavoro, e cosa fa lo scollegamento non è verificato.
export function askToDisconnect() {
  if (ops.busy && !confirm('A calibration is running. Disconnecting now interrupts it. Disconnect anyway?')) return;
  // Con una sessione lasciata aperta, scollegare NON è lo spegnimento che serve:
  // il blocco resta e il testo lo dice invece di lasciarlo intendere.
  if (!ops.busy && powerCycleApplies()) {
    if (!confirm('This controller was left in the middle of a calibration pass. Disconnecting doesn’t turn it off: '
      + 'it will still need a restart (Restart button, or hold PS for 10 s) before you can calibrate or save. '
      + (unsaved ? 'The calibration on it hasn’t been written to memory either. ' : '')
      + 'Disconnect anyway?')) return;
    return disconnect();
  }
  if (!ops.busy && unsaved && !confirm('This calibration hasn’t been written to memory, and disconnecting won’t save it. '
    + 'We haven’t confirmed whether disconnecting discards it. Disconnect anyway?')) return;
  return disconnect();
}

async function disconnect() {
  if (ds5) {
    const d = ds5;
    detachController();
    await d.close().catch(() => {});
  }
  teardown();
  log('Disconnected.');
}

export async function rebootController() {
  if (!ds5 || ops.busy) return;
  // Un controller avvelenato non riceve più comandi: il riavvio va fatto a mano.
  if (ds5.poisoned) { toast(POISONED_MESSAGE, 7000); return; }
  if (unsaved && !confirm('You have an unsaved calibration: restarting the controller will lose it. Continue?'))
    return;
  const controller = ds5;
  // Il blocco "sessione aperta" si toglie solo con una prova che il riavvio è
  // avvenuto: la disconnessione HID di QUESTO controller entro pochi secondi
  // dal comando (vedi il listener 'disconnect'). Un invio rifiutato a
  // dispositivo aperto non ha riavviato nulla e il blocco resta. Il segno si
  // mette prima dell'invio: la disconnessione può arrivare prima che reboot()
  // ritorni. Se il riavvio c'è stato ma il blocco restasse per errore, il
  // prossimo calibBegin (senza riparazione) verrebbe rifiutato: mai un commit.
  rebootPending = { controller, at: performance.now() };
  diagNote('start', { op: 'restart' });
  const { sent } = await controller.reboot();
  diagNote('restart', { sent });
  if (sent) calTimeline.op('power-cycle');
  if (ds5 !== controller) {
    toast('Controller restarting: reconnect it once it has powered off.', 5000);
    return;
  }
  if (!sent) {
    rebootPending = null;
    log('Restart not sent: the controller refused the command and is still connected.');
    toast('The restart didn’t reach the controller. Hold PS for 10 s until the light goes out, then turn it on again.', 8000, { alert: true });
    return;
  }
  toast('Restart sent: reconnect the controller once it has powered off.', 5000);
  // la disconnessione fisica arriverà dall'evento hid
}

// Finestra entro cui una disconnessione conta come prova del riavvio.
const REBOOT_DISCONNECT_WINDOW_MS = 5000;
let rebootPending = null; // { controller, at }
function rebootConfirmedBy(controller) {
  const pending = rebootPending;
  if (!pending || pending.controller !== controller) return false;
  rebootPending = null;
  return performance.now() - pending.at <= REBOOT_DISCONNECT_WINDOW_MS;
}

export async function boot() {
  // Una calibrazione di un caricamento precedente di questa scheda, mai
  // scritta né scartata di sicuro: può essere ancora attiva sul controller.
  if (tabUnsavedFlag()) $('banner-session').classList.remove('hidden');
  if (!navigator.hid) {
    showUnsupported();
    if (location.protocol === 'file:') {
      showHeroError('<b>Opened from file://.</b> WebHID needs a secure context: serve the folder over HTTP (e.g. <code>python3 -m http.server</code>).');
    }
    return;
  }
  setConnecting(false);

  navigator.hid.addEventListener('disconnect', e => {
    if (adopting && e.device === adopting.device) adopting.aborted = true;
    if (ds5 && e.device === ds5.device) {
      // Disconnessione subito dopo un Restart inviato: il riavvio è avvenuto e
      // ha chiuso la sessione lasciata aperta.
      if (rebootConfirmedBy(ds5) && powerCycleApplies())
        clearPowerCycle('Restart confirmed by the disconnect: the restart should have closed the calibration pass left open (a session still open would be refused, never committed).', ds5, deviceKey, 'restart');
      log('Controller disconnected.');
      teardown('Controller disconnected.');
    }
  });

  // Un controller già autorizzato che torna (riavvio, cavo ricollegato) si
  // riaggancia da solo, senza passare dal selettore del browser.
  navigator.hid.addEventListener('connect', e => {
    if (ds5 || adopting || !isDualSense(e.device)) return;
    log('DualSense reconnected: connecting automatically…');
    adopt(e.device).catch(autoConnectFailed);
  });

  // riconnessione automatica se il permesso è già stato concesso; tra più
  // DualSense autorizzati si preferisce quello via USB
  try {
    const devices = (await navigator.hid.getDevices()).filter(isDualSense);
    const known = devices.find(isUsbDevice) ?? devices[0];
    if (known) {
      log('DualSense already authorized: connecting automatically…');
      await adopt(known);
    }
  } catch (error) {
    autoConnectFailed(error);
  }
}

// Un'apertura fallita (controller tenuto da Steam o da un'altra tab) prima
// finiva solo nel log: la hero restava muta.
function autoConnectFailed(error) {
  log(`Auto-connection failed: ${error.name ? `${error.name}: ` : ''}${error.message || error}`);
  if (ds5) return;
  showConnectError(error);
}
