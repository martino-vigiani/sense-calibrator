// La radice della pagina: collega i bottoni ai moduli e li avvia. Qui non c'è
// logica né stato; docs/ARCHITECTURE.md dice dove sta ogni cosa.

import { extractStableSamples } from './calib/measure.js';
import { watchA11yState } from './app/aria-sync.js';
import { closeSaveChapter } from './app/calib-events.js';
import { askToDisconnect, boot, connect, rebootController } from './app/connection.js';
import { showNoticeIfNeeded, watchConsentBoxes } from './app/consent.js';
import { toggleSerial } from './app/device-card.js';
import { diag } from './app/diag-log.js';
import {
  cancelDiagSend, closeDiagPanel, downloadDiag, hideDiagOffer, openDiagSend, sendDiag, startDiag, stopDiag,
  toggleDiagPanel,
} from './app/diag-panel.js';
import { dialL, dialR, dialRangeL, dialRangeR, dialWizL, dialWizR, watchDials } from './app/dials.js';
import { $ } from './app/dom.js';
import { startDriftTest } from './app/drift-test.js';
import { cancelFlash, doFlash, openFlashModal, syncFlashAck } from './app/flash.js';
import {
  cancelWizard, interruptWizard, openWizard, wizardEscape, wizardNext, wizardOffersQuick,
} from './app/guided-flow.js';
import { copyLink, shareLink } from './app/hero.js';
import { watchLanguage } from './app/language.js';
import { CALIB_STORE_KEY, storageRead } from './app/local-store.js';
import { closeModal, trapTab } from './app/modals.js';
import { calibrationAllowed } from './app/nv.js';
import { emitLandings } from './app/observers.js';
import { confirmPoweredOff } from './app/previous-state.js';
import { cancelQuickCalibration, openQuick, openQuickRecovery, quickCalibrate } from './app/quick-flow.js';
import { cancelRangeIntro, finishRange, interruptRange, openRange, startRange } from './app/range-flow.js';
import { goToSaveStep, markTabUnsaved, unsaved, watchSaveStep } from './app/save-step.js';
import { ops } from './app/session.js';
import { setSticks, waitForStable } from './app/sticks.js';
import { syncBusyTitle } from './app/tab-title.js';
import { sentEvents } from './app/telemetry.js';
import { openGame, openPreview, openToolFromTab, switchControllerTool, updateToolSwitch } from './app/tools.js';
import { traceStates, traceVisibility } from './app/traces.js';
import { currentWriteLock } from './app/write-lock.js';

/* --------- controller --------- */

$('btn-connect').addEventListener('click', connect);
$('btn-share-link')?.addEventListener('click', shareLink);
$('btn-copy-link')?.addEventListener('click', copyLink);
$('btn-disconnect').addEventListener('click', askToDisconnect);
$('btn-reboot').addEventListener('click', rebootController);
$('btn-serial').addEventListener('click', toggleSerial);

/* --------- esito e salvataggio --------- */

function runOutcomeAction(action) {
  if (action === 'guided') $('btn-wizard').click();
  else if (action === 'range') $('btn-range').click();
  else if (action === 'quick') $('btn-quick').click();
  else if (action === 'retest') startDriftTest();
  else if (action === 'recovery') openQuickRecovery();
  else if (action === 'restart') rebootController();
  else if (action === 'powered-off') confirmPoweredOff();
  else if (action === 'write') openFlashModal('block');
}

$('calib-outcome').addEventListener('click', event => {
  const action = event.target?.closest?.('[data-outcome-action]')?.dataset.outcomeAction;
  if (action) runOutcomeAction(action);
});
$('btn-session-dismiss').addEventListener('click', () => {
  markTabUnsaved(false);
  $('banner-session').classList.add('hidden');
});

$('btn-flash').addEventListener('click', () => openFlashModal('block'));
// Dal promemoria: con Write spento porta al blocco che spiega perché, e
// altrimenti apre lo stesso modale di Write, con le stesse guardie.
$('btn-save-reminder').addEventListener('click', () => {
  if (currentWriteLock().mode === 'disabled') goToSaveStep();
  else openFlashModal('reminder');
});
$('flash-ack').addEventListener('change', syncFlashAck);
$('btn-flash-cancel').addEventListener('click', cancelFlash);
$('btn-flash-go').addEventListener('click', doFlash);

/* --------- calibrazioni --------- */

$('btn-retest').addEventListener('click', () => startDriftTest());

$('btn-quick').addEventListener('click', openQuick);
$('btn-quick-cancel').addEventListener('click', cancelQuickCalibration);
$('btn-quick-go').addEventListener('click', () => quickCalibrate());
$('btn-quick-alt').addEventListener('click', () => quickCalibrate({ anyway: true }));

$('btn-wizard').addEventListener('click', () => (calibrationAllowed() ? openWizard() : undefined));
$('btn-wizard-cancel').addEventListener('click', cancelWizard);
$('btn-wizard-next').addEventListener('click', wizardNext);
$('btn-wizard-escape').addEventListener('click', wizardEscape);

$('btn-range').addEventListener('click', () => (calibrationAllowed() ? openRange() : undefined));
$('btn-range-done').addEventListener('click', finishRange);
$('btn-range-start').addEventListener('click', startRange);
$('btn-range-cancel').addEventListener('click', cancelRangeIntro);

/* --------- strumenti --------- */

$('btn-game').addEventListener('click', () => openGame());
$('btn-sensitivity').addEventListener('click', () => switchControllerTool('sensitivity'));
$('btn-playtest').addEventListener('click', () => switchControllerTool('playtest'));
$('btn-sensitivity-exit').addEventListener('click', () => updateToolSwitch('calibration'));
$('btn-playtest-exit').addEventListener('click', () => switchControllerTool('calibration', true));
for (const button of document.querySelectorAll('[data-tool]')) {
  button.addEventListener('click', () => openToolFromTab(button.dataset.tool));
}

/* --------- pagina: background e uscita --------- */

document.addEventListener('visibilitychange', syncBusyTitle);
document.addEventListener('visibilitychange', traceVisibility);
traceVisibility();

// Uscita dalla pagina con una calibrazione non salvata: chiude il periodo come
// 'left'. pagehide, non beforeunload (che può essere annullato dall'avviso qui
// sotto) né visibilitychange (una tab in background non è un'uscita).
window.addEventListener('pagehide', () => {
  // L'uscita può avvenire fra due click o con un comando in volo: la pagina
  // nuova deve trovare subito il blocco, anche se questa va nella BFCache.
  interruptWizard({ now: true });
  interruptRange({ now: true });
  closeSaveChapter('left', { now: true });
  emitLandings('left', { now: true });
});

// Avviso solo se c'è qualcosa da perdere che si potrebbe salvare: una
// calibrazione in corso, o una non salvata con Write libero. Con Write spento
// o protetto (esito da controllare) l'avviso spingerebbe a salvarla; i blocchi
// sopravvivono comunque al ricaricamento.
window.addEventListener('beforeunload', e => {
  if (ops.busy || (unsaved && currentWriteLock().mode === 'allowed')) { e.preventDefault(); e.returnValue = ''; }
});

/* --------- registrazione diagnostica --------- */

$('btn-diag-open').addEventListener('click', toggleDiagPanel);
$('btn-diag-close').addEventListener('click', closeDiagPanel);
$('btn-diag-start').addEventListener('click', () => startDiag());
$('btn-diag-stop').addEventListener('click', stopDiag);
$('btn-diag-download').addEventListener('click', downloadDiag);
$('btn-diag-send').addEventListener('click', openDiagSend);
$('btn-diag-offer-send').addEventListener('click', openDiagSend);
$('btn-diag-offer-dismiss').addEventListener('click', () => hideDiagOffer('dismissed'));
$('btn-diag-send-go').addEventListener('click', () => sendDiag());
$('btn-diag-send-cancel').addEventListener('click', cancelDiagSend);

/* --------- tastiera --------- */

// Esc chiude solo ciò che è annullabile senza lasciare il controller in uno
// stato inconsistente: mai durante una calibrazione (`busy`), e sul range solo
// nel passo introduttivo, prima di rangeBegin (una sessione aperta va chiusa
// con rangeEnd, non abbandonata: allora Cancel è nascosto ed Esc non fa nulla).
const ESC_DISMISS = {
  'modal-range': 'btn-range-cancel',
  'modal-quick': 'btn-quick-cancel',
  'modal-wizard': 'btn-wizard-cancel',
  'modal-flash': 'btn-flash-cancel',
  'modal-game': 'btn-game-exit',
  'modal-sensitivity': 'btn-sensitivity-exit',
  'modal-playtest': 'btn-playtest-exit',
  'modal-diag-send': 'btn-diag-send-cancel',
};

document.addEventListener('keydown', trapTab);
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || ops.busy) return;
  for (const [modalId, btnId] of Object.entries(ESC_DISMISS)) {
    const modal = $(modalId);
    if (modal.classList.contains('hidden')) continue;
    const btn = $(btnId);
    // Esc chiude e basta: sulla proposta di Quick il cancel del wizard la avvierebbe.
    if (modalId === 'modal-wizard' && wizardOffersQuick()) { closeModal(modalId); return; }
    // il cancel del wizard sparisce a procedura avviata: allora Esc non fa nulla
    if (btn && !btn.disabled && !btn.classList.contains('hidden')) btn.click();
    return;
  }
});

/* --------- avvio --------- */

watchDials();
watchA11yState();
watchSaveStep();
watchConsentBoxes();
watchLanguage();
showNoticeIfNeeded();
boot();

/* --------- hook di sviluppo --------- */

// Simula la posizione degli stick senza controller.
window.__senseSimulate = (lx, ly, rx, ry) => { setSticks({ lx, ly, rx, ry }); };
window.__senseExtractStable = extractStableSamples;
window.__senseWaitForStable = waitForStable;
// Storico locale delle calibrazioni (telemetria per futura calibrazione ML).
window.__senseCalibSessions = () => JSON.parse(storageRead(CALIB_STORE_KEY, '[]'));
// Il report diagnostico com'è ora (lo stesso che Download JSON salverebbe).
window.__senseDiagnostics = () => (diag.started ? diag.report(performance.now()) : null);
// Eventi v2 di questa pagina con il loro stato (queued, sending, sent, failed,
// discarded). Solo memoria: ricaricare la pagina li perde.
window.__senseTelemetryV2 = sentEvents;
// Tracce di questa pagina: numeri e stato, mai i contenuti.
window.__senseTraces = traceStates;
window.__senseDials = { dialL, dialR, dialWizL, dialWizR, dialRangeL, dialRangeR };
// Apre il gioco bypassando il gate isAvailable: utile per testare senza controller
// in coppia con __senseSimulate.
window.__senseGameOpen = () => openGame(true);

openPreview();
