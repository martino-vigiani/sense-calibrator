// Il mondo di una visita: un orologio, un controller, una pagina (il vero
// js/app.js nell'harness) e le azioni che una persona può fare. Si guida solo
// da fuori: bottoni raggiungibili, testo visibile, report HID, cavo. Mai lo
// stato interno di app.js: il banco deve restare valido se cambia dentro.
import { makeDocumentGuard } from './reach.mjs';
import { BenchClock, installDeterministicCrypto } from './clock.mjs';
import { BENCH_PARAMS } from './params.mjs';
import { rng, uni } from './rand.mjs';
import { makeBenchDevice } from './device.mjs';
import { subSeed } from './rand.mjs';
import { loadApp } from '../../../test/helpers/app-harness.mjs';

const plain = v => JSON.parse(JSON.stringify(v));
// Ordine degli angoli del wizard: (−,−) (+,−) (−,+) (+,+); y positiva = giù.
const CORNERS = [[-1, -1], [1, -1], [-1, 1], [1, 1]];

export class World {
  constructor({ seed, profile, P = BENCH_PARAMS, checks = null }) {
    installDeterministicCrypto(subSeed(seed, 0, 'crypto'));
    this.P = P;
    this.seed = seed;
    this.clock = new BenchClock();
    this.r = rng(subSeed(seed, 0, 'user'));
    this.checks = checks;
    this.pages = [];   // [{ sid, events: [{ event, state }], uploads }]
    this.trace = [];   // passi eseguiti, in parole
    this.store = {};
    this.session = new Map();
    this.devices = [];
    this.useDevice(profile, seed);
  }

  // Cambia controller (test di due controller nella stessa pagina).
  useDevice(profile, seed) {
    this.dev = makeBenchDevice(this.clock, profile, { seed: subSeed(seed, this.devices.length, 'device'), P: this.P });
    this.dev.onReboot = () => this.clock.setTimeout(() => this.powerOff(), 150);
    this.devices.push(this.dev);
    return this.dev;
  }

  async load({ authorized = true } = {}) {
    this.page = this.clock.page();
    this.checks?.beforeLoad?.(this);
    this.h = await loadApp({
      clock: this.page, authorized: authorized && !this.dev.unplugged ? [this.dev] : [],
      storage: this.store, session: this.session,
    });
    this.reach = makeDocumentGuard(this.h);
    if (!this.dev.unplugged) this.h.hid.chooser.push(this.dev);
    await this.wait(600);
  }

  // ------------------------------------------------------------- tempo
  now() { return this.clock.now(); }
  wait(ms) { return this.h.advance(ms); }
  // Aspetta una promise mentre `watch` guarda la pagina ogni 250 ms.
  async during(promise, watch) {
    let over = false;
    if (watch) {
      const poll = () => { if (over) return; watch(); this.clock.setTimeout(poll, 250); };
      this.clock.setTimeout(poll, 250);
    }
    try { return await this.h.run(promise); } finally { over = true; }
  }

  // ------------------------------------------------------------- pagina
  text(id) { return String(this.h.$(id).innerHTML || this.h.$(id).textContent || '').replace(/<[^>]*>/g, ' ').replace(/&\w+;/g, ' ').replace(/\s+/g, ' ').trim(); }
  label(id) { return this.text(id) || String(this.h.$(id).textContent); }
  can(id) { return this.reach.canPress(id); }
  // Preme un bottone solo se una persona potrebbe: visibile, attivo e non
  // coperto da un modale. false = non raggiungibile.
  async press(id, watch) {
    if (!this.can(id)) return false;
    this.checks?.onPress?.(this, id);
    await this.during(this.h.click(id), watch);
    return true;
  }
  openModal() { return this.reach.openModal(); }
  outbox() { return plain(this.h.window.__senseTelemetryV2()); }
  lastEvent(type) { return this.outbox().map(o => o.event).filter(e => !type || e.type === type).at(-1) ?? null; }

  endPage(how) {
    if (!this.h) return;
    for (const fn of this.h.windowListeners.get('pagehide') ?? []) fn({ type: 'pagehide' });
    this.pages.push({ how, events: this.outbox() });
    this.checks?.onPageEnd?.(this);
    this.store = Object.fromEntries(this.h.store);
    this.page.kill();
    this.h = null;
    this.dev.oninputreport = null;
    this.dev.close();
  }
  async reload() {
    this.endPage('reload');
    await this.load();
  }

  // --------------------------------------------------------- controller
  connected() { return !this.dev.unplugged; }
  unplug() {
    if (this.dev.unplugged) return;
    this.dev.unplug();
    this.h?.hid.fire('disconnect', this.dev);
  }
  async replug(dev = this.dev) {
    if (!dev.unplugged) return;
    this.dev = dev;
    dev.unplugged = false;
    dev.stopped = true;
    this.h.hid.chooser = [dev];
    this.h.hid.authorized = [dev];
    this.h.hid.fire('connect', dev);
    await this.wait(700);
  }
  // Spegnimento vero (Restart o tasto PS): la RAM torna a quella salvata.
  powerOff() {
    this.dev.powerCycle();
    this.dev.lastPowerOff = this.now();
    this.unplug();
  }
  async restart() {
    this.h.confirmAnswer = true;
    if (!await this.press('btn-reboot')) return false;
    await this.wait(600);
    await this.replug();
    return true;
  }

  // --------------------------------------------------------------- mani
  hold({ stick, dur, amp, moving = false, tail }) {
    const ang = this.r() * 2 * Math.PI, w = uni(this.r, [0.003, 0.012]), t0 = this.now();
    const at = moving ? (t, ax) => amp * (ax === 0 ? Math.cos(ang + w * (t - t0)) : Math.sin(ang + w * (t - t0))) : undefined;
    return this.dev.push({ stick, dur, tail, at, to: [amp * Math.cos(ang), amp * Math.sin(ang)] });
  }
  async flick(stick, { peak = 0.9, ms = 200, ang = this.r() * 2 * Math.PI } = {}) {
    const a = 127.5 * peak;
    this.dev.push({ stick, t0: this.now(), dur: ms, to: [a * Math.cos(ang), a * Math.sin(ang)] });
    await this.wait(ms + 700);
  }
  async corner(i, { holdMs = 500, short = false, slow = false } = {}) {
    const k = short ? 0.35 : 1.05, [cx, cy] = CORNERS[i % 4];
    const tail = slow ? uni(this.r, [900, 2500]) : undefined;
    for (const stick of [0, 1]) {
      this.dev.push({ stick, t0: this.now(), dur: holdMs + this.r() * 120, tail, held: true, to: [cx * 90 * k * 1.3, cy * 90 * k * 1.3] });
    }
    await this.wait(Math.min(holdMs, 1500) + 250);
  }
  // Rotazione continua: `dir()` dice il verso a ogni istante. Un solo tocco
  // per stick, rilasciato da chi chiama.
  rotate({ sticks = [0, 1], turnMs = 900, dir = () => 1, reach = 1.15 }) {
    const phase = [0, 0], last = [this.now(), this.now()];
    return sticks.map(stick => this.dev.push({
      stick, t0: this.now(), dur: 1e9,
      at: (t, ax) => {
        phase[stick] += dir() * 2 * Math.PI * (t - last[stick]) / turnMs;
        last[stick] = t;
        return 127.5 * reach * (ax === 0 ? Math.cos(phase[stick]) : Math.sin(phase[stick]));
      },
    }));
  }
}
