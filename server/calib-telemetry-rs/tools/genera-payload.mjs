#!/usr/bin/env node
// Scrive in tests/payload/ i payload "piu' grandi" costruiti con i builder
// veri del browser (js/telemetry-v2.js, js/diag/recorder.js), gli stessi
// che usano i test JS del servizio: i test Rust li leggono da qui.
//   node tools/genera-payload.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { largestQuick, largestLanding, largestReport } from './parity/lib/payloads.mjs';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'payload');
fs.mkdirSync(out, { recursive: true });
const write = (name, v) => fs.writeFileSync(path.join(out, name), `${JSON.stringify(v)}\n`);
write('largest-quick.json', await largestQuick());
write('largest-landing.json', await largestLanding());
write('largest-report.json', await largestReport());
console.log(`payload scritti in ${out}`);
