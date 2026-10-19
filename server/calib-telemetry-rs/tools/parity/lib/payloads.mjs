// Payload di prova: sessioni v1 (anche come JSON "grezzo" con numeri esotici),
// fixture del contratto, builder reali del browser, mutazioni degli eventi v2.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SPEC_DIR, REPO_ROOT } from './sandbox.mjs';

const readJson = (f) => JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'contract', f), 'utf8'));
export const EVENT_FIXTURES = readJson('events-v2.fixtures.json');
export const DIAG_FIXTURES = readJson('diagnostics-v1.fixtures.json');

export const eventValid = (name) => structuredClone(EVENT_FIXTURES.valid.find((f) => f.name === name).event);
export const eventOfType = (type) => structuredClone(EVENT_FIXTURES.valid.find((f) => f.event.type === type).event);
export const diagValid = (i = 0) => structuredClone(DIAG_FIXTURES.valid[i].report);

// ---------------------------------------------------------------------------
// v1
// ---------------------------------------------------------------------------

export function validSession(over = {}) {
  return {
    t: '2026-07-20T10:00:00.000Z',
    board: 'v1.2',
    fw: 3,
    before: { off: [10, 20], noise: [5, 8] },
    after: { off: [1, 2], noise: [1, 1] },
    passes: [1.1, 2.2, 3.3],
    unstableEvents: 2,
    gate: 0.5,
    gateOff: false,
    ...over,
  };
}

const BASE_RAW = {
  t: '"2026-07-20T10:00:00.000Z"',
  board: '"v1.2"',
  fw: '3',
  before: '{"off":[10,20],"noise":[5,8]}',
  after: '{"off":[1,2],"noise":[1,1]}',
  passes: '[1.1,2.2,3.3]',
  unstableEvents: '2',
  gate: '0.5',
  gateOff: 'false',
};

/** Sessione v1 come testo JSON: ogni valore e' testo grezzo (undefined = campo omesso). `order` forza l'ordine delle chiavi. */
export function rawSession(over = {}, order = null) {
  const o = { ...BASE_RAW, ...over };
  const keys = (order ?? Object.keys(o)).filter((k) => o[k] !== undefined);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${o[k]}`).join(',')}}`;
}

/** Oggetto JSON da coppie [chiave grezza gia' quotata, valore grezzo]: chiavi duplicate e ordine a piacere. */
export const rawObj = (pairs) => `{${pairs.map(([k, v]) => `${k}:${v}`).join(',')}}`;

/** JSON + spazi fino a esattamente `n` byte. */
export function padTo(json, n) {
  const len = Buffer.byteLength(json, 'utf8');
  if (len > n) throw new Error(`il JSON (${len}) supera ${n}`);
  return json + ' '.repeat(n - len);
}

// ---------------------------------------------------------------------------
// Builder reali del browser (stessi usati dai test del servizio)
// ---------------------------------------------------------------------------

const importRepo = (rel) => import(pathToFileURL(path.join(REPO_ROOT, rel)).href);

export async function largestQuick() {
  const { buildQuickEvent } = await importRepo('js/telemetry-v2.js');
  const pct = 199.99;
  const off = [pct, pct];
  const xy = [[-100, -100], [-100, -100]];
  return buildQuickEvent({ sid: '1234abcd', seq: 255, board: 'BDM-060R', fw: 4294967295 }, {
    session: {
      before: { off, xy }, after: { off, xy },
      passes: Array(8).fill(pct), passXY: Array(8).fill(xy),
      verification: {
        baselineNoise: off, baselineRawNoise: pct,
        attempts: Array.from({ length: 16 }, (_, index) => ({
          pass: Math.floor(index / 2) + 1, attempt: (index % 2) + 1, off, noise: off, stableFraction: 0.999, rawNoise: pct,
          hold: index % 2 ? 'not-released' : 'not-required', accepted: false, criterion: 'stable-fraction',
        })),
      },
    },
    outcome: 'residual-deterministic', start: 'recovery', committed: true, needsPowerCycle: true, durMs: 3600_000,
  });
}

export async function largestLanding() {
  const { buildLandingEvent } = await importRepo('js/telemetry-v2.js');
  const landings = Array.from({ length: 40 }, (_, i) => ({ stick: i % 2 ? 'right' : 'left', landAxes: [-63.95, -63.95], sinceMs: 3_600_000 }));
  return buildLandingEvent({ sid: 'ffffffff', seq: 255, board: 'BDM-060R' }, {
    trigger: 'count', ref: 255, sinceMs: 3_600_000, ops: ['quick', 'guided', 'range', 'flash', 'reconnect', 'power-cycle'],
    counts: { left: 10_000, right: 10_000 }, landings,
  });
}

export async function largestReport() {
  const { createDiagRecorder, DIAG_LIMITS } = await importRepo('js/diag/recorder.js');
  const quick = EVENT_FIXTURES.valid.filter((f) => f.event.type === 'quick').map((f) => f.event)
    .sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0];
  const r = createDiagRecorder();
  r.start(0);
  for (let i = 0; i < DIAG_LIMITS.maxEvents + 10; i++) r.note(1_799_000, 'calib', { event: quick });
  const report = r.report(DIAG_LIMITS.maxMs);
  const landing = { t: 1_799_999, stick: 'right', peak: 141.4, landAxes: [-127.4, -127.4], landPct: 141.29, settleMs: 59_999 };
  report.landings = Array.from({ length: DIAG_LIMITS.maxLandings }, () => ({ ...landing, landAxes: [...landing.landAxes] }));
  report.trace = Array.from({ length: DIAG_LIMITS.maxTrace }, (_, i) => ({
    t: Math.min(1_859_000, i * 1000), n: 1999, l: [-127.4, -127.4, 254.9], r: [-127.4, -127.4, 254.9],
  }));
  report.durMs = DIAG_LIMITS.maxMs;
  report.stop = 'time-limit';
  report.dropped = { events: 99_999, landings: 99_999, trace: 99_999 };
  return report;
}

// ---------------------------------------------------------------------------
// Mutazioni di un evento: ogni passo e' un JSON diverso (testo grezzo)
// ---------------------------------------------------------------------------

const fmtPath = (p) => (p.length ? p.map((k) => (typeof k === 'number' ? `[${k}]` : `.${k}`)).join('') : '$');

/** Elenco di { label, text }: ogni nodo dell'evento viene tolto, annullato, cambiato di tipo, scritto in forme numeriche alternative... */
export function eventMutants(event, schema = null) {
  const out = [];
  const paths = [];
  const walk = (v, p) => {
    paths.push([p, v]);
    if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], [...p, Array.isArray(v) ? Number(k) : k]);
  };
  walk(event, []);

  const emit = (label, mutate, raws = []) => {
    const clone = structuredClone(event);
    const result = mutate(clone);
    const tokens = raws.map((r, i) => ({ s: `\u0001RAW${i}\u0001`, r }));
    let text = JSON.stringify(result ?? clone, (k, v) => (v && v.__raw !== undefined ? tokens[v.__raw].s : v));
    for (const t of tokens) text = text.replace(JSON.stringify(t.s), t.r);
    out.push({ label, text });
  };
  const at = (root, p) => p.reduce((x, k) => x[k], root);
  const setAt = (root, p, value) => {
    if (!p.length) return value;
    at(root, p.slice(0, -1))[p.at(-1)] = value;
    return root;
  };
  const rawAt = (p, raw) => emit(`${fmtPath(p)} = ${raw}`, (root) => setAt(root, p, { __raw: 0 }), [raw]);

  for (const [p, v] of paths) {
    const name = fmtPath(p);
    if (p.length) {
      const parentPath = p.slice(0, -1);
      emit(`${name}: tolto`, (root) => {
        const parent = at(root, parentPath);
        if (Array.isArray(parent)) parent.splice(p.at(-1), 1); else delete parent[p.at(-1)];
        return root;
      });
      emit(`${name} = null`, (root) => setAt(root, p, null));
      emit(`${name} = "x"`, (root) => setAt(root, p, 'x'));
    }
    if (typeof v === 'number') {
      if (p.length) {
        rawAt(p, `${v}.0`);
        rawAt(p, `${v}e0`);
        rawAt(p, `${v + 1}`);
        rawAt(p, `${v - 1}`);
        rawAt(p, '1e400');
        rawAt(p, '-0');
        rawAt(p, '1e-7');
        rawAt(p, '0.000001');
        rawAt(p, '5e-324');
        rawAt(p, '1.5e0');
        emit(`${name} = 1.5`, (root) => setAt(root, p, 1.5));
      }
    } else if (typeof v === 'string') {
      emit(`${name} maiuscolo`, (root) => setAt(root, p, v.toUpperCase()));
      emit(`${name} vuoto`, (root) => setAt(root, p, ''));
    } else if (typeof v === 'boolean') {
      emit(`${name} = ${!v}`, (root) => setAt(root, p, !v));
      emit(`${name} = 0`, (root) => setAt(root, p, 0));
    } else if (Array.isArray(v)) {
      if (v.length) {
        emit(`${name}: duplica l'ultimo elemento`, (root) => { const a = at(root, p); a.push(structuredClone(a.at(-1))); return root; });
        emit(`${name}: elemento in meno`, (root) => { at(root, p).pop(); return root; });
        if (v.length > 1) emit(`${name}: ordine invertito`, (root) => { at(root, p).reverse(); return root; });
      } else {
        emit(`${name}: un elemento null`, (root) => { at(root, p).push(null); return root; });
      }
      emit(`${name} = {}`, (root) => setAt(root, p, {}));
    } else if (v && typeof v === 'object') {
      emit(`${name}: campo sconosciuto`, (root) => { at(root, p).zz = 1; return root; });
      emit(`${name} = []`, (root) => setAt(root, p, []));
    }
  }
  if (schema) boundaryMutants(event, schema, emit, rawAt, at, setAt, fmtPath);
  return out;
}

const deref = (root, node) => { let n = node; while (n && n.$ref) n = root.$defs[n.$ref.split('/').pop()]; return n; };
function pick(root, node, value) {
  const n = deref(root, node);
  if (n && n.oneOf) {
    const d = n.discriminator;
    if (!d) return null;
    const ref = d.mapping?.[value?.[d.propertyName]];
    return ref ? pick(root, { $ref: ref }, value) : null;
  }
  return n;
}

/** Valori ai bordi dichiarati dallo schema (minimum/maximum, minItems/maxItems) per ogni nodo dell'evento. */
function boundaryMutants(event, root, emit, rawAt, at, setAt, fmtPath) {
  const visit = (value, node, p) => {
    const n = pick(root, node, value);
    if (!n) return;
    const name = fmtPath(p);
    if (typeof value === 'number' && p.length) {
      const probes = [];
      if (n.minimum !== undefined) probes.push(n.minimum, n.minimum - 1, n.minimum - 0.5);
      if (n.maximum !== undefined) probes.push(n.maximum, n.maximum + 1, n.maximum + 0.5);
      for (const v of probes) emit(`${name} = ${v} (bordo schema)`, (r) => setAt(r, p, v));
    }
    if (Array.isArray(value)) {
      const lens = new Set();
      if (n.minItems !== undefined) { lens.add(n.minItems); if (n.minItems > 0) lens.add(n.minItems - 1); }
      if (n.maxItems !== undefined) { lens.add(n.maxItems); lens.add(n.maxItems + 1); }
      for (const len of lens) {
        emit(`${name} con ${len} elementi (bordo schema)`, (r) => {
          const a = at(r, p);
          const proto = a.length ? a.at(-1) : 0;
          while (a.length > len) a.pop();
          while (a.length < len) a.push(structuredClone(proto));
          return r;
        });
      }
      value.forEach((x, i) => visit(x, n.items, [...p, i]));
    } else if (value && typeof value === 'object') {
      for (const k of Object.keys(value)) if (n.properties?.[k]) visit(value[k], n.properties[k], [...p, k]);
    }
  };
  visit(event, root, []);
}

/** Byte del file che il server scrive per un report: JSON + receivedDay + newline. */
export const recordBytes = (report, today) => Buffer.byteLength(`${JSON.stringify({ ...JSON.parse(JSON.stringify(report)), receivedDay: today })}\n`);
