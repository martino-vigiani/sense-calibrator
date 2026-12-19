// Quando la pagina propone di mandare la registrazione diagnostica: dopo un
// esito che vale la pena capire, mai dopo uno buono. Puro: riceve la vista
// dell'esito (js/ui/outcome.js) e restituisce il motivo, o null. La
// registrazione parte da sola alla connessione e resta in questa scheda;
// l'invio è sempre una scelta esplicita, con la sua conferma.

import { WITHIN_ONE_STEP_MAX } from '../calib/lattice.js';

// Esiti che non dicono niente del controller: Quick non è partito perché lo
// stick si muoveva, o l'utente ha scollegato a metà.
const NOT_INFORMATIVE = new Set(['preflight', 'moved', 'disconnected']);

export const DIAG_OFFER_REASONS = Object.freeze([
  'quick', 'guided', 'range', 'range-recheck', 'drift-back',
]);

export function diagOfferReason(view) {
  if (!view || view.tone === 'ok') return null;
  if (view.kind === 'quick' || view.kind === 'guided') {
    return NOT_INFORMATIVE.has(view.outcome) ? null : view.kind;
  }
  if (view.kind === 'range') {
    if (view.recheck) return 'range-recheck';
    return view.tone === 'bad' ? 'range' : null;
  }
  return null;
}

// Uno stick che torna fuori centro dopo una calibrazione riuscita: il caso per
// cui la registrazione è nata. `centered` è il peggiore dei due stick dopo
// l'ultima calibrazione su questo controller, `drift` il risultato stabile del
// test drift successivo.
export function driftBackReason({ centeredWorst, driftWorst, unstable }) {
  if (unstable || !Number.isFinite(centeredWorst) || !Number.isFinite(driftWorst)) return null;
  return centeredWorst <= WITHIN_ONE_STEP_MAX && driftWorst > WITHIN_ONE_STEP_MAX ? 'drift-back' : null;
}
