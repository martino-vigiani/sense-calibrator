// Modello di controller del banco: si monta sopra FakeDualSense (che resta il
// firmware) con equipBench, quindi vale sia per la pagina intera sia per
// `run.mjs --scenario bench`. Aggiunge ciò che il modello storico non ha:
//   - scheda, firmware, seriale, report 0x20, firmware che rifiuta gli avvii
//   - errore di cattura persistente per asse con verso che dipende dalla scheda
//   - punto di arresto dopo ogni rilascio (isteresi + dispersione + creep)
//   - contatto instabile, rumore proprio
//   - consegna dei report con ritardi, blocchi e gruppi allo stesso istante
//   - avvio rifiutato con una sessione aperta, range che si apre e si chiude
//   - Restart che spegne davvero, spegnimento a mano, cavo staccato
// Unità: LSB del byte di report, come FakeDualSense. Tutto model-verified.
import { FakeDualSense } from '../fake-dualsense.mjs';
import { BOARD_CODES, FW_NORMAL, FW_REFUSING } from './params.mjs';
import { expo, gauss, logNormal, logUni, pick, rng, sign, studentPair, uni } from './rand.mjs';

// Corsa meccanica in LSB dal centro fisico [ass]: un po' oltre il fondo scala
// del byte, sennò uno stick decentrato non arriverebbe più al bordo opposto.
const TRAVEL = 145;
export const PCT = 1.275; // LSB per punto percentuale
const AXES = [['LX', 'LY'], ['RX', 'RY']];

function offsetVector(r, radiusLsb, P, side) {
  if (radiusLsb >= 50 * PCT) {
    // Oltre metà corsa: un asse incollato vicino al bordo.
    const minusX = r() < P.rest.farLeftMinusX;
    const minor = gauss(r) * 6;
    if (minusX) return [-radiusLsb, minor];
    return r() < 0.5 ? [radiusLsb * (side === 0 ? 1 : sign(r)), minor] : [minor, radiusLsb * sign(r)];
  }
  const ratio = r() * 2 * P.rest.minorRatio;
  const major = radiusLsb / Math.hypot(1, ratio);
  const v = [major * sign(r), major * ratio * sign(r)];
  return r() < 0.5 ? v : [v[1], v[0]];
}

export function drawCapture(r, P, board) {
  const C = P.capture;
  const table = C[C.groups[board] ?? 'mid'];
  return AXES.map(pair => pair.map(axis => {
    const [plus, minus, median, sigma] = table[axis];
    const u = r(), size = Math.min(C.maxLsb, logNormal(r, median, sigma));
    // positivo = l'uscita dopo la passata legge verso +
    return u < plus ? size : u < plus + minus ? -size : 0;
  }));
}

// Un controller. `r` è solo suo: stesso seme, stesso controller.
export function drawController(r, P, override = {}) {
  const board = override.board ?? pick(r, P.boards);
  const refuses = r() < P.refusingShare050 && board === 'BDM-050';
  const worst = r() < P.rest.leftWorst ? 0 : 1;
  const band = P.rest.bands[Number(pick(r, Object.fromEntries(P.rest.bands.map((b, i) => [i, b[2]]))))];
  const worstLsb = Math.min(126, logUni(r, band[0], band[1]) * PCT * (P.rest.quieter[board] ?? 1));
  const otherLsb = Math.min(worstLsb, logNormal(r, P.rest.otherLsb.median, P.rest.otherLsb.sigma));
  const capture = drawCapture(r, P, board);
  const sticks = [0, 1].map(i => {
    const rest = offsetVector(r, i === worst ? worstLsb : otherLsb, P, i);
    const worn = r() < P.noise.wornP;
    const wornLsb = uni(r, P.noise.wornLsb), quietLsb = logNormal(r, P.noise.median, P.noise.sigma);
    const L = P.landing;
    const creeps = r() < L.creepP, creepLsb = uni(r, L.creepLsb), creepMs = uni(r, L.creepMs);
    return {
      rest,
      noise: worn ? wornLsb : quietLsb,
      landLsb: logNormal(r, L.lsb, L.sigma),
      creepLsb: creeps ? creepLsb : 0,
      creepMs,
      capture: capture[i],
      contact: null,
    };
  });
  const faulty = r() < P.contact.p, fs = r() < 0.5 ? 0 : 1, fa = r() < 0.5 ? 0 : 1, span = uni(r, P.contact.spanLsb);
  if (faulty) sticks[fs].contact = { axis: fa, span };
  return {
    board, fw: refuses ? FW_REFUSING : FW_NORMAL, refuses,
    serial: `E8${String(Math.floor(r() * 1e9)).padStart(9, '0')}`,
    sticks,
    lateMs: logNormal(r, P.timing.lateMs, P.timing.lateSigma),
    batch: r() < P.timing.batchP ? Math.round(uni(r, P.timing.batch)) : 1,
    ...override,
  };
}

// FakeDualSense con il profilo del banco. `seed` alimenta il rumore dei report
// (generatore del fake) e un secondo generatore per tutto il resto.
export function makeBenchDevice(clock, profile, { seed, P }) {
  const dev = new FakeDualSense({
    clock, seed,
    sticks: profile.sticks.map(s => ({ drift: [...s.rest], noise: s.noise, bias: { axis: 0, B: 0 } })),
    fw: { sf: 0, cmdMs: [2, 6] },
    timing: { period: P.timing.periodMs, jitter: 0, gapProb: 0, gapMs: [0, 0] },
    hand: { schedule: [] },
    module: { beginWhileOpen: 'refuse' },
  });
  return equipBench(dev, profile, { seed, P });
}

export function equipBench(dev, profile, { seed, P }) {
  const r = rng((seed ^ 0x5bd1e995) >>> 0);
  const { clock } = dev;
  const C = P.capture;
  dev.profile = profile;
  dev.module.beginWhileOpen = 'refuse';
  dev.rangeOpen = false;
  dev.rangeEnds = 0;
  dev.refusedBegins = 0;
  // Verità per gli invarianti: posizione di ogni stick a ogni campione.
  dev.sampleLog = [];
  dev.sticks.forEach((s, i) => {
    const p = profile.sticks[i];
    s.noise = p.noise;
    s.home = [...s.rest]; // punto medio di arresto
    s.creep = null;
    s.contactOn = false;
    s.contactFlip = 0;
  });

  // ---------------------------------------------------------------- stick
  const displacement = (si, ax, t) => {
    let v = 0;
    for (const h of dev.touches) {
      if (h.stick !== si || t < h.t0 || t > h.t0 + h.dur + h.tail) continue;
      const a = t <= h.t0 + h.dur ? 1 : Math.exp(-(t - h.t0 - h.dur) / (h.tail / 4));
      v += a * (h.at ? h.at(t, ax) : h.amp[ax]);
    }
    return v;
  };
  dev.displacement = displacement;
  const creepAt = (s, ax, t) => (s.creep ? s.creep.amp[ax] * Math.exp(-(t - s.creep.t0) / s.creep.ms) : 0);
  dev.pos = (si, ax, t) => {
    const s = dev.sticks[si];
    let v = s.rest[ax] + s.noise * gauss(dev.r) + creepAt(s, ax, t) + displacement(si, ax, t);
    const c = profile.sticks[si].contact;
    if (c && c.axis === ax && s.contactOn && t >= s.contactFlip) v += c.span;
    return Math.max(-TRAVEL, Math.min(TRAVEL, v)); // la corsa meccanica finisce lì
  };
  // Uno stick lasciato andare: `dir` è il verso da cui torna.
  dev.land = (si, dir, scale = 1) => {
    const s = dev.sticks[si], p = profile.sticks[si], L = P.landing;
    const n = Math.hypot(...dir) || 1;
    const t = studentPair(r, L.nu);
    const h = L.directional;
    const e = [0, 1].map(ax => p.landLsb * (h * 1.4 * (dir[ax] / n) + scale * Math.sqrt(1 - h * h) * t[ax]));
    const len = Math.hypot(...e), k = len > L.maxLsb ? L.maxLsb / len : 1;
    s.rest = [0, 1].map(ax => Math.max(-127, Math.min(127, s.home[ax] + e[ax] * k)));
    s.creep = p.creepLsb ? { t0: clock.now(), ms: p.creepMs, amp: [0, 1].map(ax => p.creepLsb * (dir[ax] / n)) } : null;
    dev.lastLanding = clock.now();
  };
  // Un riposo spostato di netto (colpo, caduta): entrambi gli stick, stesso verso.
  dev.knock = lsb => { for (const s of dev.sticks) { s.home[0] = Math.max(-120, Math.min(120, s.center[0] + lsb)); s.rest[0] = s.home[0]; } };
  // Mano: spinge lo stick per `dur` ms e lo lascia. `to` è lo spostamento in
  // LSB (o `at(t, ax)`); `lands: false` per una mano che non cambia il riposo.
  // Ritorna { release() } per lasciare prima del previsto.
  dev.push = ({ stick, t0 = clock.now() + 10, dur, tail = uni(r, P.landing.returnMs), to, at, lands = true, held = false }) => {
    const touch = { stick, t0, dur, tail, amp: to, at };
    dev.touches.push(touch);
    let done = false, timer = null;
    const end = () => {
      if (done) return;
      done = true;
      const t = Math.min(clock.now(), touch.t0 + touch.dur);
      const dir = [0, 1].map(ax => (at ? at(t, ax) : to[ax]));
      if (lands) dev.land(stick, dir, held ? P.landing.heldScale : 1);
      // via i tocchi finiti: pos() li scorre a ogni report
      clock.setTimeout(() => { dev.touches = dev.touches.filter(h => h !== touch); }, touch.tail + 20);
    };
    timer = clock.setTimeout(end, Math.max(0, t0 + dur - clock.now()));
    return {
      release() {
        if (done) return;
        clock.clearTimeout(timer);
        touch.dur = Math.max(0, clock.now() - touch.t0);
        end();
      },
    };
  };

  // Contatto instabile: alterna fasi buone e raffiche che saltano fra due livelli.
  dev.sticks.forEach((s, i) => {
    if (!profile.sticks[i].contact) return;
    const burst = () => {
      s.contactOn = true;
      const until = clock.now() + uni(r, P.contact.highMs);
      const flip = () => {
        if (dev.dead) return;
        if (clock.now() >= until) { s.contactOn = false; clock.setTimeout(burst, uni(r, P.contact.lowMs)); return; }
        s.contactFlip = s.contactFlip === Infinity ? 0 : Infinity;
        clock.setTimeout(flip, uni(r, P.contact.flipMs));
      };
      flip();
    };
    clock.setTimeout(burst, uni(r, P.contact.lowMs));
  });

  // --------------------------------------------------------------- report
  // Il controller produce un report ogni 4 ms esatti; a variare è la consegna.
  let chain = 0, grid = clock.now(), nextStall = clock.now() + expo(r, 1000 / P.timing.stallPerS), blockedUntil = 0;
  dev.schedule = () => {
    const id = ++chain;
    grid = Math.max(grid, clock.now());
    const step = () => {
      grid += P.timing.periodMs * profile.batch;
      if (grid >= nextStall) {
        blockedUntil = grid + Math.min(4000, logNormal(r, P.timing.stallMs, P.timing.stallSigma));
        nextStall = blockedUntil + expo(r, 1000 / P.timing.stallPerS);
      }
      const at = Math.max(clock.now(), blockedUntil, grid + expo(r, profile.lateMs));
      clock.setTimeout(() => {
        if (dev.stopped || id !== chain) return;
        for (let k = 0; k < profile.batch; k++) dev.emit();
        step();
      }, at - clock.now());
    };
    step();
  };

  // Riaprire il dispositivo (Connect, ricarica, ricollegamento) fa ripartire i report.
  const open = dev.open.bind(dev);
  dev.open = () => {
    if (dev.unplugged) return Promise.reject(dev.closedError());
    if (dev.stopped && !dev.dead) { dev.stopped = false; dev.schedule(); }
    return open();
  };

  // ------------------------------------------------------------- firmware
  const command = dev.command.bind(dev);
  dev.command = (id, buf) => {
    if (id !== 0x82) { command(id, buf); return; }
    const [op, , target] = buf;
    if (target === 1) {
      if (op === 1 && (profile.refuses || dev.rangeOpen)) { dev.refusedBegins++; dev.response = [0x83, 0, 0, 0]; return; }
      if (op === 1 && dev.cal) dev.refusedBegins++;
      if (op === 2 && profile.refuses) { dev.response = [0x83, 1, 1, 3]; return; }
      if (op === 3 && dev.cal) {
        const t = clock.now();
        const out = [0, 1].map(si => [0, 1].map(ax => Math.max(-TRAVEL, Math.min(TRAVEL, dev.sticks[si].rest[ax] + displacement(si, ax, t))) - dev.sticks[si].center[ax]));
        dev.sampleLog.push({ t, session: dev.counts.begin, fresh: dev.touches.some(h => t - h.t0 >= 0 && t - h.t0 < 30), out });
      }
      const closing = op === 2 && dev.cal && dev.cal[0][0].length > 0;
      command(id, buf);
      if (closing) capture();
      return;
    }
    if (target === 2) {
      if (op === 1) {
        if (profile.refuses || dev.cal || dev.rangeOpen) { dev.refusedBegins++; dev.response = [0x83, 0, 0, 0]; return; }
        dev.rangeOpen = true;
      } else if (op === 2) {
        if (!dev.rangeOpen) { dev.response = [0x83, 1, 2, 3]; return; }
        dev.rangeOpen = false;
        dev.rangeEnds++;
      }
    }
    command(id, buf);
  };
  // Dopo un calibEnd con campioni: errore di cattura del controller, che da una
  // passata all'altra resta, si sposta di poco o per una volta non c'è.
  let captures = 0;
  const current = profile.sticks.map(s => [...s.capture]);
  function capture() {
    captures++;
    dev.sticks.forEach((s, i) => {
      for (const ax of [0, 1]) {
        const base = profile.sticks[i].capture[ax];
        const u = r(), g = gauss(r), fresh = gauss(r);
        if (base !== 0 && captures > 1) {
          if (u >= C.jump.same + C.jump.small) current[i][ax] = 0;
          else if (u >= C.jump.same || current[i][ax] === 0) current[i][ax] = base + g * C.jump.smallLsb;
        }
        s.center[ax] -= C.floorPhase + C.fresh * fresh + current[i][ax];
      }
    });
    dev.persistIfUnlocked();
  }

  // --------------------------------------------- info, seriale, Restart
  const nvs = dev.nvsCommand.bind(dev);
  dev.nvsCommand = buf => {
    if (buf[0] === 1 && buf[1] === 19) {
      dev.nvResponse = profile.serial ? [0x81, 1, 19, 2, ...new TextEncoder().encode(profile.serial)] : [0x81, 0, 0, 0];
      return;
    }
    if (buf[0] === 1 && buf[1] === 1) { dev.onReboot?.(); return; }
    nvs(buf);
  };
  const receive = dev.receiveFeatureReport.bind(dev);
  dev.receiveFeatureReport = id => {
    if (id !== 0x20) return receive(id);
    const bytes = new Uint8Array(64);
    bytes[0] = 0x20;
    bytes.set(new TextEncoder().encode('Sep 13 2023'), 1);
    bytes.set(new TextEncoder().encode('10:20:30'), 12);
    const view = new DataView(bytes.buffer);
    view.setUint32(24, (BOARD_CODES[profile.board] ?? 0) << 8, true);
    view.setUint32(28, profile.fw, true);
    return receive(0x83).then(() => view);
  };
  const powerCycle = dev.powerCycle.bind(dev);
  dev.powerCycle = () => { powerCycle(); dev.rangeOpen = false; };
  // Residuo vero in % (riposo − centro), senza rumore né mano.
  dev.trueOff = () => dev.sticks.map(s => Math.hypot(s.rest[0] - s.center[0], s.rest[1] - s.center[1]) / PCT);
  dev.kill = () => { dev.dead = true; dev.stopped = true; };
  return dev;
}
