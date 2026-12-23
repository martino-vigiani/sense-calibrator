#!/usr/bin/env node
// Spostamento delle letture mentre la sessione di calibrazione è aperta, dai
// report diagnostici (traccia a 1 Hz). Locale e in sola lettura.
//
// Ipotesi da verificare (H0 e X4 in docs/hw-probe-bdm040.md): su alcuni
// controller un asse legge un valore diverso appena dopo calibBegin, senza che
// nessuno lo tocchi, e torna com'era dopo calibEnd. Il firmware allora salva il
// centro spostato, e il residuo vale circa −spostamento.
//
// Per ogni Quick (prima passata) o Guided applicata, e per ogni asse:
//   shift    = mediana durante la sessione − mediana subito prima dell'avvio
//   residual = lettura verificata dopo il commit
// La traccia ha una riga al secondo: la finestra è approssimata, e un pollice
// che si appoggia dopo l'avvio produce lo stesso segno. È un indizio da
// contare su più controller, non una diagnosi, e la pagina non lo usa.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { median } from '../../js/calib/measure.js';

const DEFAULT_DIR = 'data/diagnostics';
const PRE_MS = 4000; // finestra prima dell'avvio
const MAX_ROW_SPREAD = 8; // LSB: oltre, in quel secondo lo stick si muoveva
export const SHIFT_MIN_LSB = 1.5; // sotto è il salto fra due byte vicini
const AXES = [['l', 0, 'left x'], ['l', 1, 'left y'], ['r', 0, 'right x'], ['r', 1, 'right y']];

const still = rows => rows.filter(r => r.l[2] <= MAX_ROW_SPREAD && r.r[2] <= MAX_ROW_SPREAD);
const medians = rows => AXES.map(([s, i]) => median(rows.map(r => r[s][i])));

// Righe interamente dentro la sessione. Il commit si vede solo quando alza
// `unsaved`; altrimenti si parte 2 s dopo l'avvio (preflight e calibBegin) e ci
// si ferma prima della durata minima di una passata.
function sessionRows(trace, start, commitT) {
  const [from, to] = commitT === null ? [start + 2000, start + 5000] : [Math.max(start + 1000, commitT - 4000), commitT];
  return trace.filter(r => r.t >= from && r.t + 1000 <= to);
}

export function sessionShifts(report) {
  const { events = [], trace = [] } = report;
  const board = events.find(e => e.type === 'connect')?.board ?? null;
  const out = [];
  events.forEach((e, i) => {
    if (e.type !== 'start' || (e.op !== 'quick' && e.op !== 'guided')) return;
    const rest = events.slice(i + 1);
    const stop = rest.findIndex(x => x.type === 'start' || x.type === 'disconnect');
    const own = stop < 0 ? rest : rest.slice(0, stop);
    const calib = own.find(x => x.type === 'calib' && x.event.type === e.op)?.event;
    if (!calib?.committed) return;
    const after = e.op === 'quick' ? calib.passAxes?.[0] : calib.afterAxes;
    if (!after) return;
    // In Guided il commit arriva dopo gli angoli: conta solo l'inizio.
    const commitT = e.op === 'quick' ? own.find(x => x.type === 'unsaved' && x.on)?.t ?? null : null;
    const pre = still(trace.filter(r => r.t >= e.t - PRE_MS && r.t + 1000 <= e.t));
    const during = still(sessionRows(trace, e.t, commitT));
    if (!pre.length || !during.length) return;
    const a = medians(pre);
    const b = medians(during);
    const residual = after.flat().map(v => v / 2); // il contratto usa mezzi LSB
    AXES.forEach(([, , axis], k) => out.push({ op: e.op, board, axis, shift: b[k] - a[k], residual: residual[k] }));
  });
  return out;
}

export function summarizeShifts(reports) {
  const perReport = reports.map(sessionShifts);
  const all = perReport.flat();
  const moved = all.filter(r => Math.abs(r.shift) >= SHIFT_MIN_LSB);
  const steady = all.filter(r => Math.abs(r.shift) < SHIFT_MIN_LSB);
  const off = list => list.filter(r => Math.abs(r.residual) >= SHIFT_MIN_LSB).length;
  return {
    reports: reports.length,
    runs: all.length / AXES.length,
    reportsWithShift: perReport.filter(list => list.some(r => Math.abs(r.shift) >= SHIFT_MIN_LSB)).length,
    shifted: {
      axes: moved.length,
      offCenter: off(moved),
      oppositeSign: moved.filter(r => r.shift * r.residual < 0).length,
      // 0 = il residuo è esattamente lo spostamento cambiato di segno.
      medianErrorLsb: moved.length ? median(moved.map(r => Math.abs(r.residual + r.shift))) : null,
      rows: moved,
    },
    steady: { axes: steady.length, offCenter: off(steady) },
  };
}

async function main(dir = DEFAULT_DIR) {
  const names = (await readdir(dir)).filter(n => n.endsWith('.json')).sort();
  const reports = await Promise.all(names.map(async n => JSON.parse(await readFile(path.join(dir, n), 'utf8'))));
  process.stdout.write(`${JSON.stringify(summarizeShifts(reports), null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(err => { process.stderr.write(`${err.message}\n`); process.exitCode = 1; });
}
