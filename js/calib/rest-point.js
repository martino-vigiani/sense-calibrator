'use strict';

// Quale punto di riposo merita di diventare il centro? SPENTO e non collegato
// alla pagina: vedi docs/new-algorithm.md per le prove e per come collegarlo.
//
// Quick centra lo stick dove si trova in quel momento, ma dopo ogni rilascio
// lo stick si ferma in un punto un po' diverso: quel riposo è un solo tiro
// dalla nuvola degli arrivi. Questo modulo guarda i rilasci (`Landing` di
// js/calib/landing.js) PRIMA di una calibrazione e dice quando lo stick è
// fermo vicino alla mediana dei suoi ultimi arrivi, cioè in un punto tipico.
//
// È solo un consiglio: non autorizza nulla, non sostituisce il guard del 15%
// né la tenuta prima di ogni passata, e non manda comandi. `ready` e `abstain`
// lasciano entrambi il flusso di oggi com'è; `collect` può solo suggerire un
// altro rilascio. Puro: niente DOM, HID o timer.

export const REST_POINT_DEFAULTS = Object.freeze({
  enabled: false, // si accende solo passo per passo, secondo il documento
  first: 3,       // rilasci minimi prima di giudicare
  tolLsb: 1,      // distanza massima dalla mediana, in LSB (Euclidea)
  cap: 8,         // oltre, si smette di chiedere; è anche la finestra di memoria
});

const STICKS = ['left', 'right'];

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Mediana per asse di una lista di [x, y]. Con quattro rilasci fa bene quanto
// le reti neurali e il filtro di Kalman provati in ops/ml.
export function landingCenter(points) {
  if (!points.length) return null;
  return [median(points.map(p => p[0])), median(points.map(p => p[1]))];
}

// push(landing) dopo ogni rilascio; status(stick) ritorna
//   { advice, count, center, distLsb }
//   advice: 'off'      modulo spento
//           'collect'  servono altri rilasci
//           'ready'    lo stick è fermo in un punto tipico
//           'abstain'  tetto raggiunto senza un punto tipico: nessun consiglio
// reset() va chiamato quando cambia il frame o il controller: dopo ogni commit
// (Quick, Guided, Range), a uno scollegamento e a un riavvio.
export function createRestPointAdvisor(options = {}) {
  const p = { ...REST_POINT_DEFAULTS, ...options };
  let state;
  const reset = () => { state = Object.fromEntries(STICKS.map(s => [s, { count: 0, points: [] }])); };
  reset();

  function push(landing) {
    const s = p.enabled === true && landing && Object.hasOwn(state, landing.stick) ? state[landing.stick] : null;
    const xy = landing?.landAxes;
    if (!s || !Array.isArray(xy) || xy.length !== 2 || !xy.every(Number.isFinite)) return false;
    s.count += 1;
    s.points.push([xy[0], xy[1]]);
    if (s.points.length > p.cap) s.points.shift();
    return true;
  }

  function status(stick) {
    if (p.enabled !== true) return { advice: 'off', count: 0, center: null, distLsb: null };
    const { count, points } = state[stick];
    const center = landingCenter(points);
    if (!center) return { advice: 'collect', count, center, distLsb: null };
    const [x, y] = points[points.length - 1];
    const distLsb = Math.hypot(x - center[0], y - center[1]);
    const advice = count < p.first ? 'collect'
      : distLsb <= p.tolLsb ? 'ready'
      : count >= p.cap ? 'abstain' : 'collect';
    return { advice, count, center, distLsb };
  }

  return { push, status, reset, params: Object.freeze(p) };
}
