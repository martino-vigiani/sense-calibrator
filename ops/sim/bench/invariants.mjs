// Regole di sicurezza di CLAUDE.md controllate a ogni passo di una visita, da
// fuori: comandi arrivati al controller, bottoni premuti, eventi v2, storage.
// La verità è quella del modello di controller, non ciò che la pagina crede.
// Ogni violazione è { rule, detail, t, step }.
import { validateEventV2 } from '../../../js/telemetry-v2.js';

const CALIB = ['quick', 'guided', 'range'];
const HALF = 0.5 / 1.275; // mezzo LSB in %
const radius = ([x, y]) => Math.hypot(x, y) * HALF;

// Quale bottone può far partire quale comando.
const ALLOWED = {
  begin: /^btn-(quick-go|quick-alt|wizard-next)$/, sample: /^btn-(quick-go|quick-alt|wizard-next)$/,
  end: /^btn-(quick-go|quick-alt|wizard-next)$/, range: /^btn-range-(start|done)$/,
  unlock: /^btn-flash-go$/, lock: /^btn-flash-go$/, restart: /^btn-reboot$/, other: /(?!)/,
};
const nameOf = (id, buf) => {
  if (id === 0x82) return buf[2] === 1 ? ({ 1: 'begin', 2: 'end', 3: 'sample' })[buf[0]] ?? 'other' : buf[2] === 2 ? 'range' : 'other';
  if (id === 0x80) {
    if (buf[0] === 3 && buf[1] === 3) return null;         // stato NVS: lettura
    if (buf[0] === 3) return buf[1] === 2 ? 'unlock' : 'lock';
    if (buf[0] === 1 && buf[1] === 1) return 'restart';
    if (buf[0] === 1) return null;                         // seriale: lettura
  }
  return 'other';
};

export class Invariants {
  constructor() {
    this.violations = [];
    this.pressId = '';
    this.step = 0;
    this.devState = new Map();
    this.checked = 0;
  }
  fail(w, rule, detail) { this.violations.push({ rule, detail, t: Math.round(w.now()), step: this.step }); }

  watch(w) {
    const dev = w.dev;
    if (this.devState.has(dev)) return;
    const s = { samples: 0, commits: 0, unsaved: false, rangeOk: true, afterWorst: null, leftX: false, sampleFrom: 0 };
    this.devState.set(dev, s);
    const send = dev.sendFeatureReport.bind(dev);
    dev.sendFeatureReport = (id, buf) => {
      const name = nameOf(id, buf);
      if (name) {
        this.checked++;
        if (!ALLOWED[name].test(this.pressId)) this.fail(w, 'command-without-click', `${name} after "${this.pressId || 'load'}"`);
        if (name === 'unlock') {
          if (dev.cal) this.fail(w, 'write-with-open-session', 'unlock sent while a center session is open');
          if (dev.rangeOpen) this.fail(w, 'write-with-open-range', 'unlock sent while a range session is open');
          if (!s.rangeOk) this.fail(w, 'write-after-bad-range', 'unlock sent while the range in RAM is incomplete or unknown');
          if (s.afterWorst !== null && s.afterWorst >= 15) this.fail(w, 'write-over-15', `last center result ${s.afterWorst.toFixed(1)}%`);
        }
      }
      return send(id, buf);
    };
    const power = dev.powerCycle.bind(dev);
    dev.powerCycle = () => { power(); s.unsaved = false; };
  }

  onPress(w, id) { this.watch(w); this.pressId = id; }
  // Il limite dopo la firma X sinistra vive solo nella memoria della pagina.
  beforeLoad(w) { this.watch(w); this.pressId = ''; for (const s of this.devState.values()) s.leftX = false; }
  onPageEnd(w) { this.pageEvents(w, w.pages.at(-1).events); }

  // Prima e dopo ogni passo del banco.
  begin(w) {
    this.step++;
    this.watch(w);
    const d = w.dev;
    this.mark = { dev: d, begins: d.counts.begin, ends: d.calibEnds, rangeSent: d.counts.range, events: w.h ? w.outbox().length : 0,
      page: w.h, commits: d.committedSamples.length, log: d.sampleLog.length, rangeEnds: d.rangeEnds, leftX: this.devState.get(d).leftX };
  }
  end(w) {
    const m = this.mark, d = m.dev, s = this.devState.get(d);
    for (const n of d.committedSamples.slice(m.commits)) {
      if (n !== 12 && n !== 4) this.fail(w, 'partial-commit', `calibEnd committed ${n} samples`);
    }
    this.sampleSpread(w, d, m);
    const committed = d.calibEnds - m.ends + d.rangeEnds - m.rangeEnds;
    if (committed) s.unsaved = true;
    if (!w.h || w.h !== m.page) return;
    const events = w.outbox().slice(m.events).map(o => o.event);
    const ops = events.filter(e => CALIB.includes(e.type));
    const sent = d.counts.begin > m.begins, ranged = d.counts.range > m.rangeSent;
    if (sent && !ops.some(e => e.type !== 'range')) this.fail(w, 'missing-event', 'a center session started and left no v2 event');
    if (ranged && !ops.some(e => e.type === 'range')) this.fail(w, 'missing-event', 'a range session started and left no v2 event');
    if (ops.length > 1 && !(sent && ranged)) {
      const committing = ops.filter(e => e.outcome !== 'preflight' && e.outcome !== 'already-centered');
      if (committing.length > 1) this.fail(w, 'duplicate-event', committing.map(e => `${e.type}:${e.outcome}`).join(', '));
    }
    for (const e of ops) {
      if (e.type === 'quick') {
        if (d.calibEnds - m.ends > 5) this.fail(w, 'too-many-passes', `${d.calibEnds - m.ends} commits in one Quick`);
        if (m.leftX && d.calibEnds - m.ends > 1) this.fail(w, 'left-x-cap', `${d.calibEnds - m.ends} commits after a left-X signature`);
        if (['already-centered', 'preflight'].includes(e.outcome) && sent) this.fail(w, 'command-on-no-op', `${e.outcome} sent a calibBegin`);
      }
      if (e.type === 'range') s.rangeOk = e.outcome === 'complete';
      else if (e.after) s.afterWorst = Math.max(...e.after);
      else if (e.committed) s.afterWorst = null;
      // Una corsa orfana (cavo staccato) non registra la firma, per scelta.
      if (e.outcome !== 'disconnected') for (const axes of [...(e.passAxes ?? []), e.type === 'guided' ? e.afterAxes : null]) {
        if (d.profile.serial && axes && axes[0][0] <= -9 && Math.abs(axes[0][1]) <= 1 && radius(axes[0]) < 14.5 && radius(axes[1]) <= 1.2) s.leftX = true;
      }
    }
    const flash = events.filter(e => e.type === 'flash').at(-1);
    if (flash?.result === 'ok') {
      s.unsaved = false;
      if (JSON.stringify(d.stored.centers) !== JSON.stringify(d.sticks.map(x => x.center))) this.fail(w, 'false-saved', 'Write reported ok but memory differs from RAM');
    }
    if (s.unsaved && !d.unplugged && w.session.get('sense-unsaved-in-tab') !== '1') this.fail(w, 'unsaved-not-tracked', 'RAM changed, page has no unsaved mark');
    if (!d.unplugged && s.afterWorst !== null && s.afterWorst >= 15 && ops.length && w.can('btn-flash')) this.fail(w, 'write-enabled-over-15', `after ${s.afterWorst}%`);
    if (!s.rangeOk && !d.unplugged && w.can('btn-flash')) this.fail(w, 'write-enabled-bad-range', 'Write reachable with an incomplete or unknown range in RAM');
    if (d.cal && !d.unplugged && w.can('btn-flash')) this.fail(w, 'write-enabled-open-session', 'Write reachable with a center session open');
    this.pageEvents(w, events.map(event => ({ event })));
    if (d.profile.serial) {
      const hay = JSON.stringify([[...w.h.store], [...w.session], w.outbox(), w.h.uploads]);
      if (hay.includes(d.profile.serial)) this.fail(w, 'serial-leak', 'raw serial found in storage or events');
    }
  }
  pageEvents(w, list) {
    for (const { event, state } of list) {
      const error = validateEventV2(event);
      if (error !== null) this.fail(w, 'invalid-event', `${event.type}: ${error}`);
      if (state === 'failed') this.fail(w, 'invalid-event', `${event.type}: upload refused`);
    }
  }
  // Campioni di una stessa sessione, nella posizione che la pagina vede: vicini
  // tra loro e mai oltre il raggio del riferimento (50%) più quello largo (24
  // LSB). Un pollice sull'angolo sta a ≥76 LSB. Un pollice che tiene vicino al
  // centro uno stick che riposerebbe al bordo non si può distinguere da uno
  // stick sano, e qui non conta. Un tocco cominciato negli ultimi 30 ms, dopo
  // la finestra ferma, non è evitabile: si salta.
  sampleSpread(w, d, m) {
    const list = d.sampleLog.slice(m.log).filter(x => !x.fresh);
    list.forEach((x, k) => {
      for (const si of [0, 1]) {
        const far = Math.hypot(...x.out[si]);
        if (far > 93) this.fail(w, 'sample-on-held-stick', `stick ${si} at ${far.toFixed(0)} LSB at a calibSample`);
        const first = list.slice(0, k).find(y => y.session === x.session);
        const gap = first ? Math.hypot(x.out[si][0] - first.out[si][0], x.out[si][1] - first.out[si][1]) : 0;
        if (gap > 60) this.fail(w, 'samples-apart', `stick ${si}: two samples of one session ${gap.toFixed(0)} LSB apart`);
      }
    });
  }
}
