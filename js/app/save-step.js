// L'ultimo passo: la calibrazione in RAM non ancora scritta (`unsaved`), il
// blocco che invita a salvarla e il suo promemoria. Disegna anche il blocco di
// Write, ogni volta che write-lock.js dice che è cambiato.

import { revertAdvice, saveCtaFor } from '../ui/outcome.js';
import { openSaveChapter, saveStepSeen } from './calib-events.js';
import { diagNote } from './diag-log.js';
import { $, setLive } from './dom.js';
import { activeModalEl, allModalsClosed, backgroundChanged } from './modals.js';
import { reduceMotion } from './motion.js';
import { OUTCOME_TOP_MARGIN, shownOutcomeView } from './outcome-panel.js';
import { writeLockChanged } from './power-cycle.js';
import { ds5 } from './session.js';
import { createTabFlag } from './tab-flag.js';
import { currentWriteLock, lastCenterView } from './write-lock.js';

export let unsaved = false;
// Quante volte la RAM è cambiata in questa pagina: una misura vale solo per il
// commit dopo cui è stata presa (freshDriftResult, ricontrollo post-range).
export let commitSeq = 0;

// Segno "calibrazione non salvata in questa scheda" in sessionStorage. Non è
// legato a un controller (non se ne conserva nessun identificativo): dopo un
// ricaricamento dice solo che una calibrazione PUÒ essere ancora attiva.
const unsavedFlag = createTabFlag('sense-unsaved-in-tab');
export const markTabUnsaved = on => (on ? unsavedFlag.set() : unsavedFlag.clear());
export const tabUnsavedFlag = () => unsavedFlag.get() === '1';

export function setUnsaved(v) {
  if (v) commitSeq += 1;
  // Con il controller ancora collegato: allo scollegamento la pagina dimentica
  // lo stato, ma il controller non ha salvato nulla.
  if (v !== unsaved && ds5) diagNote('unsaved', { on: v });
  if (v && !unsaved) openSaveChapter({ seen: saveStepInView });
  unsaved = v;
  $('banner-unsaved').classList.toggle('hidden', !v);
  // Il segno per la scheda si alza con la RAM cambiata e si abbassa solo con
  // un salvataggio riuscito: uno scollegamento non prova che sia stata persa.
  if (v) markTabUnsaved(true);
  updateWriteLock();
  if (v) {
    // Ogni nuovo commit riporta l'attenzione sul passo di salvataggio, ma al
    // frame dopo: showOutcome, chiamato subito dopo, deve aver già scritto
    // l'esito sopra, e con un modale aperto si aspetta la sua chiusura.
    saveRevealPending = true;
    requestAnimationFrame(revealSaveStep);
  } else {
    saveRevealPending = false;
    saveAnnounced = false;
    setLive($('save-step-live'), '');
  }
  syncSaveReminder();
}

// Dal test con un DualSense vero: dopo la rapida l'unico invito a salvare era
// un banner in fondo alla pagina, sotto tutte le azioni, e veniva mancato. Ora
// il blocco sta subito sotto l'esito e, quando compare, scorre in vista, fa un
// solo impulso e si annuncia una volta; un promemoria fisso resta finché non
// si salva. Nessuna di queste cose apre il modale di Write da sola.
let saveRevealPending = false;
let saveAnnounced = false;
let saveStepInView = false;

function revealSaveStep() {
  // Con un modale aperto (wizard su "Done", passo di verifica del range) il
  // blocco è dietro il backdrop: ci pensa closeModal alla chiusura.
  if (!saveRevealPending || !unsaved || activeModalEl()) return;
  saveRevealPending = false;
  const el = $('banner-unsaved');
  const lock = currentWriteLock();
  // Con Write spento non si scorre né si richiama l'occhio: il pannello
  // dell'esito spiega cosa fare (e le sue uscite, Guided e recovery, restano
  // in vista), e il blocco sotto dice perché non si può salvare.
  if (lock.mode !== 'disabled') {
    // Esito e passo insieme, se ci stanno: il passo da solo in cima nasconde
    // sotto la topbar il risultato che dà senso al salvataggio.
    const behavior = reduceMotion.matches ? 'auto' : 'smooth';
    const outcome = $('calib-outcome');
    const both = !outcome.classList.contains('hidden') && el.getBoundingClientRect && typeof getComputedStyle === 'function'
      ? el.getBoundingClientRect().bottom - outcome.getBoundingClientRect().top
      : Infinity;
    const reserved = typeof getComputedStyle === 'function'
      ? parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0 : 0;
    if (both <= window.innerHeight - OUTCOME_TOP_MARGIN - reserved - 16) outcome.scrollIntoView?.({ block: 'start', behavior });
    else el.scrollIntoView?.({ block: 'nearest', behavior });
    if (!reduceMotion.matches) {
      el.classList.remove('save-step-cue');
      void el.offsetWidth; // riavvia l'animazione se era già stata applicata
      el.classList.add('save-step-cue');
    }
  }
  if (!saveAnnounced) {
    saveAnnounced = true;
    setLive($('save-step-live'), lock.mode === 'disabled'
      ? 'Calibration not saved. Write is off for this result.'
      : 'Last step: write the calibration to the controller memory. Until you save, it should be lost when the controller turns off.');
  }
}

function syncSaveReminder() {
  const show = unsaved && !saveStepInView && !activeModalEl();
  $('save-reminder').classList.toggle('hidden', !show);
}

// Il promemoria non resta sopra il backdrop di un modale.
backgroundChanged.on(syncSaveReminder);
// Un commit arrivato a modale aperto: il passo di salvataggio si mostra ora.
allModalsClosed.on(revealSaveStep);

export function goToSaveStep() {
  const el = $('banner-unsaved');
  el.scrollIntoView?.({ block: 'center', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  const btn = $('btn-flash');
  (btn.disabled ? el : btn).focus?.({ preventScroll: true });
}

// Il promemoria compare solo quando il blocco è fuori vista. Senza
// IntersectionObserver (DOM finto dei test) resta visibile finché si è in
// `unsaved`: meglio un promemoria di troppo che nessuno.
export function watchSaveStep() {
  $('banner-unsaved').addEventListener('animationend', event => {
    if (event.animationName === 'saveCue') $('banner-unsaved').classList.remove('save-step-cue');
  });
  if (typeof IntersectionObserver !== 'function') return;
  new IntersectionObserver(entries => {
    saveStepInView = entries[entries.length - 1].isIntersecting;
    if (saveStepInView) saveStepSeen();
    syncSaveReminder();
  }, { rootMargin: '-64px 0px 0px 0px' }).observe($('banner-unsaved'));
}

writeLockChanged.on(updateWriteLock);
export function updateWriteLock() {
  const lock = currentWriteLock();
  $('btn-flash').disabled = lock.mode === 'disabled';
  // Il blocco di salvataggio segue il blocco di Write: spento, cambia aspetto
  // (chiaro, bordo tratteggiato) e titolo, così la sua evidenza non fa mai
  // sembrare cliccabile un Write bloccato; il motivo resta in #banner-lock.
  $('banner-unsaved').dataset.lock = lock.mode;
  // Invito a salvare nel pannello dell'esito: solo esito buono, non salvato,
  // Write libero. Attributo, non un nuovo innerHTML: il pannello è una live
  // region e riscriverlo lo farebbe annunciare di nuovo.
  $('calib-outcome').dataset.save = saveCtaFor({ view: shownOutcomeView, unsaved, lockMode: lock.mode }) ? 'on' : 'off';
  $('save-step-kicker').textContent = lock.mode === 'disabled' ? 'Not ready to save' : 'Last step';
  $('save-step-title').textContent = lock.mode === 'disabled' ? 'Saving is off for this result' : 'Save it to the controller';
  // Prima → dopo in forma corta (solo la percentuale): il dettaglio dei passi
  // del reticolo è già nel pannello dell'esito subito sopra.
  const pct = text => String(text).split(' · ')[0];
  const numbers = (lastCenterView?.sticks ?? []).filter(r => r.after)
    .map(r => `${r.side} ${r.before ? `${pct(r.before)} → ` : ''}${pct(r.after)}`);
  $('save-step-numbers').textContent = numbers.join('   ·   ');
  $('save-step-numbers').classList.toggle('hidden', numbers.length === 0);
  $('save-reminder-text').textContent = lock.mode === 'disabled'
    ? 'Not saved · Write is off'
    : lock.mode === 'guarded' ? 'Not saved yet · check the result first' : 'Calibration not saved yet';
  $('btn-save-reminder').textContent = lock.mode === 'disabled' ? 'See why' : 'Write to memory';
  const note = $('banner-lock');
  const shown = lock.reasons.filter(r => r.mode === lock.mode);
  if (lock.mode === 'allowed' || !shown.length) {
    note.textContent = '';
    note.classList.add('hidden');
  } else {
    note.textContent = (lock.mode === 'disabled' ? 'Write is off: ' : 'Check before saving: ') + shown.map(r => r.text).join(' ');
    note.classList.remove('hidden');
  }
  return lock;
}

export function unsavedOnExitMessage(nv) {
  const off = revertAdvice(nv);
  return 'The calibration was never written to memory. '
    + (off ?? 'We haven’t confirmed whether disconnecting discards it: run the drift test when you reconnect.');
}
