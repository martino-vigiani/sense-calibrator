// I comandi si riconoscono come avviati direttamente anche da un percorso con
// spazi o attraverso un collegamento: prima uscivano 0 senza stampare nulla.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('the report CLIs run from a linked path with spaces', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sense cli '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, 'repo');
  fs.symlinkSync(root, link);
  const missing = path.join(dir, 'missing.jsonl');
  for (const [file, ...args] of [
    ['ops/calib-telemetry/events-report-cli.mjs', '--input', missing],
    ['ops/calib-telemetry/quality-report-cli.mjs', '--input', missing],
    ['ops/sim/precision-discrimination.mjs'],
  ]) {
    const run = spawnSync(process.execPath, [path.join(link, file), ...args], {
      encoding: 'utf8', timeout: 60_000, env: { ...process.env, SENSE_TELEMETRY: missing },
    });
    assert.notEqual(run.status, 0, `${file}: a missing input is an error, not silence`);
    assert.match(run.stderr, /missing\.jsonl|ENOENT|not found/, file);
  }
});
