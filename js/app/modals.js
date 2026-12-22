// Apertura e chiusura dei modali, e il fuoco: qui e in nessun altro posto.

import { $ } from './dom.js';
import { reduceMotion } from './motion.js';
import { createSignal } from './signal.js';

// L'entrata era animata e l'uscita no: il modale spariva di colpo. L'uscita
// ora è simmetrica ma più corta (l'utente ha già deciso), e `display:none`
// arriva solo a animazione finita. Uguale a --motion-fast in css/style.css.
const MODAL_CLOSE_MS = 160;
const closeTimers = new Map();
const modalReturnFocus = new Map();
// I bottoni a cui tornare spariscono con la vista del controller.
export const forgetReturnFocus = () => modalReturnFocus.clear();

// Un elemento conta come focalizzabile solo se è davvero visibile: il filtro
// sulla sola classe `.hidden` dell'elemento lasciava passare i bottoni con un
// antenato nascosto (#game-intro, #game-report-actions), e il primo/ultimo
// elemento della trappola poteva essere invisibile.
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function isShown(el) {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
  // Senza checkVisibility (browser vecchi, DOM finto dei test): risale gli
  // antenati cercando `.hidden` o l'attributo `hidden`.
  for (let node = el; node && node.classList; node = node.parentNode) {
    if (node.classList.contains('hidden') || node.hidden) return false;
  }
  return true;
}

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter(el => !el.disabled && isShown(el));
}

export function activeModalEl() {
  return [...document.querySelectorAll('.modal[aria-modal="true"]')]
    .find(modal => !modal.classList.contains('hidden') && !modal.classList.contains('closing')) ?? null;
}

// Ripiego del fuoco: il pannello ha tabindex=-1. Serve quando nel modale non
// c'è nulla di attivo (range all'apertura, con Done disabilitato) o quando il
// bottone che aveva il fuoco viene disabilitato o nascosto (rapida e wizard in
// corsa, Start del gioco): senza, il fuoco cadeva su BODY, fuori dal modale.
function focusPanel(modal) {
  const panel = modal.querySelector('.modal-panel');
  (panel ?? modal).focus?.({ preventScroll: true });
}

function focusInitial(modal) {
  // `data-autofocus` vince sul primo elemento: WS5 lo mette su Cancel quando
  // il risultato è a rischio e su Close per una partenza già centrata, e
  // quando è su più elementi vince il primo visibile nell'ordine del DOM
  // (Cancel viene prima di "Calibrate now"). Così la rapida non apre più sul
  // checkbox della telemetria, dove Spazio spegneva la condivisione.
  const preferred = [...modal.querySelectorAll('[data-autofocus]')]
    .find(el => !el.disabled && isShown(el));
  const target = preferred ?? visibleFocusables(modal)[0];
  if (target) target.focus({ preventScroll: true });
  else focusPanel(modal);
}

// Riporta il fuoco nel modale se l'elemento attivo non è più raggiungibile:
// disabilitato, nascosto, o fuori dal modale (BODY dopo un disable).
function keepFocusInModal(modal) {
  const active = document.activeElement;
  const panel = modal.querySelector('.modal-panel');
  if (active && active !== document.body && modal.contains?.(active)
      && (active === panel || (!active.disabled && isShown(active)))) return;
  focusPanel(modal);
}

let focusWatch = null;
function watchModalFocus(modal) {
  focusWatch?.disconnect();
  focusWatch = null;
  if (!modal || typeof MutationObserver !== 'function') return;
  // Il disable del bottone attivo non genera eventi di fuoco affidabili:
  // si osservano gli attributi che lo tolgono di mezzo.
  focusWatch = new MutationObserver(() => {
    if (activeModalEl() === modal) keepFocusInModal(modal);
  });
  focusWatch.observe(modal, { subtree: true, attributes: true, attributeFilter: ['disabled', 'class', 'hidden'] });
}

// La pagina sotto è stata coperta o scoperta; l'ultimo modale è uscito.
export const backgroundChanged = createSignal();
export const allModalsClosed = createSignal();

function updateBackgroundInert() {
  const hasModal = [...document.querySelectorAll('.modal[aria-modal="true"]')]
    .some(modal => !modal.classList.contains('hidden') && !modal.classList.contains('closing'));
  // Anche header e avviso telemetria: sono fuori da main, e senza inert Tab e
  // screen reader potevano raggiungerli sotto il backdrop del modale.
  document.querySelector('header')?.toggleAttribute('inert', hasModal);
  document.querySelector('main')?.toggleAttribute('inert', hasModal);
  document.querySelector('footer')?.toggleAttribute('inert', hasModal);
  $('telemetry-notice')?.toggleAttribute('inert', hasModal);
  backgroundChanged.emit();
}

export function trapTab(e) {
  const activeModal = activeModalEl();
  if (e.key === 'Tab' && activeModal) {
    // Trappola completa: con zero elementi, o con il fuoco sul pannello o
    // fuori dal modale, Tab non esce mai verso header, avviso o BODY.
    const focusable = visibleFocusables(activeModal);
    const active = document.activeElement;
    const index = focusable.indexOf(active);
    if (!focusable.length) { e.preventDefault(); focusPanel(activeModal); return; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (index === -1) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    return;
  }
}

export function openModal(id) {
  const el = $(id);
  // riapertura durante la chiusura: annulla il timer, o `hidden` arriverebbe dopo
  clearTimeout(closeTimers.get(el));
  closeTimers.delete(el);
  el.classList.remove('closing', 'hidden');
  // Riaprire un modale già aperto non deve sovrascrivere il punto di ritorno
  // con un elemento del modale stesso.
  if (!modalReturnFocus.has(el)) modalReturnFocus.set(el, document.activeElement);
  updateBackgroundInert();
  watchModalFocus(el);
  // Un frame dopo: il layout del modale appena mostrato deve esistere, o
  // checkVisibility vedrebbe ancora tutto nascosto.
  requestAnimationFrame(() => {
    if (activeModalEl() === el) focusInitial(el);
  });
}

export function closeModal(id) {
  const el = $(id);
  if (el.classList.contains('hidden') || closeTimers.has(el)) return;
  el.classList.add('closing');
  closeTimers.set(el, setTimeout(() => {
    closeTimers.delete(el);
    el.classList.remove('closing');
    el.classList.add('hidden');
    updateBackgroundInert();
    const previous = modalReturnFocus.get(el);
    modalReturnFocus.delete(el);
    const another = activeModalEl();
    watchModalFocus(another);
    // Il bottone che l'ha aperto può essere sparito nel frattempo (Write
    // riuscito: passo di salvataggio e invito nel pannello si nascondono).
    // Allora il fuoco va alla scheda del test drift, non al body.
    const gone = previous?.checkVisibility?.() === false && !$('view-device').classList.contains('hidden');
    if (!another) (gone ? $('drift-card') : previous)?.focus?.({ preventScroll: true });
    if (!another) allModalsClosed.emit();
  }, reduceMotion.matches ? 0 : MODAL_CLOSE_MS));
}

// Chiusura secca: si usa nel teardown (controller scollegato), dove la vista
// sottostante cambia sotto i piedi e animare l'uscita mostrerebbe il salto.
export function closeAllModals() {
  for (const m of document.querySelectorAll('.modal')) {
    clearTimeout(closeTimers.get(m));
    closeTimers.delete(m);
    m.classList.remove('closing');
    m.classList.add('hidden');
    modalReturnFocus.delete(m);
  }
  watchModalFocus(null);
  updateBackgroundInert();
}
