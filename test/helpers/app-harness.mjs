// Harness DOM-stub per il ciclo di vita dell'app: esegue il VERO js/app.js in
// un contesto vm, con un DOM finto costruito dagli id di index.html, WebHID
// finto (DualSense virtuale di ops/sim) e un orologio virtuale che governa
// setTimeout, performance.now e requestAnimationFrame. Nessun browser, nessun
// controller fisico, nessuna attesa reale.
//
// js/app.js e i moduli di js/app/ sono eseguiti com'è, da capo a ogni loadApp
// (page-modules.mjs riscrive solo import ed export); gli altri moduli di js/
// sono quelli reali, condivisi. js/game.js e l’invio in rete
// sono stub (non servono al ciclo di vita e toccherebbero un DOM vero).
import vm from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { VClock } from '../../ops/sim/vclock.mjs';
import { FakeDualSense } from '../../ops/sim/fake-dualsense.mjs';
import { compileSource, importHost, isPageModule, moduleGraph, readRepo } from './page-modules.mjs';

const INDEX_HTML = readRepo('index.html');

/* ------------------------------ DOM finto ------------------------------ */

class FakeClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...names) { for (const n of names) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : !!force;
    if (on) this.set.add(name); else this.set.delete(name);
    return on;
  }
  toString() { return [...this.set].join(' '); }
}

const camel = name => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const noop = () => {};
const canvasContext = new Proxy({}, { get: (target, key) => (key in target ? target[key] : noop), set: () => true });

class FakeElement {
  constructor(doc, tag = 'div', attrs = {}) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.classList = new FakeClassList(this);
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.width = 200;
    this.height = 200;
    this.subElements = new Map();
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
  }
  // Come il DOM: `hidden` riflette l'attributo (usato dal gate sperimentale).
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(value) { if (value) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get className() { return this.classList.toString(); }
  set className(value) { this.classList.set = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get id() { return this.attributes.get('id') ?? ''; }
  setAttribute(name, value = '') {
    value = String(value);
    this.attributes.set(name, value);
    if (name === 'class') this.className = value;
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'width') this.width = Number(value);
    else if (name === 'height') this.height = Number(value);
    else if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = value;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.attributes.has(name) : !!force;
    if (on) this.attributes.set(name, ''); else this.attributes.delete(name);
    return on;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (list) this.listeners.set(type, list.filter(f => f !== fn));
  }
  dispatch(type, event = {}) {
    return (this.listeners.get(type) ?? []).map(fn => fn({ type, target: this, preventDefault: noop, ...event }));
  }
  // Come nel browser: un bottone disabilitato non riceve il click.
  click() {
    if (this.disabled) return [];
    return this.dispatch('click');
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() {}
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); this.ownerDocument.onAppend?.(this, child); return child; }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(c => c !== this);
    this.parentNode = null;
  }
  getContext() { return canvasContext; }
  querySelector(selector) {
    if (!this.subElements.has(selector)) this.subElements.set(selector, new FakeElement(this.ownerDocument, 'div'));
    return this.subElements.get(selector);
  }
  querySelectorAll() { return []; }
}

// Selettori supportati: tag, .classe, [attr], [attr="valore"], combinati.
function matches(el, selector) {
  const re = /^([a-z0-9]+)?((?:\.[\w-]+)*)((?:\[[\w-]+(?:="[^"]*")?\])*)$/i;
  const m = selector.trim().match(re);
  if (!m) return false;
  const [, tag, classes, attrs] = m;
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  for (const c of classes.split('.').filter(Boolean)) if (!el.classList.contains(c)) return false;
  for (const a of attrs.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    if (!el.hasAttribute(a[1])) return false;
    if (a[2] !== undefined && el.getAttribute(a[1]) !== a[2]) return false;
  }
  return true;
}

function parseIndex(doc) {
  const all = [];
  for (const tagMatch of INDEX_HTML.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    const [, tag, rawAttrs] = tagMatch;
    const attrs = {};
    for (const a of rawAttrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    if (!attrs.id && !attrs.class && !['header', 'main', 'footer'].includes(tag.toLowerCase()) && !('data-tool' in attrs)) continue;
    const el = new FakeElement(doc, tag, attrs);
    all.push(el);
    if (attrs.id) doc.byId.set(attrs.id, el);
  }
  return all;
}

function makeDocument() {
  const doc = {
    byId: new Map(),
    activeElement: null,
    hidden: false,
    listeners: new Map(),
    appended: [],
  };
  doc.body = new FakeElement(doc, 'body');
  doc.all = parseIndex(doc);
  doc.activeElement = doc.body;
  doc.getElementById = id => {
    if (!doc.byId.has(id)) doc.byId.set(id, new FakeElement(doc, 'div', { id }));
    return doc.byId.get(id);
  };
  doc.querySelectorAll = selector => doc.all.filter(el => selector.split(',').some(s => matches(el, s)));
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] ?? null;
  doc.createElement = tag => new FakeElement(doc, tag);
  doc.addEventListener = (type, fn) => {
    if (!doc.listeners.has(type)) doc.listeners.set(type, []);
    doc.listeners.get(type).push(fn);
  };
  doc.removeEventListener = noop;
  doc.execCommand = () => true;
  doc.onAppend = (parent, child) => { if (parent.id === 'toasts') doc.appended.push(child); };
  return doc;
}

/* ------------------------------ WebHID finto ------------------------------ */

export function makeDevice(clock, { seed = 7, drift = [[0.2, -0.3], [-0.1, 0.4]], noise = 0.05, sf = 0, faults = [], schedule = [], name, module = {} } = {}) {
  return new FakeDualSense({
    clock,
    seed,
    sticks: drift.map(d => ({ drift: d, noise, bias: { axis: 0, B: 0 } })),
    fw: { sf, cmdMs: [2, 6] },
    timing: { period: 4, jitter: 0.3, gapProb: 0, gapMs: [30, 200] },
    hand: { schedule },
    faults,
    name,
    module,
  });
}

function makeHid() {
  const hid = {
    authorized: [],
    chooser: [],
    listeners: new Map(),
    async getDevices() { return [...hid.authorized]; },
    async requestDevice() { return [...hid.chooser]; },
    addEventListener(type, fn) {
      if (!hid.listeners.has(type)) hid.listeners.set(type, []);
      hid.listeners.get(type).push(fn);
    },
    fire(type, device) { for (const fn of hid.listeners.get(type) ?? []) fn({ type, device }); },
  };
  return hid;
}

/* ------------------------------ caricamento ------------------------------ */

const STUBS = {
  'js/game.js': { initGame: () => ({ open: noop, close: noop }) },
};

const GRAPH = moduleGraph();
const PAGE = [...GRAPH.values()].filter(m => isPageModule(m.file)).map(mod => {
  const { code, live } = compileSource(mod, GRAPH);
  return { ...mod, live, script: new vm.Script(code, { filename: `${mod.file} (harness)` }) };
});
const HOST = {};
for (const file of GRAPH.keys()) if (!isPageModule(file)) HOST[file] = STUBS[file] ?? await importHost(file);
const TELEMETRY_V2 = HOST['js/telemetry-v2.js'];

// Istanzia i moduli di pagina nel contesto e ritorna uno `scope` che risolve un
// nome nel modulo che lo dichiara (anche privato), o in uno che lo importa: i
// test leggono e scrivono lo stato interno senza sapere in quale file sta. I
// moduli invece vedono solo ciò che importano: un import mancante resta un errore.
function instantiatePage(ctx, overrides) {
  const modules = { ...HOST, ...overrides };
  const instances = new Map();
  for (const mod of PAGE) {
    const live = Object.create(null);
    for (const { from, imported, local } of mod.live)
      Object.defineProperty(live, local, { get: () => modules[from][imported] });
    const instance = mod.script.runInContext(ctx)(modules, live);
    instances.set(mod.file, instance);
    modules[mod.file] = instance.exports;
  }
  const find = name => {
    if (typeof name !== 'string') return null;
    const owners = PAGE.filter(m => m.declared.has(name));
    if (owners.length > 1) throw new Error(`${name} is declared in ${owners.map(m => m.file).join(' and ')}`);
    const mod = owners[0] ?? PAGE.find(m => m.imports.some(i => i.names.some(n => n.local === name)));
    return mod ? instances.get(mod.file) : null;
  };
  return {
    has: name => find(name) !== null,
    get: name => find(name).peek(name),
    set: (name, value) => find(name).poke(name, value),
  };
}

// Il digest vero usa il thread pool: finiva dopo un numero di eventi virtuali
// che dipendeva dal carico della macchina. Sincrono, dà lo stesso risultato
// sempre allo stesso istante.
const pageCrypto = {
  getRandomValues: array => webcrypto.getRandomValues(array),
  randomUUID: () => webcrypto.randomUUID(),
  subtle: {
    digest: async (algorithm, data) => {
      if (algorithm !== 'SHA-256') throw new Error(`unexpected digest ${algorithm}`);
      const out = createHash('sha256').update(new Uint8Array(data.buffer ?? data)).digest();
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    },
  },
};

const PEEK = `({
  busy: ops.busy, epoch: ops.epoch, ds5, sticks, unsaved, deviceInfo, wizard, driftTest,
  quickPreflightBlocked, lastDriftResult, rangeSession, rangeCheck, rangeWriteLock: rangeLockFor(deviceKey), lastWizardComparison,
})`;
const EVAL = new vm.Script('(function (__scope, __code) { with (__scope) { return eval(__code); } })');

// `session`: una Map condivisa tra due loadApp simula un ricaricamento nella
// stessa scheda (sessionStorage sopravvive, localStorage anche).
export async function loadApp({ authorized = [], chooser = [], hidAvailable = true, search = '', hostname = 'sense.test', clock = new VClock(), storage = {}, telemetryNoticeSeen = true, session = new Map(), pointerCoarse = false, share = null } = {}) {
  const doc = makeDocument();
  const hid = makeHid();
  hid.authorized.push(...authorized);
  hid.chooser.push(...chooser);
  // "Avviso letto" vuol dire l'avviso attuale: v1 (notice) e v2 (scope).
  const store = new Map(Object.entries({
    ...(telemetryNoticeSeen ? { 'sense-telemetry-notice': '1', 'sense-telemetry-scope': String(TELEMETRY_V2.TELEMETRY_SCOPE) } : {}),
    ...storage,
  }));
  const uploads = [];
  // Eventi v2 che hanno raggiunto uploadEventV2 (builder e validatore reali,
  // solo fetch sostituito).
  const uploadsV2 = [];
  // Parti di traccia che hanno raggiunto la rete: { body, at, signal }.
  const traceUploads = [];
  const consoleCalls = [];
  const raf = { paused: false, queue: [], pending: new Map(), frameMs: 16 };
  const windowListeners = new Map();
  const h = {
    clock, doc, hid, store, uploads, uploadsV2, traceUploads, consoleCalls, raf,
    // Risposta del servizio alle tracce: uno stato, o una funzione che può lanciare.
    traceAnswer: () => 204,
    confirmAnswer: true,
    toasts: () => doc.appended.map(el => el.textContent),
  };
  const sandbox = {
    console: { ...console, info: (...args) => consoleCalls.push(['info', ...args]) },
    document: doc,
    navigator: {
      ...(hidAvailable ? { hid } : {}),
      clipboard: { writeText: async () => {} },
      ...(share ? { share } : {}),
    },
    location: { hostname, search, hash: '', href: `https://${hostname}/${search}`, protocol: 'https:' },
    localStorage: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: key => { store.delete(key); },
    },
    sessionStorage: {
      getItem: key => (session.has(key) ? session.get(key) : null),
      setItem: (key, value) => { session.set(key, String(value)); },
      removeItem: key => { session.delete(key); },
    },
    matchMedia: query => ({ matches: pointerCoarse && /pointer:\s*coarse/.test(query), addEventListener: noop, removeEventListener: noop }),
    // rAF a ~60 Hz sull'orologio virtuale; in una tab nascosta il browser lo
    // sospende, e l'harness lo imita accodando i callback finché non riappare.
    requestAnimationFrame: cb => {
      if (raf.paused) { raf.queue.push(cb); return 0; }
      const id = clock.setTimeout(() => { raf.pending.delete(id); cb(clock.now()); }, raf.frameMs);
      raf.pending.set(id, cb);
      return id;
    },
    cancelAnimationFrame: id => { raf.pending.delete(id); clock.clearTimeout(id); },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    performance: { now: clock.now },
    crypto: pageCrypto,
    TextEncoder,
    AbortController,
    confirm: () => h.confirmAnswer,
    structuredClone,
    URLSearchParams,
    devicePixelRatio: 1,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  const page = instantiatePage(ctx, {
    'js/telemetry.js': { uploadCalibrationEvent: async entry => { uploads.push(structuredClone(entry)); return true; } },
    'js/telemetry-v2.js': {
      ...TELEMETRY_V2,
      uploadEventV2: async event => {
        if (TELEMETRY_V2.validateEventV2(event) !== null) return false;
        uploadsV2.push(structuredClone(event));
        return true;
      },
    },
    'js/trace/upload.js': {
      ...HOST['js/trace/upload.js'],
      postTracePart: async (body, signal) => {
        const part = { body, at: clock.now(), signal };
        traceUploads.push(part);
        return { status: await h.traceAnswer(part) };
      },
    },
  });
  const pageScope = new Proxy(Object.create(null), {
    has: (_, name) => page.has(name),
    get: (_, name) => (typeof name === 'string' ? page.get(name) : undefined),
    set: (_, name, value) => { page.set(name, value); return true; },
  });
  const evaluate = code => EVAL.runInContext(ctx)(pageScope, code);
  Object.assign(h, {
    // Le funzioni della pagina per nome (h.ctx.setUnsaved(true)), poi il contesto.
    ctx: new Proxy(sandbox, { get: (target, name) => (page.has(name) ? page.get(name) : target[name]) }),
    window: sandbox,
    windowListeners,
    $: id => doc.getElementById(id),
    peek: () => evaluate(PEEK),
    // Valuta un'espressione nello scope della pagina (anche const/let private).
    eval: evaluate,
    // Esegue il tempo virtuale finché `promise` non si risolve.
    run: promise => clock.run(Promise.resolve(promise), Infinity),
    advance: ms => clock.run(new Promise(r => clock.setTimeout(r, ms)), Infinity),
    // Click come nel browser (ignorato se disabilitato); ritorna le promise dei
    // gestori, così il test può attenderle con h.run(...).
    click: id => Promise.all(doc.getElementById(id).click()),
    // Start del wizard come lo preme chi vuole Guided: se lo stick è dentro il
    // raggio di Quick la pagina propone prima Quick (nessun comando) e il
    // secondo Start ("Try Guided anyway") procede.
    async startGuided() {
      await clock.run(Promise.all(doc.getElementById('btn-wizard-next').click()), Infinity);
      if (evaluate(PEEK).wizard?.quickPending) {
        await clock.run(Promise.all(doc.getElementById('btn-wizard-next').click()), Infinity);
      }
    },
    // Solo la proposta di Quick: dopo, il prossimo Start va dritto a calibBegin.
    // Attesa lunga in cui contano solo i limiti di tempo: 4 fotogrammi e 25
    // report al secondo (buchi di 40 ms, sotto i 100 che interrompono una
    // misura) invece di 60 e 250. Mezz'ora virtuale costa un decimo.
    async idle(ms, ...devices) {
      const periods = devices.map(d => d.timing.period);
      raf.frameMs = 250;
      for (const d of devices) d.timing.period = 40;
      await clock.run(new Promise(r => clock.setTimeout(r, ms)), Infinity);
      raf.frameMs = 16;
      devices.forEach((d, i) => { d.timing.period = periods[i]; });
    },
    async toGuidedQuickZone() {
      await clock.run(Promise.all(doc.getElementById('btn-wizard-next').click()), Infinity);
      if (!evaluate(PEEK).wizard?.quickPending) throw new Error('the Quick proposal did not appear');
    },
    visible: id => !doc.getElementById(id).classList.contains('hidden'),
    sessions: () => JSON.parse(store.get('sense-calib-sessions') ?? '[]'),
    // Callback rAF in attesa (o sospesi) che sono esattamente `fn`.
    pendingRaf: fn => [...raf.pending.values(), ...raf.queue].filter(cb => cb === fn).length,
    setHidden(hidden) {
      doc.hidden = hidden;
      raf.paused = hidden;
      if (!hidden) {
        const queued = raf.queue.splice(0);
        for (const cb of queued) sandbox.requestAnimationFrame(cb);
      }
      for (const fn of doc.listeners.get('visibilitychange') ?? []) fn({ type: 'visibilitychange' });
    },
    keydown: (key, extra = {}) => { for (const fn of doc.listeners.get('keydown') ?? []) fn({ key, preventDefault: noop, ...extra }); },
  });
  // boot() è async e parte a fine script: lascia girare l'auto-connessione.
  await h.advance(0);
  return h;
}
