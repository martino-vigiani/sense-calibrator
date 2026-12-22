// Parametri del banco: costanti scritte a mano e arrotondate, nessun dato di
// singole sessioni. Origine di ogni gruppo:
//   [agg]  arrotondata guardando gli aggregati della telemetria v2, finestra di
//          taratura (primo giorno della visita 13 ott – 30 nov 2026; dicembre è
//          la verifica e non è stato usato)
//   [tun]  scelta girando il simulatore contro gli aggregati della stessa finestra
//   [ass]  assunzione: la telemetria non la può identificare
// `ops/sim/bench/fit-check.mjs` ricalcola gli aggregati [agg] dal file reale e
// segnala le costanti che si sono allontanate. Elenco completo nel README.

export const BOARD_CODES = {
  'BDM-010': 0x03, 'BDM-020': 0x04, 'BDM-030': 0x05, 'BDM-040': 0x06,
  'BDM-050': 0x07, 'BDM-060R': 0x09, 'BDM-060M': 0x11, 'BDM-060X': 0x13,
};
export const FW_REFUSING = 0x010f0000;
export const FW_NORMAL = 0x0110002a;

const freeze = o => { Object.values(o).forEach(v => { if (v && typeof v === 'object') freeze(v); }); return Object.freeze(o); };

export const BENCH_PARAMS = freeze({
  // [agg] quota di visite per scheda
  boards: { 'BDM-030': 0.30, 'BDM-050': 0.20, 'BDM-040': 0.19, 'BDM-020': 0.13, 'BDM-010': 0.10, 'BDM-060R': 0.04, 'BDM-060M': 0.04 },
  // [agg] BDM-050 con fw 0x010F0000: ogni avvio rifiutato
  refusingShare050: 0.06,

  // Posizione di riposo all'arrivo (stick peggiore, raggio in % della corsa).
  rest: {
    // [agg] quote per fascia [da, a, quota]; dentro la fascia log-uniforme
    bands: [[0.3, 1.2, 0.03], [1.2, 1.6, 0.05], [1.6, 3.5, 0.19], [3.5, 8, 0.31], [8, 15, 0.20], [15, 50, 0.14], [50, 90, 0.04], [90, 100, 0.04]],
    quieter: { 'BDM-060R': 0.5, 'BDM-060M': 0.5, 'BDM-060X': 0.5 }, // [agg] schede nuove: partenze a metà
    leftWorst: 0.65,        // [agg]
    otherLsb: { median: 2.5, sigma: 0.8 }, // [agg] raggio dell'altro stick, LSB
    minorRatio: 0.45,       // [agg] asse minore ≈ quota uniforme 0..x del maggiore
    farLeftMinusX: 0.7,     // [agg] oltre il 50% quasi sempre X negativo
  },

  // Rumore a riposo (LSB). [tun] sui p95 delle finestre `rest`.
  noise: { median: 0.06, sigma: 0.5, wornP: 0.04, wornLsb: [0.6, 2.8] },

  // Dove si ferma lo stick dopo un rilascio, attorno al suo punto medio.
  landing: {
    lsb: 1.0, sigma: 0.85,  // [agg] scala per asse, lognormale fra stick
    nu: 3,                  // [agg] code (p95/p50 dentro lo stick ≈ 3.3)
    directional: 0.2,       // [agg] lo stick resta verso il lato da cui torna: dopo Guided, che
                            // finisce sempre in basso a destra, tutti e 4 gli assi pendono a +
    heldScale: 0.6,         // [agg] un rilascio dopo una tenuta disperde meno di un colpetto
    maxLsb: 40,
    returnMs: [40, 160],    // [ass] molla: durata del ritorno
    creepP: 0.12, creepLsb: [2, 7], creepMs: [800, 4000], // [ass]
  },

  // Errore di cattura persistente del centro, per gruppo di schede e per asse:
  // [p verso +uscita, p verso −uscita, mediana LSB, sigma] ([agg] sui residui
  // dopo la prima passata). In uscita: "+" = lo stick legge verso + dopo la
  // passata. Il pavimento cade quasi sempre sul byte 128 (+0.5), non a cavallo.
  capture: {
    floorPhase: 0.43, fresh: 0.22,   // [agg] uscita dopo un calibEnd perfetto
    groups: {
      'BDM-010': 'old', 'BDM-020': 'old', 'BDM-030': 'mid', 'BDM-040': 'new', 'BDM-050': 'new',
      'BDM-060R': 'pro', 'BDM-060M': 'pro', 'BDM-060X': 'pro',
    },
    old: { LX: [0.12, 0.01, 2.4, 0.7], LY: [0.03, 0.03, 2, 0.8], RX: [0.04, 0.01, 2, 0.8], RY: [0.01, 0.01, 2, 0.8] },
    mid: { LX: [0.13, 0.01, 2.2, 0.6], LY: [0.01, 0.02, 1.6, 0.6], RX: [0.05, 0.01, 1.8, 0.7], RY: [0.03, 0.01, 1.5, 0.6] },
    new: { LX: [0.01, 0.06, 6, 0.8], LY: [0.04, 0.04, 1.8, 0.9], RX: [0.03, 0.02, 1.8, 0.7], RY: [0.02, 0.02, 2.2, 0.8] },
    pro: { LX: [0.01, 0, 1.5, 0.4], LY: [0, 0, 1, 0.4], RX: [0.01, 0, 1.5, 0.4], RY: [0, 0, 1, 0.4] },
    maxLsb: 45,
    // [agg] da una passata alla successiva l'errore resta uguale, si sposta di
    // poco, oppure sparisce per quella passata
    jump: { same: 0.8, small: 0.13, smallLsb: 1.5 },
  },

  // [ass] quota di controller con contatto instabile (js/calib/contact-fault.js)
  contact: { p: 0.01, lowMs: [300, 8000], highMs: [300, 5000], spanLsb: [3, 5], flipMs: [4, 60] },

  // Consegna degli input report alla pagina. [agg] sulle finestre `rest`.
  timing: {
    periodMs: 4,
    lateMs: 0.5, lateSigma: 1.1,        // ritardo esponenziale, media per visita
    stallPerS: 0.04, stallMs: 12, stallSigma: 1.2, // blocchi della pagina
    batchP: 0.012, batch: [2, 4],       // consegna a gruppi con lo stesso istante
  },

  // [ass] cavo o porta che cede da solo, per minuto
  cable: { perMin: 0.004 },

  user: {
    // Mano già sullo stick quando parte una calibrazione. [tun] sulle preflight
    // di chi riposa sotto il 15%.
    // Una parte delle persone tiene il controller in mano con i pollici sugli
    // stick a ogni tentativo: nei dati le preflight fallite arrivano in fila.
    holderP: 0.22, holderHand: 0.85,
    handAtStart: 0.08, handMs: 11000, handSigma: 0.8, handMovingP: 0.6, handAmpLsb: [8, 70],
    promptMs: 2500,                    // [ass] reazione a "Let go of both sticks"
    promptP: 0.5,                      // [ass] quota che reagisce
    touchPerS: 0.012,                   // [tun] tocchi durante la calibrazione
    touchMs: [80, 900], touchAmpLsb: [4, 50],
    // Fra un'operazione e l'altra. [agg] per la crescita del fuori centro senza
    // rilasci registrati; non si distingue da un vero scivolamento.
    handling: { afterMs: 70_000, perS: 1 / 75, ampLsb: [8, 28] },
    flicks: { p: 0.75, mean: 12, peak: [0.5, 1], ms: [60, 500], everyMs: [500, 2500] }, // [tun]
    thinkMs: 9000, thinkSigma: 1.0,    // [ass] pausa prima della prossima azione
    saveMs: 13_000, saveSigma: 1.0,      // [agg] attesa prima di Write
    saveAllowed: 0.7, saveGuarded: 0.5, // [agg]
    endUnplug: 0.7,                    // [agg] fine visita: cavo staccato, sennò pagina chiusa
    // Prima operazione secondo la posizione di riposo (stick peggiore, %):
    // [quick, guided, range]. [agg]
    first: [[1.6, 0.88, 0.09, 0.03], [15, 0.83, 0.12, 0.05], [50, 0.35, 0.60, 0.05], [90, 0.36, 0.54, 0.10], [101, 0.15, 0.50, 0.35]],
    // Dopo un esito: [quick, guided, range], il resto chiude la visita. [agg]
    next: {
      'quick:centered': [0.38, 0.19, 0.10], 'quick:preflight': [0.55, 0.28, 0.07],
      'quick:already-centered': [0.70, 0.06, 0.02], 'quick:within-1-step': [0.53, 0.18, 0.04],
      'quick:residual-deterministic': [0.40, 0.36, 0.02], 'quick:stalled': [0.47, 0.09, 0],
      'quick:*': [0.6, 0.18, 0.04],
      'guided:done': [0.41, 0.12, 0.19], 'guided:error': [0.28, 0.20, 0.08], 'guided:disconnected': [0.15, 0.12, 0.01],
      'range:complete': [0.51, 0.21, 0.09], 'range:incomplete': [0.25, 0.10, 0.49], 'range:*': [0.17, 0.04, 0.11],
      'none:*': [0.3, 0.1, 0.03],
    },
    maxOps: 14,
    // Guided. [tun] sugli esiti, sul passo di arresto e sui timeout.
    guided: {
      quickInstead: 0.6,               // [ass] segue "Run Quick instead" (build 20261219: nessun dato)
      farAnyway: 0.9,                  // [ass] "Try anyway" oltre il 50%
      nearAnyway: 0.8,                 // [ass] "Calibrate anyway" da quasi centrato
      cornerShort: 0.06,               // [ass] angolo non raggiunto
      slowReturnP: 0.08,
      holdsP: 0.35, holdsAgain: 0.35,  // [tun] preme Continue con gli stick ancora sull'angolo               // [ass] pollice che resta e accompagna
      redo: 0.5,                       // [tun] dopo un timeout rifà l'angolo, sennò ripreme e basta
      escape: 0.5,                     // [tun] usa l'uscita quando compare
      quit: 0.2,                      // [tun] rinuncia a ogni timeout
      stepMs: 8000, stepSigma: 0.6,    // [tun] legge, muove, preme: per passo
      quitByStop: 0.7,                 // [agg] rinuncia con Stop, sennò stacca il cavo
    },
    // Range. [tun]
    range: { quitP: 0.09, turnMs: 2000, turnSigma: 0.5, oneAtATime: 0.5, noticeMs: 5000, leadMs: [1500, 9000], sloppyP: 0.15, patienceMs: 18_000, finishAnyway: 0.85, checkP: 0.5 },
    restartP: 0.6,                     // [ass] con una sessione aperta usa Restart
    quickAnyway: 0.6,                  // [ass] "Try Quick anyway" quando la pagina indica un'altra via
    reloadP: 0.03,                     // [ass] ricarica la pagina fra due operazioni
  },
});
