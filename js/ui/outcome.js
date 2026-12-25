'use strict';

// Esito di una calibrazione per l'utente: testo del pannello persistente
// #calib-outcome, blocco del tasto Write, messaggio del test drift.
//
// Modulo PURO: niente DOM, niente HID, niente timer. La pagina (app.js) lo
// usa per disegnare, ops/sim/replay-telemetry.mjs lo prova su tutte le
// sessioni reali (export `render`), i test lo coprono riga per riga di
// GRID_TABLE. Le etichette e i confini vengono da js/calib/lattice.js: qui si
// sceglie solo il testo, mai una soglia nuova.
//
// Regole che nessun testo di questo modulo può violare:
// - a 15% o più (QUICK_CATASTROPHIC_PCT) nessun esito suona come un successo e
//   Write è disabilitato: il controller monta sempre l'ultima passata, e un
//   "complete" inviterebbe a scrivere in NVS una calibrazione rovinata;
// - il consiglio di spegnere il controller (C0-11) compare solo con la NVS
//   letta `locked`, l'unico caso in cui il piano lo ammette finché H10 non
//   passa; "scollega" non compare mai come rimedio: cosa fa lo scollegamento
//   (H11) non è verificato, e il testo lo dice;
// - Range: se Range sposti anche il centro (H12) non è verificato su
//   hardware. La telemetria v2 lo suggerisce (dopo un range completo il centro
//   era fuori 12 volte su 13), quindi dopo ogni range completo la pagina
//   rimisura il centro e propone Quick (o Guided dal 15%) prima di salvare; il
//   testo cita il dato come indizio, mai come fatto.
import {
  FLOOR_PCT, GRID_TABLE, GUIDED_ONLY_MIN, LSB_PCT, TIER_OVERRIDES, formatOffset, tierFor, tierForOffset,
} from '../calib/lattice.js';
import { QUICK_CATASTROPHIC_PCT, classifyOutcome } from '../calib/quick-policy.js';
import { QUICK_DEFAULTS, QUICK_REGRESSION_EPS } from '../calib/quick.js';
import { axisWorsening, farStartPct } from '../calib/wizard-gate.js';

// Oltre questo aumento dello stick peggiore Write è spento, non solo
// sconsigliato: tre passi del reticolo (3 × 0,784 punti).
export const MUCH_WORSE_PCT = 3 * LSB_PCT;

// Tasso pubblicato, report di qualità v2 sullo snapshot del 2026-12-19, coorte PG
// (16 set–19 dic 2026): 2567/3263 sotto 1.2%, 2847/3263 entro un passo. Sono
// sessioni, non controller distinti; il dato va aggiornato a ogni release, non è
// una promessa. La home mostra le stesse cifre (figura .hero-proof in index.html).
export const FIX_RATE = Object.freeze({
  cohort: 'PG',
  n: 3263,
  centered: 0.786699,
  withinOneStep: 0.87251,
  source: 'quality report v2, snapshot 2026-12-19',
});
// La stessa cifra a parole: "about 3 in 4" regge da 0.70 a 0.80.
export const FIX_RATE_WORDS = 'about 3 in 4';

// Quick contro Guided dalla stessa partenza (stick tra 1,25% e 15%): telemetria
// v2, build 20261019, 19 ott–19 dic 2026, quota dei tentativi finiti entro un
// passo. Quick 1581 tentativi, 83%; Guided 463, 29%, e 127 hanno lasciato la
// sessione aperta (spegnimento obbligato). Dati osservati, non un esperimento:
// chi sceglie Guided può avere stick diversi. Si aggiorna con FIX_RATE.
export const QUICK_VS_GUIDED = Object.freeze({
  quick: { n: 1581, withinOneStep: 0.83 },
  guided: { n: 463, withinOneStep: 0.29 },
  source: 'telemetry v2 build 20261019, 2026-10-19 to 2026-12-19',
});
// A parole: "about 8 in 10" regge da 0.75 a 0.85, "about 3 in 10" da 0.25 a 0.35.
export const QUICK_VS_GUIDED_WORDS = { quick: 'about 8 in 10', guided: 'about 3 in 10' };

// Un asse a fondo corsa (mediana ≥99%) dopo una calibrazione: non è un drift
// residuo ma un range perso o un contatto guasto. Dalla sintesi `xy` (in %)
// di summarizeResult, che non porta il rumore: qui basta l'asse al bordo.
export const PINNED_AXIS_PCT = 99;

// Testo della rimessa a posto. Solo con NVS `locked` (vedi sopra). "should":
// che lo spegnimento riporti alla calibrazione salvata è H10, non ancora
// verificato sull'hardware; il testo non lo presenta come un fatto.
export const POWER_OFF_ADVICE = 'Turn the controller off (hold PS for 10 s) before reconnecting it: that should discard the temporary calibration (not yet confirmed on hardware).';
export const UNPLUG_UNKNOWN = 'We haven’t confirmed whether unplugging the cable alone discards it, so don’t rely on that.';

export function revertAdvice(nvStatus) {
  return nvStatus === 'locked' ? `${POWER_OFF_ADVICE} ${UNPLUG_UNKNOWN}` : null;
}

// Invito a salvare nel pannello dell'esito. Telemetria v2 27/9–12/10: 49
// periodi non salvati con Write libero, il modale mai aperto, 48 col passo di
// salvataggio visto, mediana 114 s, chiusi staccando il controller (43) o la
// pagina (6); 42 di 49 dopo un esito centrato, entro un passo o un range
// completo. Compare solo con un esito buono (`tone: 'ok'`), una calibrazione
// non salvata e Write libero (`saveCtaFor`): mai per un esito da controllare.
// "should" per lo spegnimento (H10), "may … not confirmed" per lo stacco (H11).
export const SAVE_CTA_TEXT = 'Not saved yet. Write it to memory now: turning the controller off should discard it, and unplugging the cable may too (not confirmed).';
export function saveCtaFor({ view = null, unsaved = false, lockMode = 'allowed' } = {}) {
  return !!view && view.tone === 'ok' && unsaved === true && lockMode === 'allowed' && !view.poisoned;
}

// Ricollegato dopo uno stacco con una calibrazione salvabile mai scritta. La
// pagina non sa se lo stacco l'abbia scartata (H11): lo dice, e il test drift
// che parte da solo mostra dove sono gli stick ora. Nessuna azione nuova:
// Write segue solo una calibrazione fatta da questa connessione.
export function unsavedLostView() {
  return {
    kind: 'lost-save',
    outcome: 'lost-save',
    tone: 'warn',
    title: 'The last calibration wasn’t saved',
    lines: [
      'The controller disconnected before the calibration was written to memory. We haven’t confirmed whether unplugging discards it; turning the controller off should.',
      'The drift test shows where the sticks are now. If they need it, calibrate again and write the result to memory before you disconnect.',
    ],
    sticks: [],
    actions: [],
    center: null,
    repair: false,
  };
}

// Un segnale rumoroso non diagnostica il guasto. Prima una nuova misura,
// poi assistenza e diagnosi; una sostituzione non si deduce dal solo rumore.
export const REPAIR_STEPS = Object.freeze([
  'Repeat the drift test on a stable surface with both sticks released to check whether the noisy signal persists.',
  'If it persists, follow Sony’s controller troubleshooting and check warranty or service options before opening the controller.',
  'Ask a qualified repairer to diagnose the cause before replacing parts. Calibration cannot repair physical damage.',
  'After any repair, run the drift test again and calibrate only if there is a correctable offset; compare the result before saving.',
]);

// Il passo dopo Range, in ogni consiglio "Range, poi …": il centro si
// ricontrolla, e si corregge con Quick (Guided oltre il suo raggio).
export const RANGE_THEN_CENTER = `Afterwards the page measures the center again: if a stick rests off-center, run Quick calibration (or Guided from ${GUIDED_ONLY_MIN}%).`;
// H12 non verificato: il dato della telemetria v2 è un indizio. 27/9–12/10:
// prima finestra a riposo dopo un Quick/Guided centrato, fuori centro 12 volte
// su 13 con un range completo in mezzo, 29 su 93 senza.
export const RANGE_MOVES_CENTER = 'In shared results the center was off after most Range calibrations; this isn’t confirmed on hardware yet.';

// Firma "cattura X sinistra" (hasLeftXSignature in js/calib/quick-policy.js):
// la pagina la ricorda per controller e le Quick successive fanno una passata.
// Telemetria v2 (27/9–18/10, aggregati): sugli stessi controller anche Guided e
// Range lasciavano lo stesso residuo verso −X. È un indizio, non verificato
// sull'hardware (R1-X): "may", mai "won't". `FOUND` va nel pannello la prima
// volta che la firma compare sul controller, `CAPPED` nel modale delle Quick
// limitate che seguono.
export const LEFT_X_FOUND_NOTE = 'On this controller each pass tends to leave the left stick a little to the left of center, so from now on Quick does one pass only. Calibration may not fix this: in shared results Guided and Range often left the same offset on controllers like this one.';
export const LEFT_X_CAPPED_NOTE = 'On this controller each pass tends to leave the left stick a little to the left of center, so Quick does <b>one pass only</b>. Calibration may not fix this.';

const SIDES = ['Left', 'Right'];

// Stick a riposo oltre refRadius (farStartPct, 50%): telemetria v2 (build
// 20261013) Guided da lì → 0/20 completati, 16 fermi al passo 0 con la
// sessione aperta. Il primo passo detto all'utente è riavviare e rifare il
// test drift, non un'altra calibrazione; l'azione resta Guided (che chiede
// conferma prima di calibBegin, guidedFarStartCopy). Nessuna promessa: il
// riavvio non è verificato come rimedio.
export const FAR_RESTART_FIRST = 'First restart the controller (hold PS for about 10 s until the light goes out, then reconnect it) and run the drift test again; check that nothing is pressing the stick, and move it around and click it in a few times.';
export const FAR_GUIDED_RARE = 'If it still rests this far, Guided calibration is the remaining option, but from this far it rarely finishes.';
export const isFarRest = offset => isNum(offset) && offset >= farStartPct();

// Testo della conferma di Guided con partenza lontana (app.js, F1): nessun
// comando è partito. `far` = farStart(before), `repeat` = Guided è già fallito
// da lontano su questo controller in questa pagina.
export function guidedFarStartCopy({ far = [], repeat = false } = {}) {
  const names = far.map(st => st.side);
  const amount = far.map(st => fmt(st.offset)).join(' and ');
  const lead = names.length === 2
    ? `Both sticks rest far from center (${amount}): nothing was sent.`
    : `The ${names[0] ?? 'left'} stick rests ${amount} from center: nothing was sent.`;
  return {
    lead,
    lines: [
      repeat ? 'This already failed once on this controller.' : null,
      'From this far, Guided calibration rarely finishes, and if it fails the controller must be restarted before you can calibrate or save again.',
      'Check that nothing is pressing the stick, move it around and click it in (L3/R3) a few times, then turn the controller off (hold PS for about 10 s), reconnect it and run the drift test again.',
      'Use Try anyway only if it still rests this far after that.',
    ].filter(Boolean),
  };
}
// Guided aperto con uno stick dentro il raggio di Quick (oltre un passo, sotto
// il 15%): nessun comando, Quick come azione principale (QUICK_VS_GUIDED).
// Guided prende ogni campione dove lo stick si ferma dopo un rilascio, e quel
// punto si sposta di qualche LSB (eventi landing: p95 mediano 5,4 LSB).
export function guidedQuickZoneCopy({ worst } = {}) {
  return {
    lead: 'Quick calibration usually does better from here: nothing was sent.',
    lines: [
      `The worst stick reads ${fmt(worst)} from center, inside Quick’s ${GUIDED_ONLY_MIN}% limit.`,
      `In shared results from this range, Quick ended within one step ${QUICK_VS_GUIDED_WORDS.quick} times and Guided ${QUICK_VS_GUIDED_WORDS.guided}.`,
      'Guided takes each sample where the stick stops after you let go, and that point can vary by a few steps. If it can’t finish, the controller needs a restart.',
    ],
  };
}
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const worstOfSummary = s => (s && Array.isArray(s.off) && s.off.every(isNum) ? Math.max(...s.off) : null);

// Un asse incollato al bordo in una sintesi { off, noise, xy } (xy in %).
export function pinnedFromSummary(summary) {
  if (!summary || !Array.isArray(summary.xy)) return false;
  return summary.xy.some(pair => Array.isArray(pair) && pair.some(v => isNum(v) && Math.abs(v) >= PINNED_AXIS_PCT));
}

// Righe per stick: prima → dopo, con la cifra di formatOffset (percentuale e
// passi) e il livello di GRID_TABLE del dopo. `before`/`after` sono sintesi di
// summarizeResult; una delle due può mancare.
export function stickRows(before, after) {
  const rows = [];
  for (let i = 0; i < 2; i++) {
    const b = before?.off?.[i];
    const a = after?.off?.[i];
    if (!isNum(b) && !isNum(a)) continue;
    const pinned = isNum(a) && Array.isArray(after?.xy?.[i]) && after.xy[i].some(v => isNum(v) && Math.abs(v) >= PINNED_AXIS_PCT);
    const tier = pinned ? TIER_OVERRIDES.pinned : (isNum(a) ? tierForOffset(a) : null);
    rows.push({
      side: SIDES[i],
      before: isNum(b) ? formatOffset(b) : null,
      after: isNum(a) ? (pinned ? 'Pinned at the edge' : formatOffset(a)) : null,
      tier: tier?.id ?? null,
    });
  }
  return rows;
}

// Parole semplici per ogni riga di GRID_TABLE e per i due livelli che la
// scavalcano. `advice` è il passo successivo; `recommendation` la chiave della
// tabella, così un'azione (Guided, Range) viene dalla stessa fonte.
const TIER_WORDS = {
  centered: {
    headline: 'Centered',
    advice: 'At the measurement limit: nothing left to fix.',
  },
  'within-1-step': {
    headline: 'Within 1 step: fine to save',
    advice: `One axis is a single step (${LSB_PCT.toFixed(2)}%) from the floor, the smallest error the controller can report. That is far smaller than the dead zone games use.`,
  },
  mild: {
    headline: 'Mild drift',
    advice: `Quick calibration usually fixes this: ${FIX_RATE_WORDS} sessions end fully centered.`,
  },
  marked: {
    headline: 'Marked drift',
    advice: `Start with Quick calibration (${FIX_RATE_WORDS} sessions end fully centered). If it doesn’t get there, try once more; repeating it further rarely helps. Guided is for sticks that rest ${GUIDED_ONLY_MIN}% or more off-center.`,
  },
  'guided-only': {
    headline: 'Severe offset',
    advice: `Too far off-center for Quick calibration, which only starts within ${GUIDED_ONLY_MIN}%. Use Guided calibration.`,
  },
  moving: {
    headline: 'Moving',
    advice: 'The reading never settled. Release both sticks and repeat the test. This reading does not determine the cause of an unstable signal.',
  },
  pinned: {
    headline: 'Pinned at the edge',
    advice: `An axis reads at the very edge. That isn’t ordinary drift: try Range calibration first. ${RANGE_THEN_CENTER} A stick that can’t leave the edge may never finish Range, which then can only be left by turning the controller off. If it stays at the edge, the stick is likely faulty.`,
  },
};

export function describeTier(id) {
  const row = GRID_TABLE.find(r => r.id === id) ?? TIER_OVERRIDES[id];
  if (!row) return null;
  return { id: row.id, ...TIER_WORDS[row.id], recommendation: row.recommendation };
}

/* ------------------------------ blocco di Write ------------------------------ */

// Motivi, dal più grave. `disabled`: Write non si può premere. `guarded`:
// avviso, Cancel col fuoco e seconda conferma esplicita.
export const LOCK_REASONS = Object.freeze({
  poisoned: { mode: 'disabled', text: 'The controller stopped responding. Turn it off (hold PS for 10 s) and reconnect it; nothing more can be sent on this connection.' },
  'needs-power-cycle': { mode: 'disabled', text: 'A calibration pass was left open. Turn the controller off (hold PS for 10 s) and reconnect it before saving anything.' },
  catastrophic: { mode: 'disabled', text: 'The last result is 15% or more off-center. Saving it would make the drift permanent.' },
  pinned: { mode: 'disabled', text: 'An axis reads at the very edge. Saving would store a broken calibration.' },
  'range-incomplete': { mode: 'disabled', text: 'The range calibration didn’t cover the whole edge. Run Range calibration again before saving.' },
  // Il codice copre ogni range dall'esito ignoto: già chiuso (code 3), fallito,
  // interrotto, non partito o ereditato da un reload (telemetria v2: 6 save
  // con questo motivo e nessun range 'already-closed'). Il testo non dice più
  // "già chiuso" per tutti; il codice resta per il contratto v2.
  'range-already-closed': { mode: 'disabled', text: 'The last range calibration didn’t finish normally (it failed, was interrupted or had already closed), so the range on the controller is unknown. Run Range calibration again before saving.' },
  'center-reload': { mode: 'disabled', text: 'A previous calibration result may still be unsafe. Complete and check a new calibration before saving.' },
  'center-reload-guarded': { mode: 'guarded', text: 'A previous calibration result needs checking again before saving.' },
  'much-worse': { mode: 'disabled', text: 'The result is much worse than when you started. Saving it would make that drift permanent: run Quick calibration to bring the sticks back first.' },
  'worse-than-start': { mode: 'guarded', text: 'The result is worse than when you started.' },
  'stick-worse': { mode: 'guarded', text: 'One stick moved farther from center, although the worst stick improved. Check it before saving.' },
  'axis-worse': { mode: 'guarded', text: 'An axis moved further from center than before. Check it before saving.' },
  'lost-ground': { mode: 'guarded', text: 'An earlier pass was better than the result the controller has now.' },
  unverified: { mode: 'guarded', text: 'The last calibration couldn’t be verified. Run the drift test and check the numbers first.' },
  // Dopo un range completo, finché il test drift non ha rimisurato il centro
  // (H12: Range potrebbe averlo spostato), e quando l'ha trovato fuori. Non
  // `disabled`: il range è completo e uno stick entro il 15% si ricentra con
  // Quick; oltre il 15% e un asse al bordo restano `catastrophic`/`pinned`.
  'range-center-unchecked': { mode: 'guarded', text: 'The center hasn’t been measured since the Range calibration, which may have moved it. Run the drift test first.' },
  'range-center-off': { mode: 'guarded', text: 'A stick rests off-center after the Range calibration. Run Quick calibration before saving.' },
});

// Stato di Write da tutto ciò che la RAM del controller contiene ora.
//   center  ultimo esito del centro (Quick o Guided): { outcome, worst,
//           beforeWorst, bestWorst, pinned, committed } oppure null
//   range   ultimo esito del range: { incomplete, alreadyClosed } oppure null
//   poisoned, needsPowerCycle  stato del controller
// Ritorna { mode: 'allowed'|'guarded'|'disabled', reasons: [{ code, mode, text }] }.
// Oltre all'esito, controlla i numeri (rete di sicurezza): un esito futuro o
// 'moved' non sfugge al tetto del 15% né al confronto con la partenza.
export function writeLockFor({ center = null, range = null, poisoned = false, needsPowerCycle = false, centerReload = false } = {}) {
  const codes = [];
  if (centerReload) codes.push(centerReload === 'guarded' ? 'center-reload-guarded' : 'center-reload');
  if (poisoned) codes.push('poisoned');
  if (needsPowerCycle) codes.push('needs-power-cycle');
  if (center) {
    const { outcome, worst = null, beforeWorst = null, bestWorst = null, pinned = false, committed = true, regressedSticks = [], axisWorse = false } = center;
    if (outcome === 'stalled' && !needsPowerCycle) codes.push('needs-power-cycle');
    if (outcome === 'catastrophic' || (isNum(worst) && worst >= QUICK_CATASTROPHIC_PCT)) codes.push('catastrophic');
    if (pinned) codes.push('pinned');
    if ((isNum(worst) && isNum(beforeWorst) && worst - beforeWorst > QUICK_REGRESSION_EPS)
      || (outcome === 'worse-than-start' && (!isNum(worst) || !isNum(beforeWorst)))) codes.push('worse-than-start');
    // Un peggioramento grande non si salva nemmeno con conferma: telemetria v2
    // del 28 set, un BDM-010 perfetto (0,6%) è uscito da Guided al 13% e
    // l'utente ha confermato il salvataggio "guarded". Nessun caso d'uso
    // sensato scrive in memoria uno stick peggiorato di 3 passi o più.
    if (isNum(worst) && isNum(beforeWorst) && worst - beforeWorst >= MUCH_WORSE_PCT) codes.push('much-worse');
    if (regressedSticks.length && !codes.includes('worse-than-start')) codes.push('stick-worse');
    if (axisWorse) codes.push('axis-worse');
    if (outcome === 'lost-ground' || (isNum(worst) && isNum(bestWorst) && worst - bestWorst > QUICK_REGRESSION_EPS)) codes.push('lost-ground');
    if (!isNum(worst) && committed && outcome !== 'stalled' && outcome !== 'catastrophic') codes.push('unverified');
    if (outcome === 'range-center-off') codes.push('range-center-off');
  }
  if (range?.incomplete) codes.push('range-incomplete');
  if (range?.alreadyClosed) codes.push('range-already-closed');
  if (range?.centerUnchecked) codes.push('range-center-unchecked');
  const unique = [...new Set(codes)];
  const reasons = unique.map(code => ({ code, ...LOCK_REASONS[code] }));
  const mode = reasons.some(r => r.mode === 'disabled') ? 'disabled'
    : reasons.some(r => r.mode === 'guarded') ? 'guarded' : 'allowed';
  return { mode, reasons };
}

/* ------------------------------ viste dell'esito ------------------------------ */

const pct = v => `${v.toFixed(1)}%`;
const fmt = v => (isNum(v) ? formatOffset(v) : '—');
const regressedSticks = (before, after) => ['left', 'right'].filter((_, i) =>
  isNum(before?.off?.[i]) && isNum(after?.off?.[i])
  && after.off[i] > FLOOR_PCT + 0.01
  && after.off[i] - before.off[i] > QUICK_REGRESSION_EPS);
const stickChangeLine = (before, after, regressed) => regressed.length
  ? `Per-stick change: ${regressed.map(side => {
    const i = side === 'left' ? 0 : 1;
    return `${side} stick ${fmt(before.off[i])} → ${fmt(after.off[i])}`;
  }).join(', ')}. The worst stick improved, but check this change with the drift test before saving.`
  : null;

// Azioni che il pannello può offrire. L'app le collega ai bottoni veri, che
// passano comunque dai loro controlli (NVS, avvelenamento, power cycle).
const ACTION = {
  guided: { id: 'guided', label: 'Guided calibration' },
  range: { id: 'range', label: 'Range calibration' },
  quick: { id: 'quick', label: 'Run Quick again' },
  quickNow: { id: 'quick', label: 'Quick calibration' },
  retest: { id: 'retest', label: 'Run the drift test' },
  recovery: { id: 'recovery', label: 'Try one recovery pass' },
  restart: { id: 'restart', label: 'Restart the controller' },
  poweredOff: { id: 'powered-off', label: 'I already turned it off' },
};

// Il controller ha smesso di rispondere (timeout HID, DS5 avvelenato): la
// risposta del comando appeso non è mai arrivata, quindi non si sa se una
// calibrazione sia stata applicata. Nessuna "passata precedente", nessun
// salvataggio (Write è spento) e nessun Restart (rifiuta un DS5 avvelenato):
// l'unica uscita è spegnere e ricollegare. Il messaggio HID grezzo resta nel
// log, non nel pannello.
export const POISONED_OUTCOME = Object.freeze({
  title: 'The controller stopped responding',
  lines: Object.freeze([
    'The controller stopped responding. A calibration may or may not have been applied. Turn it off (hold PS for 10 s) and reconnect it, then run the drift test.',
  ]),
});
export const isPoisonError = error => error?.timeout === true || error?.poisoned === true;

// Sessione di calibrazione lasciata aperta da un errore a metà passata: come
// dopo uno stallo, il controller va spento prima di qualunque altro comando.
const LEFT_OPEN = 'The controller was left mid-calibration. Turn it off (hold PS for 10 s) and reconnect it before calibrating or saving again.';

// Ricollegato (o pagina ricaricata) con il blocco "sessione aperta" ancora
// attivo: scollegare non spegne il controller, quindi la sessione lasciata
// aperta c'è ancora e il prossimo calibBegin la chiuderebbe committando il
// parziale. Le uscite sono Restart (comando di riavvio) o una conferma
// esplicita di chi ha spento il controller a mano.
export function powerCycleReminderView({ reload = false } = {}) {
  return {
    kind: 'power-cycle',
    outcome: 'needs-power-cycle',
    tone: 'bad',
    title: 'Restart the controller before calibrating',
    lines: [
      reload
        ? 'Before this page was reloaded, a calibration pass was left open on a controller. Reloading or reconnecting doesn’t turn it off, so the pass may still be open on this one.'
        : 'This controller was left in the middle of a calibration pass. Disconnecting or unplugging it doesn’t turn it off, so the pass is still open.',
      'Calibrating or saving now could store that unfinished pass. Restart the controller first (or turn it off by holding PS for 10 s), then reconnect it.',
    ],
    sticks: [],
    actions: [ACTION.restart, ACTION.poweredOff],
    center: null,
    repair: false,
  };
}

// Un pollice fermo al bordo durante la verifica dà la stessa lettura di un
// asse bloccato: prima si esclude quello, poi si passa a Range.
export const PINNED_HELD_CHECK = 'A stick held at the edge reads the same: let go of both sticks and run the drift test again first.';

function routeFor(worst, pinned) {
  if (pinned) return [ACTION.range, ACTION.guided];
  if (isNum(worst) && worst >= GUIDED_ONLY_MIN) return [ACTION.guided];
  return [];
}

// Vista dell'esito della calibrazione rapida.
//   run = { outcome, worst, beforeWorst, bestWorst, committed, session? }
//   (il ritorno di runQuick; `session.before/after` danno le righe per stick)
// Asse che resta fermo fuori centro nelle ultime due passate verificate.
// Telemetria v2 (27–28 set): quando Quick non centra, quasi sempre un solo
// asse resta fuori mentre gli altri tre sono al pavimento, e ricade sullo
// stesso valore (LY −6,5 passi 3 volte su 3) o alterna di un passo (LX 3,5/4,5).
// Nominarlo dice all'utente che non è "tutto lo stick" a essere storto.
// `passXY`: per passata [[lx, ly], [rx, ry]] in % (null se non verificata).
// → [{ side: 'left'|'right', axis: 'X'|'Y', pct, steps, dir }]
export function stuckAxes(passXY) {
  const verified = (passXY ?? []).filter(xy => Array.isArray(xy));
  if (verified.length < 2) return [];
  const [a, b] = verified.slice(-2);
  const out = [];
  ['left', 'right'].forEach((side, i) => {
    ['X', 'Y'].forEach((axis, j) => {
      const va = a[i]?.[j], vb = b[i]?.[j];
      if (!isNum(va) || !isNum(vb)) return;
      // fuori: oltre mezzo passo dal centro (il pavimento di un asse è mezzo LSB)
      const off = v => Math.abs(v) > LSB_PCT * 0.75;
      if (!off(va) || !off(vb) || Math.sign(va) !== Math.sign(vb)) return;
      // fermo: le due passate distano al massimo un passo
      if (Math.abs(va - vb) > LSB_PCT + 1e-6) return;
      const pct = (Math.abs(va) + Math.abs(vb)) / 2;
      const dir = axis === 'X' ? (vb < 0 ? 'left of' : 'right of') : (vb < 0 ? 'above' : 'below');
      out.push({ side, axis, pct, steps: Math.round((pct / LSB_PCT) * 2) / 2, dir });
    });
  });
  return out;
}

function stuckAxisLine(passXY) {
  const stuck = stuckAxes(passXY);
  if (!stuck.length) return null;
  const parts = stuck.map(s => `the ${s.side} stick’s ${s.axis} axis stays about ${s.steps} step${s.steps === 1 ? '' : 's'} ${s.dir} center`);
  // "gli altri assi sono centrati" solo se lo dice davvero l'ultima passata
  const last = (passXY ?? []).filter(xy => Array.isArray(xy)).at(-1);
  const others = ['left', 'right'].flatMap((side, i) => ['X', 'Y'].map((axis, j) => ({ side, axis, v: last?.[i]?.[j] })))
    .filter(o => !stuck.some(st => st.side === o.side && st.axis === o.axis));
  const othersCentered = others.every(o => isNum(o.v) && Math.abs(o.v) <= LSB_PCT * 0.75);
  return `Pass after pass, ${parts.join(' and ')}${othersCentered ? '; the other axes are centered' : ''}. Quick keeps capturing the same position for it.`;
}

export function quickOutcomeView(run, { nvStatus = null } = {}) {
  const { worst = null, beforeWorst = null, bestWorst = null, committed = false } = run;
  const before = run.session?.before ?? null;
  const after = run.session?.after ?? null;
  const regressed = regressedSticks(before, after);
  const worseAxes = axisWorsening(before, after);
  const axisLine = worseAxes.length
    ? `The ${worseAxes.map(w => `${w.stick.toLowerCase()} ${w.axis}`).join(', ')} axis moved further from center than before. Run the drift test before saving.`
    : null;
  const outcome = run.outcome;
  const stuckLine = stuckAxisLine(run.session?.passXY);
  const stickLine = isNum(worst) && isNum(beforeWorst) && worst - beforeWorst <= QUICK_REGRESSION_EPS
    ? stickChangeLine(before, after, regressed) : null;
  const caution = worseAxes.length > 0 || !!stickLine;
  const pinned = pinnedFromSummary(after);
  const revert = revertAdvice(nvStatus);
  const sticks = stickRows(before, after);
  const center = { outcome, worst, beforeWorst, bestWorst, pinned, committed,
    regressedSticks: regressed, axisWorse: worseAxes.length > 0 };
  const view = (tone, title, lines, actions = [], extra = {}) => ({
    kind: 'quick', outcome, tone, title, lines: [...lines.filter(Boolean), ...((stickLine && outcome !== 'catastrophic') ? [stickLine] : [])], sticks, actions, center, repair: false, ...extra,
  });

  if (outcome === 'already-centered') {
    // Quello che si è appena misurato È lo stato del controller: sostituisce
    // l'esito precedente nel blocco di Write. Tenere il vecchio (per esempio un
    // catastrofico dovuto a un pollice in verifica) lascerebbe Write spento su
    // stick misurati centrati, e le uniche uscite sarebbero passate
    // irreversibili che la pagina stessa dice inutili. Nessun comando inviato:
    // `committed` false, quindi mai 'unverified'.
    return view('ok', 'Already centered: nothing was sent', [
      `Both sticks already read ${fmt(beforeWorst)} or better, the measurement limit. Another pass could only keep them there or make them worse.`,
    ], [], {
      center: { outcome, worst: beforeWorst, beforeWorst, bestWorst: beforeWorst, pinned: false, committed: false },
    });
  }
  if (outcome === 'stalled') {
    // "Nulla è stato scritto" solo se è vero: dalla passata 2 in poi (o dopo
    // una riparazione di calibBegin che ha committato) la RAM monta già una
    // calibrazione nuova e non salvata, e la pagina alza `unsaved`.
    const earlier = run.committedBefore === true || (isNum(run.pass) && run.pass > 1);
    let first = 'Nothing was committed, but the controller was left mid-calibration.';
    if (earlier && isNum(run.pass) && run.pass > 1) {
      first = `Pass ${run.pass} was abandoned before it was committed, and the controller was left mid-calibration. The calibration from the previous pass is active on the controller and hasn’t been saved.`;
    } else if (earlier) {
      first = 'This pass was abandoned before it was committed, and the controller was left mid-calibration. Closing a leftover calibration session when the run started already changed the calibration, and it hasn’t been saved.';
    }
    return view('bad', 'Calibration stopped: the sticks never settled', [
      first,
      'Turn the controller off (hold PS for 10 s) and reconnect it before calibrating or saving again.',
    ]);
  }
  if (outcome === 'error' && isPoisonError(run.error)) {
    return view('bad', POISONED_OUTCOME.title, [...POISONED_OUTCOME.lines], [], { center: { ...center, committed: true }, poisoned: true });
  }
  if (outcome === 'error') {
    const message = run.error?.message ? String(run.error.message) : 'unknown error';
    const leftOpen = run.needsPowerCycle === true;
    return view(committed || leftOpen ? 'bad' : 'warn', 'Calibration failed', [
      `The controller reported: ${message.replace(/\.+$/, '')}.`,
      committed ? 'A calibration was already applied to the controller and its result wasn’t verified. Run the drift test before deciding to save.'
        : (leftOpen ? null : 'Nothing was changed on the controller.'),
      leftOpen ? LEFT_OPEN : 'If it keeps failing, restart the controller.',
    ], leftOpen ? [] : [ACTION.retest], { center: committed || leftOpen ? { ...center, committed: true } : null });
  }
  // Prima del 15%: un asse al bordo dà sempre un offset ben oltre, e il
  // consiglio giusto è Range, non Guided. Write resta spento per entrambi.
  if (pinned) {
    return view('bad', 'An axis is stuck at the edge', [
      'After calibration an axis reads at the very edge. That isn’t drift Quick calibration can fix, and saving it would store a broken calibration.',
      PINNED_HELD_CHECK,
      revert,
      `If it still reads at the edge, try Range calibration. ${RANGE_THEN_CENTER} ${RANGE_MOVES_CENTER}`,
    ], routeFor(worst, true));
  }
  // Rete di sicurezza indipendente dall'esito: 15% o più non è mai un successo.
  if (outcome === 'catastrophic' || (isNum(worst) && worst >= QUICK_CATASTROPHIC_PCT)) {
    return view('bad', 'Don’t save this result', [
      `The last pass ended at ${pct(worst)}${isNum(beforeWorst) ? ` (it started at ${pct(beforeWorst)})` : ''}: far too off-center for a released stick. A stick was probably held or moved, or the sensor is failing.`,
      revert ?? 'Run it again with the controller on a table and both sticks released, or use Guided calibration.',
      'Quick calibration stopped by itself: it doesn’t retry at this distance.',
    ], [ACTION.guided, ACTION.recovery]);
  }
  if (outcome === 'moved' && !isNum(worst)) {
    return view('warn', 'Calibration stopped: the sticks weren’t released', [
      'A pass was applied but couldn’t be checked before the sticks were touched. Run the drift test to see where they are now.',
    ], [ACTION.retest]);
  }
  if (outcome === 'unverified' || !isNum(worst)) {
    return view('warn', 'Result not verified', [
      'The calibration was applied, but the sticks never held still long enough to measure it. Run the drift test before deciding to save.',
    ], [ACTION.retest]);
  }
  // Riprovare aiuta: nei dati reali, dopo un risultato non centrato, circa 4 persone su 10
  // che rilanciano subito Quick finiscono centrate (16 su 40 coppie ravvicinate dello stesso
  // controller, telemetria al 27 set 2026). Niente è permanente finché non si scrive in memoria.
  const RETRY = 'You can run it as many times as you like: each try starts from where the sticks are now, and about 4 in 10 people who ran it again ended fully centered. Nothing is permanent until you write it to memory.';
  switch (outcome) {
    case 'centered':
      return view(caution ? 'warn' : 'ok',
        caution ? 'Both sticks centered: check before saving' : 'Both sticks centered',
        caution
          ? [`Worst stick ${fmt(worst)}, the measurement limit.`, axisLine]
          : [`Worst stick ${fmt(worst)}, the measurement limit. Write it to memory to keep it after the controller turns off.`]);
    case 'within-1-step':
      return view(caution ? 'warn' : 'ok',
        caution ? 'Within 1 step: check before saving' : 'Within 1 step: fine to save', [
        `Worst stick ${fmt(worst)}. ${describeTier('within-1-step').advice}`,
        axisLine,
        RETRY,
      ], [ACTION.quick]);
    case 'worse-than-start':
      return view('bad', 'Worse than when you started', [
        `Don’t write this to memory. ${regressed.length ? `The ${regressed.join(' and ')} stick worsened. ` : ''}The worst stick is ${fmt(worst)}; it started at ${fmt(beforeWorst)}. Every pass replaces the previous one.`,
        revert ?? 'Run Quick again with the controller on a table and both sticks released.',
      ], [ACTION.quick]);
    case 'lost-ground':
      return view('warn', 'An earlier pass was better', [
        `A pass reached ${fmt(bestWorst)}, but the controller keeps the last pass, now at ${fmt(worst)}. Run Quick again to try to get back there; saving now keeps ${pct(worst)}.`,
        revert,
        RETRY,
      ], [ACTION.quick]);
    case 'worn':
      return view('warn', 'Center calibrated; signal still noisy', [
        `Worst stick ${fmt(worst)}. The signal is noisy; this test does not determine its cause. Calibration adjusts the center. Retest with both sticks released before deciding whether to save.`,
        'You can save this if it’s better than before.',
      ], [], { repair: true });
    case 'unstable':
      return view('warn', 'The sticks moved during calibration', [
        `Worst stick ${fmt(worst)}. Some samples were skipped because the sticks were moving. Put the controller on a table, hands off, and run it again.`,
        RETRY,
      ], [ACTION.quick]);
    case 'moved':
      return view('warn', 'Calibration stopped: the sticks weren’t released', [
        `The last checked pass left the worst stick at ${fmt(worst)}. Release both sticks and run it again to continue.`,
      ], [ACTION.quick]);
    case 'residual-deterministic':
      return view('warn', 'Quick calibration can’t get closer', [
        `Worst stick ${fmt(worst)}. The last two passes landed on exactly the same value.`,
        stuckLine,
        'You can save this if it’s better than before, or run Quick again: a fresh try sometimes lands closer.',
      ], [ACTION.quick]);
    default: {
      const improved = isNum(beforeWorst) && beforeWorst - worst > QUICK_REGRESSION_EPS;
      return view('warn', improved ? 'Improved, not fully centered' : 'Not fully centered', [
        `Worst stick ${fmt(worst)}${isNum(beforeWorst) ? `, from ${fmt(beforeWorst)}` : ''}. You can save it if it’s better than before, or run Quick again.`,
        stuckLine,
        RETRY,
      ], [ACTION.quick]);
    }
  }
}

// Esito della procedura guidata: prima e dopo misurati dal wizard, stessa
// classificazione (e stessi margini) della rapida, con la partenza come unico
// riferimento. `error` se la procedura è fallita dopo un commit.
export function guidedOutcomeView({ before = null, after = null, error = null, committed = true, leftOpen = false, stopped = null } = {}, { nvStatus = null } = {}) {
  const beforeWorst = worstOfSummary(before);
  const worst = worstOfSummary(after);
  const pinned = pinnedFromSummary(after);
  const regressed = regressedSticks(before, after);
  const worseAxes = axisWorsening(before, after);
  const stickLine = isNum(worst) && isNum(beforeWorst) && worst - beforeWorst <= QUICK_REGRESSION_EPS
    ? stickChangeLine(before, after, regressed) : null;
  const caution = worseAxes.length > 0 || !!stickLine;
  const center = { outcome: 'guided', worst, beforeWorst, bestWorst: beforeWorst, pinned, committed,
    regressedSticks: regressed, axisWorse: worseAxes.length > 0 };
  const sticks = stickRows(before, after);
  const revert = revertAdvice(nvStatus);
  const view = (outcome, tone, title, lines, actions = [], extra = {}) => ({
    kind: 'guided', outcome, tone, title, lines: [...lines.filter(Boolean), ...((stickLine && outcome !== 'catastrophic') ? [stickLine] : [])], sticks, actions, center: { ...center, outcome }, repair: false, ...extra,
  });
  if (error && isPoisonError(error)) {
    return view('error', 'bad', POISONED_OUTCOME.title, [...POISONED_OUTCOME.lines], [],
      { center: { ...center, outcome: 'error', worst: null, committed: true }, poisoned: true });
  }
  if (stopped) {
    // Stop scelto dall'utente a sessione aperta (nessun calibEnd): non è un
    // errore del controller. Le uscite sono quelle del promemoria di
    // spegnimento (riavvio, o conferma di averlo spento a mano), così non serve
    // staccare il cavo. Il blocco di Write resta quello dell'errore.
    const why = {
      corner: 'The requested corner could not be reached.',
      stuck: 'A stick stayed too far from center with nobody touching it, so Guided calibration could not use it as the center. After restarting the controller, run the drift test again. If a stick still rests beyond 50%, it is probably faulty or something is pressing it.',
      far: 'A stick kept settling too far from where it rested at the start.',
      rest: 'The sticks didn’t settle where they rested at the start.',
    }[stopped.why] ?? null;
    return view('error', 'bad', 'Guided calibration stopped', [
      why,
      committed ? 'Closing a leftover calibration session at the start already changed the calibration, and it hasn’t been saved.'
        : 'Nothing from this run was committed.',
      'The controller is still mid-calibration. Restart it, or turn it off (hold PS for 10 s), before calibrating or saving again.',
    ], [ACTION.restart, ACTION.poweredOff], { center: { ...center, outcome: 'error', worst: null, committed: true } });
  }
  if (error) {
    return view('error', committed || leftOpen ? 'bad' : 'warn', 'Guided calibration failed', [
      `The controller reported: ${String(error.message ?? error).replace(/\.+$/, '')}.`,
      committed ? 'Part of it may have been applied. Run the drift test before deciding to save.'
        : (leftOpen ? null : 'Nothing was changed on the controller.'),
      leftOpen ? LEFT_OPEN : 'If it keeps failing, restart the controller.',
    ], leftOpen ? [] : [ACTION.retest], { center: committed || leftOpen ? { ...center, outcome: 'error', worst: null, committed: true } : null });
  }
  if (!isNum(worst)) {
    return view('unverified', 'warn', 'Guided calibration applied, not verified', [
      'The sticks didn’t hold still long enough to measure the result. Run the drift test before deciding to save.',
    ], [ACTION.retest]);
  }
  // Come nella rapida: prima del 15%.
  if (pinned) {
    return view('pinned', 'bad', 'An axis is stuck at the edge', [
      'An axis reads at the very edge. Saving it would store a broken calibration.',
      PINNED_HELD_CHECK,
      revert,
      `If it still reads at the edge, try Range calibration. ${RANGE_THEN_CENTER} ${RANGE_MOVES_CENTER}`,
    ], [ACTION.range, ACTION.guided]);
  }
  if (worst >= QUICK_CATASTROPHIC_PCT) {
    return view('catastrophic', 'bad', 'Don’t save this result', [
      `The result is ${pct(worst)}: far too off-center. A stick was probably still held when a corner was sampled, or the sensor is failing.`,
      revert ?? 'Run Guided again, releasing both sticks fully before each Continue.',
    ], [ACTION.guided]);
  }
  // Stessa regola della rapida, con la partenza come migliore punto noto.
  const noise = Array.isArray(after?.noise) && after.noise.every(isNum) ? Math.max(...after.noise) : null;
  const outcome = classifyOutcome({ worst, beforeWorst, bestWorst: beforeWorst, maxNoise: noise, unstableEvents: 0, passes: [worst] }, QUICK_DEFAULTS);
  if (outcome === 'worse-than-start') {
    return view(outcome, 'bad', 'Worse than when you started', [
      `Don’t write this to memory. ${regressed.length ? `The ${regressed.join(' and ')} stick worsened. ` : ''}The worst stick is ${fmt(worst)}; it started at ${fmt(beforeWorst)}.`,
      revert,
      'Quick calibration usually brings the sticks back to center: run it now, with the controller on a table and both sticks released.',
    ], [ACTION.quick]);
  }
  // Un asse peggiorato va detto anche quando il raggio dello stick migliora.
  const axisLine = worseAxes.length
    ? `The ${worseAxes.map(w => `${w.stick.toLowerCase()} ${w.axis}`).join(', ')} axis moved further from center than before.`
    : null;
  if (outcome === 'centered') return view(outcome, caution ? 'warn' : 'ok',
    caution ? 'Both sticks centered: check before saving' : 'Both sticks centered',
    caution
      ? [`Worst stick ${fmt(worst)}, the measurement limit.`, axisLine, 'Run the drift test before saving.']
      : [`Worst stick ${fmt(worst)}, the measurement limit. Write it to memory to keep it.`]);
  if (outcome === 'within-1-step') return view(outcome, caution ? 'warn' : 'ok',
    caution ? 'Within 1 step: check before saving' : 'Within 1 step: fine to save',
    [`Worst stick ${fmt(worst)}. ${describeTier('within-1-step').advice}`, axisLine]);
  if (outcome === 'worn') {
    return view(outcome, 'warn', 'Center calibrated; signal still noisy', [
      `Worst stick ${fmt(worst)}. The signal is noisy; this test does not determine its cause. Calibration adjusts the center. Retest with both sticks released before deciding whether to save.`,
      axisLine,
    ], [], { repair: true });
  }
  return view(outcome, 'warn', 'Not fully centered', [
    `Worst stick ${fmt(worst)}${isNum(beforeWorst) ? `, from ${fmt(beforeWorst)}` : ''}. You can save it if it’s better than before, or run Quick calibration: this close to center it usually gets closer than another Guided run.`,
    axisLine,
  ], [ACTION.quick]);
}

// Esito del range. `incomplete` copre anche "Finish anyway" (WS7).
// `checking`: range completo, centro non ancora rimisurato (vedi
// rangeRecheckView): Write chiede conferma finché il test drift non l'ha fatto.
export function rangeOutcomeView({ incomplete = false, alreadyClosed = false, error = null, committed = false, leftOpen = false, checking = false } = {}) {
  const range = { incomplete, alreadyClosed: alreadyClosed || (!!error && (committed || leftOpen)) };
  if (checking && !incomplete && !range.alreadyClosed && !error) range.centerUnchecked = true;
  const view = (tone, title, lines, actions = []) => ({ kind: 'range', outcome: 'range', tone, title, lines, sticks: [], actions, range, repair: false });
  if (error && isPoisonError(error)) return view('bad', POISONED_OUTCOME.title, [...POISONED_OUTCOME.lines]);
  if (error) {
    return view(committed || leftOpen ? 'bad' : 'warn', 'Range calibration failed', [
      `The controller reported: ${String(error.message ?? error).replace(/\.+$/, '')}.`,
      committed || leftOpen ? 'The range session may still be open. Turn the controller off (hold PS for 10 s) before trying again. Write is off until a complete Range calibration replaces it.' : 'Nothing was changed on the controller.',
    ], [ACTION.range]);
  }
  if (alreadyClosed) {
    return view('warn', 'Range session had already closed', [
      'The controller had already ended the range session, so nothing from this run was applied.',
      'Write stays off until a range calibration completes: run it again.',
    ], [ACTION.range]);
  }
  if (incomplete) {
    return view('bad', 'Range incomplete: not saved', [
      'The sticks didn’t cover the whole edge, and the controller is now using that partial range. Write is off.',
      'Run Range calibration again and rotate both sticks all the way round, pressed against the edge.',
    ], [ACTION.range]);
  }
  if (range.centerUnchecked) {
    return view('ok', 'Range calibration applied (not saved yet)', [
      'Next, the drift test measures the center again with the new range. Don’t save before it has run.',
      RANGE_MOVES_CENTER,
    ], [ACTION.retest]);
  }
  return view('ok', 'Range calibration applied (not saved yet)', [
    'Check the result with the drift test and the precision test, then write it to memory to keep it.',
  ], [ACTION.retest]);
}

// Ricontrollo del centro dopo un range completo (H12). `after`: sintesi
// (summarizeResult) del primo test drift stabile dopo il range; `before`: quella
// dell'ultimo test drift prima del range, solo se misurato dopo l'ultimo commit
// sullo stesso controller, altrimenti null. Il range cambia la scala, quindi
// `before` è solo informativo: il verdetto viene da `after`, con le soglie di
// GRID_TABLE (fuori centro = oltre "within 1 step"). Sostituisce lo stato del
// centro con ciò che ha misurato, `committed: false`, come un Quick
// `already-centered`: un esito vecchio non tiene Write spento su stick misurati
// centrati, e uno stick fuori dopo il range lo rende `guarded`.
const SETTLED_TIERS = ['centered', 'within-1-step'];
export function rangeRecheckView({ before = null, after }) {
  const rows = stickRows(before, after);
  const off = rows.filter(r => !SETTLED_TIERS.includes(r.tier));
  const worst = worstOfSummary(after);
  const pinned = pinnedFromSummary(after);
  // "Spostato" solo se il test di prima l'aveva misurato entro un passo.
  const movedOff = off.filter(r => {
    const i = SIDES.indexOf(r.side);
    return isNum(before?.off?.[i]) && SETTLED_TIERS.includes(tierForOffset(before.off[i])?.id);
  });
  const moved = off.length > 0 && movedOff.length === off.length;
  const subject = off.length === 2 ? 'Both sticks' : `The ${off[0]?.side.toLowerCase()} stick`;
  const center = { outcome: off.length ? 'range-center-off' : 'range-recheck', worst, beforeWorst: null, bestWorst: null, pinned, committed: false };
  const view = (tone, title, lines, actions) => ({
    kind: 'range', outcome: 'range', recheck: true, tone, title, lines, sticks: rows, actions,
    range: { incomplete: false, alreadyClosed: false }, center, repair: false,
    verdict: !off.length ? 'centered' : pinned ? 'pinned' : isNum(worst) && worst >= GUIDED_ONLY_MIN ? 'far' : 'off',
    moved,
  });
  if (!off.length) {
    return view('ok', 'Range calibration applied (not saved yet)', [
      'Center checked after the Range calibration: both sticks are within 1 step of center.',
      'You can also check it with the precision test before writing it to memory.',
    ], [ACTION.retest]);
  }
  // Telemetria v2 fino al 22/12/2026: Range completa sposta dal bordo circa 4
  // stick su 10, quindi resta il primo tentativo; Guided da ≥90% finisce sotto
  // il 15% in meno di 1 caso su 10 e di solito si interrompe. Dati osservati.
  if (pinned) {
    return view('bad', 'An axis is still at the edge after Range', [
      'Range calibration didn’t bring it back, and saving would store a broken calibration. Write is off.',
      'The stick is likely faulty: check that nothing is pressing it, then consider cleaning or replacing the stick module.',
      'You can still try Guided calibration, but from the edge it rarely finishes, and if it fails the controller must be restarted.',
    ], [ACTION.guided]);
  }
  if (isNum(worst) && worst >= GUIDED_ONLY_MIN) {
    return view('bad', 'Range applied, but the center is far off', [
      `${subject} ${off.length === 2 ? 'rest' : 'rests'} ${fmt(worst)} from center after the Range calibration: too far for Quick calibration, which only starts within ${GUIDED_ONLY_MIN}%. Write is off: use Guided calibration.`,
      RANGE_MOVES_CENTER,
    ], [ACTION.guided]);
  }
  return view('warn', moved ? 'Range applied, but the center moved' : 'Range applied, but the center is off', [
    `${subject} ${moved ? 'moved off-center' : off.length === 2 ? 'rest off-center' : 'rests off-center'} after the Range calibration. Run Quick calibration now, before saving, then write the result to memory.`,
    RANGE_MOVES_CENTER,
  ], [ACTION.quickNow, ACTION.retest]);
}

// Scheda + firmware su cui, nella telemetria v2, nessuna calibrazione è mai
// partita: BDM-050 con fw 17760256 (0x010F0000), 21 avvii dal 29/9 al 16/10
// (9 Quick, 4 Guided, 8 Range), zero riusciti, tutti calibBegin/rangeBegin
// rifiutati o senza risposta valida → error con needsPowerCycle. Lo stesso
// BDM-050 con fw 17825834 (0x0110002A) funziona (81 Quick centrati), e altre
// schede con 17760256 pure. Un indizio dai dati, non verificato sull'hardware:
// la pagina avvisa e consiglia l'aggiornamento, non blocca (come per H0).
const FIRMWARE_REFUSALS = Object.freeze([{ board: 'BDM-050', fw: 17760256 }]);
export function firmwareRefusesCalibration({ board = null, fw = null } = {}) {
  return FIRMWARE_REFUSALS.some(r => r.board === board && r.fw === fw);
}
const FIRMWARE_UPDATE_HOW = 'on a PS5: Settings → Accessories → Controllers → Wireless Controller Device Software; on Windows: Sony’s “Firmware updater for DualSense wireless controller”';
// Avviso alla connessione (#fw-warning) e riga nei pannelli di un avvio fallito.
export const FIRMWARE_WARNING = `In our data so far, calibration has almost never worked on this board with this firmware. Update the controller firmware first (${FIRMWARE_UPDATE_HOW}), then reconnect. You can still try calibrating.`;
export const FIRMWARE_UPDATE_LINE = `In our data so far, calibration has almost never started on this board with this firmware: update the controller firmware (${FIRMWARE_UPDATE_HOW}), then reconnect.`;

// rangeBegin inviato ma non accettato (codice di rifiuto, risposta incoerente
// o persa dopo l'invio). Telemetria v2 27/9–12/10: 9 range 'error' su 28 erano
// avvii falliti a durS 0, 7 dei quali ripetuti nella stessa visita dopo un
// toast di 5 s (BDM-050 fw 17760256, anche un Quick forzato rifiutato in
// mezzo). Riprovare subito non serve: senza un riavvio il firmware rifiuta di
// nuovo. Pannello persistente con Restart, e la pagina blocca le calibrazioni
// finché il riavvio non è provato. `again`: già rifiutato su questo controller
// dopo un riavvio in questa pagina. Il timeout (controller avvelenato) ha la
// sua vista: lì Restart non può partire.
// `clearedBy`: come era stato tolto il blocco precedente ('restart' |
// 'confirm' | null). Dopo una conferma a mano il controller probabilmente non
// era spento del tutto: lo si dice, il blocco non cambia.
export function rangeStartFailedView({ error = null, again = false, clearedBy = null } = {}) {
  if (error && isPoisonError(error)) return rangeOutcomeView({ error });
  const retry = clearedBy === 'confirm'
    ? 'The last block was cleared with “I already turned it off”, so the controller probably wasn’t fully off. Hold PS for about 10 s until the light goes out (or use Restart), then reconnect it and start Range again.'
    : again
      ? 'It happened again after a restart, so this controller may not accept range calibration from this page. Trying again is unlikely to help.'
      : 'Trying again right away would be refused the same way. Restart the controller first (or turn it off by holding PS for 10 s), then reconnect it and start Range again.';
  return {
    kind: 'range',
    outcome: 'range',
    tone: 'bad',
    title: 'Range calibration didn’t start',
    lines: [
      'The controller didn’t accept the start command, so no range was recorded. This usually means a calibration session is still open on it, for example after an interrupted attempt, a reload or another tool.',
      retry,
      'Calibrating and saving stay off until the controller has restarted, and Write stays off until a complete Range calibration.',
    ],
    sticks: [],
    actions: [ACTION.restart, ACTION.poweredOff],
    range: { incomplete: false, alreadyClosed: true },
    center: null,
    repair: false,
  };
}

/* ------------------------------ test drift ------------------------------ */

// Messaggio del test drift e raccomandazione, dal livello peggiore dei due
// stick. `result` è l'uscita di analyzeDrift (con `unstable` sul risultato
// intero); `previous` il test prima dell'ultima calibrazione non salvata.
const SEVERITY = ['centered', 'within-1-step', 'mild', 'marked', 'guided-only', 'pinned', 'moving'];
export function stickTier(result, side) {
  const r = result?.[side];
  if (!r) return null;
  return tierFor({ ...r, unstable: result.unstable === true });
}

// Quick non è partito (preflight) e l'ultimo test drift aveva già messo uno
// stick oltre il raggio di Quick (guided-only) o un asse al bordo (pinned):
// nessuno lo sta toccando, riposa lì. Il testo lo dice per primo e l'azione
// viene da routeFor (Pinned → Range, poi Guided; oltre il 15% → Guided),
// invece di "Release both sticks", che farebbe riprovare all'infinito e
// accenderebbe "Stick held" su uno stick libero. Null se il test drift non lo
// dice (allora la preflight fallita resta un probabile pollice).
export function quickPreflightRoute(driftResult) {
  if (!driftResult) return null;
  const sticks = [['left', 'left'], ['right', 'right']].map(([side, name]) => ({
    name, tier: stickTier(driftResult, side)?.id ?? null, offset: driftResult[side]?.offset,
  }));
  const pinned = sticks.find(st => st.tier === 'pinned');
  if (pinned) {
    const [first, then] = routeFor(null, true);
    return {
      action: first,
      then,
      text: `The ${pinned.name} stick rests at the very edge (last drift test), so Quick calibration can’t start or fix it. Try Range calibration first. ${RANGE_THEN_CENTER}`,
    };
  }
  const far = sticks.find(st => st.tier === 'guided-only');
  if (far) {
    const [action] = routeFor(far.offset, false);
    return {
      action,
      then: null,
      text: isFarRest(far.offset)
        ? `The ${far.name} stick rests ${fmt(far.offset)} from center (last drift test), too far for Quick calibration. ${FAR_RESTART_FIRST} ${FAR_GUIDED_RARE}`
        : `The ${far.name} stick rests too far off-center for Quick calibration (${fmt(far.offset)} in the last drift test; Quick only starts within ${GUIDED_ONLY_MIN}%). Use Guided calibration.`,
    };
  }
  return null;
}

// Apertura di Quick con un test drift FRESCO (misurato dopo l'ultimo commit,
// sullo stesso controller) che mette già uno stick oltre il raggio di Quick o
// al bordo: la rotta di quickPreflightRoute diventa l'azione primaria e Quick
// resta come "Try Quick anyway" (runQuick invariato, nessun comando in nessun
// ramo). Con un test vecchio (un commit dopo) o assente: null, Quick normale.
export function quickEntryRoute(driftResult, fresh) {
  if (!fresh || !driftResult || driftResult.unstable === true) return null;
  return quickPreflightRoute(driftResult);
}

// Il test drift aveva lo stick fermo dentro il raggio ma vicino al limite: da
// qui un pollice e uno stick che si ferma appena oltre il 15% non si
// distinguono. Sotto questa soglia la preflight fallita resta un probabile
// pollice e quickPreflightCheckRoute tace.
export const QUICK_NEAR_LIMIT_PCT = 12;

// Quick non è partito e la sua stessa attesa ha visto uno stick FERMO oltre il
// raggio (diagnosi `off-center` di createQuickPreflightProbe, in
// js/quick-center-guard.js): riprovare Quick darebbe lo stesso esito, finché
// lo stick resta lì. A differenza del test drift, questa misura non distingue
// uno stick che riposa lì da un pollice che lo tiene fermo: il testo lo dice.
// Il bordo (Pinned, stessa regola del test drift) va a Range e poi Guided,
// tutto il resto a Guided, anche uno stick a cavallo del 15%. Null per ogni
// altra diagnosi, e quando l'ultimo test drift (stabile) ha visto proprio quello
// stick riposare entro il raggio: allora fermo fuori raggio adesso è con ogni
// probabilità un pollice, e il messaggio resta "Release both sticks".
export function quickPreflightCheckRoute(diag, driftResult = null) {
  if (diag?.reason !== 'off-center' || !diag.result) return null;
  const name = diag.side === 'right' ? 'right' : 'left';
  const stick = diag.result[name];
  if (!stick || !isNum(stick.offset)) return null;
  if (driftRestedInside(driftResult, name)) {
    const before = driftResult[name].offset;
    if (!(before >= QUICK_NEAR_LIMIT_PCT)) return null;
    return {
      action: ACTION.guided,
      then: null,
      near: true,
      text: `The ${name} stick stayed still at ${fmt(stick.offset)} from center during the check; the last drift test measured it at ${fmt(before)}, just inside Quick’s ${GUIDED_ONLY_MIN}% limit. That can be a thumb on the stick, or a stick that sometimes stops just past ${GUIDED_ONLY_MIN}%. Release both sticks and try Quick again; if it repeats with nobody touching it, use Guided calibration.`,
    };
  }
  if (stickTier(diag.result, name)?.id === 'pinned') {
    const [first, then] = routeFor(null, true);
    return {
      action: first,
      then,
      text: `The ${name} stick stayed still at the very edge during the check. If nobody is touching it, Quick calibration can’t start or fix it: try Range calibration first. ${RANGE_THEN_CENTER}`,
    };
  }
  return {
    action: ACTION.guided,
    then: null,
    text: isFarRest(stick.offset)
      ? `The ${name} stick stayed still at ${fmt(stick.offset)} from center during the check. If nobody is touching it: ${FAR_RESTART_FIRST} ${FAR_GUIDED_RARE}`
      : `The ${name} stick stayed still at ${fmt(stick.offset)} from center during the check, and Quick only starts within ${GUIDED_ONLY_MIN}%. If nobody is touching it, use Guided calibration.`,
  };
}

// Il test drift ha misurato questo stick fermo (risultato non `unstable`) e
// dentro il raggio di Quick.
export function driftRestedInside(driftResult, side) {
  if (!driftResult || driftResult.unstable === true) return false;
  const tier = stickTier(driftResult, side)?.id;
  return !!tier && !['guided-only', 'pinned', 'moving'].includes(tier)
    && isNum(driftResult[side]?.offset) && driftResult[side].offset < GUIDED_ONLY_MIN;
}

// `writeLock`: la modalità di writeLockFor per lo stato attuale ('allowed',
// 'guarded', 'disabled'): l'invito a salvare compare solo con Write libero.
export function driftMessage(result, { previous = null, unsaved = false, writeLock = 'allowed' } = {}) {
  const tiers = ['left', 'right'].map(side => stickTier(result, side)).filter(Boolean);
  const worstTier = tiers.sort((a, b) => SEVERITY.indexOf(b.id) - SEVERITY.indexOf(a.id))[0];
  const worst = Math.max(result.left.offset, result.right.offset);
  const noisy = Math.max(result.left.noise, result.right.noise) > QUICK_DEFAULTS.noiseWorn;
  let text;
  switch (worstTier?.id) {
    case 'moving':
      text = 'The sticks kept moving during the test. Leave both sticks untouched and run it again. If this continues, the signal may be unstable; this test does not determine its cause.';
      break;
    case 'pinned':
      text = `Pinned at the edge: ${describeTier('pinned').advice}`;
      break;
    case 'guided-only':
      text = isFarRest(worst)
        ? `Severe offset (${pct(worst)}). ${FAR_RESTART_FIRST} ${FAR_GUIDED_RARE}`
        : `Severe offset (${pct(worst)}). ${describeTier('guided-only').advice}`;
      break;
    case 'marked':
      text = `Marked drift detected. ${describeTier('marked').advice}`;
      break;
    case 'mild':
      text = `Mild drift detected. ${describeTier('mild').advice}`;
      break;
    case 'within-1-step':
      text = 'Within 1 step of center: fine to use as it is. Quick calibration often brings it to the floor if you want it perfect.';
      break;
    default:
      text = 'Sticks correctly centered. No calibration needed.';
  }
  // Con una calibrazione attiva ma non salvata, "No calibration needed" o
  // "fine to use as it is" dicono di non fare nulla proprio al momento di
  // decidere se scrivere: chi salta Write perde il risultato allo spegnimento.
  // Qui il testo sostiene il salvataggio, salvo quando il risultato non è
  // migliore di prima o Write è bloccato o protetto (lì decide il pannello
  // dell'esito, con il suo blocco).
  const settled = !worstTier || worstTier.id === 'centered' || worstTier.id === 'within-1-step';
  if (unsaved && settled) {
    const before = previous ? Math.max(previous.left.offset, previous.right.offset) : null;
    const where = worstTier?.id === 'within-1-step' ? 'Within 1 step of center now.' : 'Centered now.';
    if (writeLock === 'disabled') text = `${where} Write is off for this calibration: see the result panel for why.`;
    else if (writeLock === 'guarded' || (before !== null && worst > before + 1e-9))
      text = `${where} This is not better than before the calibration: check the result panel before writing it to memory.`;
    else text = `${where} This calibration is still temporary: write it to memory to keep it.`;
  }
  if (noisy && worstTier?.id !== 'moving') {
    text += ' The signal is also noisy. Retest with both sticks untouched; this reading does not determine the cause. Left connected and untouched, the page also watches for a stick contact that jumps on its own.';
  }
  if (previous && unsaved) {
    const before = Math.max(previous.left.offset, previous.right.offset);
    text = `Worst stick: before ${formatOffset(before)} → now ${formatOffset(worst)}. ${text}`;
  }
  return { text, tier: worstTier?.id ?? null, recommendation: worstTier?.recommendation ?? null };
}

/* ------------------------------ HTML e log ------------------------------ */

export const escapeHtml = s => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// HTML del pannello #calib-outcome. Tutto il testo passa da escapeHtml: i
// messaggi d'errore vengono dal controller o dal browser.
export function outcomeHtml(view) {
  if (!view) return '';
  const e = escapeHtml;
  const rows = view.sticks?.length
    ? `<dl class="outcome-sticks">${view.sticks.map(r => `<div><dt>${e(r.side)}</dt><dd>${r.before ? `<span class="outcome-before">${e(r.before)}</span> <span aria-hidden="true">→</span><span class="sr-only"> to </span> ` : ''}<b>${e(r.after ?? 'not measured')}</b></dd></div>`).join('')}</dl>`
    : '';
  const lines = view.lines.map(l => `<p>${e(l)}</p>`).join('');
  const repair = view.repair
    ? `<details class="outcome-repair"><summary>What to check if the signal stays noisy</summary><ol>${REPAIR_STEPS.map(s => `<li>${e(s)}</li>`).join('')}</ol></details>`
    : '';
  const actions = view.actions?.length
    ? `<div class="outcome-actions">${view.actions.map(a => `<button type="button" class="btn btn-secondary btn-sm" data-outcome-action="${e(a.id)}">${e(a.label)}</button>`).join('')}</div>`
    : '';
  // Solo per un esito buono; la pagina lo mostra (data-save="on" sul
  // pannello) quando c'è davvero qualcosa da salvare e Write è libero.
  const save = view.tone === 'ok' && !view.poisoned
    ? `<div class="outcome-save"><p>${e(SAVE_CTA_TEXT)}</p><button type="button" class="btn btn-primary btn-sm" data-outcome-action="write">Write to memory</button></div>`
    : '';
  return `<h3 class="outcome-title">${e(view.title)}</h3>${rows}${lines}${repair}${save}${actions}`;
}

// Riga del pannello log, coerente col pannello: "complete" solo quando lo è.
export function outcomeLogLine(run) {
  const { outcome, worst } = run;
  if (outcome === 'catastrophic' || (isNum(worst) && worst >= QUICK_CATASTROPHIC_PCT)) {
    return `Quick calibration stopped: last pass at ${worst.toFixed(1)}%, the result must not be saved.`;
  }
  if (outcome === 'moved') return 'Quick calibration stopped before the next pass: the sticks were not released.';
  if (!isNum(worst)) return 'Quick calibration applied, result not verified.';
  return `Quick calibration complete (${outcome}, worst stick ${formatOffset(worst)}).`;
}

// Riepilogo per il modale di Write: le cifre per stick e, se c'è, l'avviso.
export function flashSummary(view, lock) {
  const rows = view?.sticks ?? [];
  const numbers = rows.filter(r => r.after).map(r => `${r.side}: ${r.before ? `${r.before} → ` : ''}${r.after}`);
  const warnings = lock.reasons.filter(r => r.mode === 'guarded').map(r => r.text);
  return { numbers, warnings, guarded: lock.mode === 'guarded', disabled: lock.mode === 'disabled' };
}

/* ------------------------------ replay ------------------------------ */

// Renderer per ops/sim/replay-telemetry.mjs --renderer: dai fatti di una
// sessione reale (v1, 9 campi) costruisce la vista e il blocco di Write come
// la pagina. `nvStatus` di default `locked`: il caso che mostra più testo.
export function render(outcome, facts) {
  const run = {
    outcome,
    worst: facts.worst,
    beforeWorst: facts.beforeWorst,
    bestWorst: facts.bestWorst,
    committed: true,
    session: facts.session ?? null,
  };
  const view = quickOutcomeView(run, { nvStatus: facts.nvStatus ?? 'locked' });
  const lock = writeLockFor({ center: view.center });
  const html = outcomeHtml(view);
  return {
    title: view.title,
    tone: view.tone,
    lock: lock.mode,
    writeDisabled: lock.mode === 'disabled',
    writeGuarded: lock.mode === 'guarded',
    showsWorn: view.outcome === 'worn' || /worn/i.test(view.title),
    htmlLength: html.length,
  };
}
