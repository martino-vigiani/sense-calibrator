// Cosa è già successo in questa pagina su ogni controller, per chiave salata:
// decide cosa proporre per primo, mai se un comando è lecito. Solo in memoria,
// mai salvato né inviato.

import { LEFT_X_FOUND_NOTE } from '../ui/outcome.js';

// Controller (chiave salata, null se illeggibile) su cui Guided è già fallito
// in questa pagina partendo lontano (o fermato con uno stick bloccato vicino
// al bordo). Solo in memoria, mai persistito: decide solo il testo di F1.
const wizardFarFailures = new Map();

export const guidedFailedFromFar = key => wizardFarFailures.has(key ?? null);
export function noteGuidedFarFailure(key) { wizardFarFailures.set(key ?? null, (wizardFarFailures.get(key ?? null) ?? 0) + 1); }

// Preflight Quick fallite (moving/settled/off-center) per controller (chiave
// salata, null se illeggibile) in questa pagina, mai persistite: dalla seconda
// Guided diventa l'azione primaria. Telemetria v2 build 20261013: 33 dei 58
// preflight erano ripetizioni nella stessa visita, e l'attesa di 8 s non ne ha
// recuperato nessuno.
const quickPreflightFailures = new Map();
export const quickPreflightFailureCount = key => quickPreflightFailures.get(key ?? null) ?? 0;
export function countQuickPreflightFailure(key) {
  const count = quickPreflightFailureCount(key) + 1;
  quickPreflightFailures.set(key ?? null, count);
  return count;
}
export const clearQuickPreflightFailures = key => { quickPreflightFailures.delete(key ?? null); };

// Controller (chiave salata) su cui una passata Quick o un Guided verificati e
// STABILI hanno mostrato la firma "cattura X sinistra" (hasLeftXSignature,
// js/calib/quick-policy.js). Solo in memoria, mai salvata né inviata. Le Quick
// successive su quel controller fanno una passata sola (maxPasses 1): nella
// telemetria ogni passata in più riscriveva lo stesso errore o saltava oltre
// il 15%. Nessun comando nuovo e nessun cambio al blocco di Write.
// Seriale illeggibile (chiave null): né limite né nota. La chiave null vale
// per ogni controller senza seriale, e la nota direbbe "this controller" di
// uno che la firma non l'ha mai mostrata.
// Valore: `noted` = la nota completa (LEFT_X_FOUND_NOTE) è già stata mostrata.
// Si consuma solo quando la si mostra davvero: una firma vista su un percorso
// senza la nota (errore, stallo, scollegamento) la porta nel modale della
// Quick successiva.
const leftXSignatures = new Map();
export function noteLeftXSignature(key) {
  if (key == null || leftXSignatures.has(key)) return;
  leftXSignatures.set(key, { noted: false });
}
export const leftXCapped = key => key != null && leftXSignatures.has(key);
// La nota completa, se non è ancora stata mostrata per quel controller: chi la
// chiede la mostra subito, quindi qui si consuma.
export function takeLeftXNote(key) {
  const entry = key == null ? null : leftXSignatures.get(key);
  if (!entry || entry.noted) return null;
  entry.noted = true;
  return LEFT_X_FOUND_NOTE;
}
export const withLeftXNote = (view, key) => {
  const note = takeLeftXNote(key);
  return note ? { ...view, lines: [...view.lines, note] } : view;
};

// Avvii range rifiutati per controller (chiave salata, null se illeggibile) in
// questa pagina: dal secondo il pannello dice che riavviare non è bastato.
const rangeStartRefusals = new Map();
export function countRangeStartRefusal(key) {
  const count = (rangeStartRefusals.get(key) ?? 0) + 1;
  rangeStartRefusals.set(key, count);
  return count;
}
