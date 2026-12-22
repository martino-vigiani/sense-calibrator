// Il pannello persistente #calib-outcome: mostra una vista di
// js/ui/outcome.js e la fa adottare a write-lock.js. Sostituisce i toast di
// 6-7 s, che il 26% degli esiti affidava a un messaggio che spariva. Resta fino
// alla calibrazione successiva.

import { outcomeHtml } from '../ui/outcome.js';
import { $ } from './dom.js';
import { growBlock, motionMs, reduceMotion } from './motion.js';
import { writeLockChanged } from './power-cycle.js';
import { createSignal } from './signal.js';
import { adoptOutcome } from './write-lock.js';

// Pannello #calib-outcome: sostituisce i toast di 6-7 s, che il 26% degli esiti
// affidava a un messaggio che spariva. Resta fino alla calibrazione successiva.
// Uguale a scroll-margin-top di .outcome-card (la topbar fissa).
export const OUTCOME_TOP_MARGIN = 80;
export let shownOutcomeView = null; // la vista ora nel pannello, per l'invito a salvare
export function showOutcome(view) {
  adoptOutcome(view);
  shownOutcomeView = view;
  outcomeShown.emit(view);
  const el = $('calib-outcome');
  // Altezza di partenza per growBlock: 0 da nascosto, quella a schermo (anche
  // a metà di un'entrata o di un'uscita) se c'era già.
  const fromHeight = el.offsetHeight || 0;
  for (const anim of el.getAnimations?.() ?? []) anim.cancel();
  el.dataset.tone = view.tone;
  el.innerHTML = outcomeHtml(view);
  el.classList.remove('hidden');
  el.scrollIntoView?.({ block: 'nearest', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  // Un pannello più alto dello spazio libero (su telefono, con l'avviso
  // telemetria aperto) veniva allineato dall'alto e lasciava le azioni, cioè
  // le uscite (Guided, recovery), sotto l'avviso. Allora si porta in vista la
  // riga delle azioni: il titolo resta a uno scroll di distanza.
  const actions = el.querySelector?.('.outcome-actions');
  if (actions && typeof getComputedStyle === 'function') {
    const reserved = parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0;
    const room = window.innerHeight - OUTCOME_TOP_MARGIN - reserved;
    if (el.getBoundingClientRect().height > room)
      actions.scrollIntoView({ block: 'nearest', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  }
  // Solo ora, a scroll già deciso sulla geometria finale: scrollIntoView
  // fissa la destinazione alla chiamata, e l'altezza animata parte dopo.
  growBlock(el, fromHeight);
  writeLockChanged.emit();
}

// Un esito nuovo, prima che sia disegnato: la registrazione diagnostica lo legge.
export const outcomeShown = createSignal();

export function clearOutcome() {
  shownOutcomeView = null;
  const el = $('calib-outcome');
  el.dataset.save = 'off';
  // L'uscita (lo spazio che si richiude) è in CSS, .outcome-card.hidden; il
  // contenuto resta finché dura, poi il blocco è display:none e vuoto.
  for (const anim of el.getAnimations?.() ?? []) anim.cancel();
  if (!el.classList.contains('hidden')) el.classList.add('hidden');
  if (typeof el.animate === 'function' && !reduceMotion.matches) {
    clearTimeout(clearOutcome.timer);
    clearOutcome.timer = setTimeout(() => { if (el.classList.contains('hidden')) el.innerHTML = ''; }, motionMs('--motion-base', 240));
  } else {
    el.innerHTML = '';
  }
}
