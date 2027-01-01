// Contratto delle tracce grezze (POST /api/calib/v2/traces), lato client.
//
// Le fonti sono in ops/calib-telemetry/contract/ (traces-v1.schema.json e le
// fixture binarie in base64); server/calib-telemetry/contract/ ne tiene copie
// identiche e il suo test fissa le stesse impronte.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { validateTraceHeader } from '../js/trace/format.js';
import { TRACES_V1_SCHEMA } from '../js/trace/traces-schema.js';
import { renderSchemaModule, TRACES_MODULE } from '../ops/calib-telemetry/contract/sync-schema.mjs';
import { decodePart } from '../ops/calib-telemetry/trace-part.mjs';

const CONTRACT = new URL('../ops/calib-telemetry/contract/', import.meta.url);
const SERVER_CONTRACT = new URL('../server/calib-telemetry/contract/', import.meta.url);
const SCHEMA_TEXT = fs.readFileSync(new URL('traces-v1.schema.json', CONTRACT), 'utf8');
const FIXTURES_TEXT = fs.readFileSync(new URL('traces-v1.fixtures.json', CONTRACT), 'utf8');
const FIXTURES = JSON.parse(FIXTURES_TEXT);
const sha256 = data => createHash('sha256').update(data).digest('hex');

const CONTRACT_SHA256 = {
  schema: 'a15940d313dd40476885677c0fcc11d21fd59e7b99bcb580672b1a87899b7c41',
  fixtures: '4edfc45b2a2b5631e658d053266a1cdae0b1a74e5763c1b0190187723e30ff1d',
};

test('traces contract: pinned hashes, identical server copies, generated module in sync', () => {
  assert.equal(sha256(SCHEMA_TEXT), CONTRACT_SHA256.schema, 'schema changed: copy it to the server and update both pins');
  assert.equal(sha256(FIXTURES_TEXT), CONTRACT_SHA256.fixtures, 'fixtures changed: copy them to the server and update both pins');
  for (const name of ['traces-v1.schema.json', 'traces-v1.fixtures.json']) {
    assert.equal(fs.readFileSync(new URL(name, SERVER_CONTRACT), 'utf8'), fs.readFileSync(new URL(name, CONTRACT), 'utf8'), name);
  }
  assert.equal(fs.readFileSync(new URL('../js/trace/traces-schema.js', import.meta.url), 'utf8'),
    renderSchemaModule(SCHEMA_TEXT, TRACES_MODULE), 'run node ops/calib-telemetry/contract/sync-schema.mjs');
  assert.deepEqual(TRACES_V1_SCHEMA, JSON.parse(SCHEMA_TEXT));
});

test('traces contract: the header is closed and every field is required', () => {
  assert.equal(TRACES_V1_SCHEMA.additionalProperties, false);
  assert.deepEqual([...TRACES_V1_SCHEMA.required].sort(), Object.keys(TRACES_V1_SCHEMA.properties).sort());
});

test('traces contract: every valid fixture decodes to the content it declares', () => {
  assert.ok(FIXTURES.valid.length >= 12);
  for (const { name, base64, header, payloadSha256, decoded } of FIXTURES.valid) {
    const part = decodePart(Buffer.from(base64, 'base64'));
    assert.equal(validateTraceHeader(part.header), null, name);
    assert.deepEqual(part.header, header, name);
    assert.equal(sha256(part.payload), payloadSha256, name);
    if (!decoded) continue;
    const L = header.rowLen;
    assert.deepEqual(Array.from({ length: header.reports }, (_, k) => part.rows.subarray(k * L, (k + 1) * L).toString('hex')), decoded.rows, name);
    assert.deepEqual([...part.times], decoded.times, name);
    assert.deepEqual([...part.delays], decoded.delays, name);
    assert.deepEqual(part.markers, decoded.markers, name);
    assert.deepEqual(part.irregular.map(({ i, t, id, bytes }) => ({ i, t, id, hex: bytes.toString('hex') })), decoded.irregular, name);
  }
});

test('traces contract: every invalid fixture is refused', () => {
  assert.ok(FIXTURES.invalid.length >= 50);
  for (const { name, base64 } of FIXTURES.invalid) assert.throws(() => decodePart(Buffer.from(base64, 'base64')), /trace part/, name);
});

test('traces contract: the two worked examples of the specification', () => {
  const { payload } = decodePart(Buffer.from(FIXTURES.valid[0].base64, 'base64'));
  assert.equal(payload.subarray(0, 6).toString('hex'), '0a010014ff02');
  assert.equal(payload.subarray(6, 18).toString('hex'), '00a0a0000f0f000000000000');
});
