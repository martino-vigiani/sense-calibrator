import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Lo script vero, copiato in una cartella temporanea: il suo data/ è lì e la
// "VPS" è una cartella locale (CALIB_PULL_SOURCE). `ssh` è finto e fallisce:
// se lo script provasse a collegarsi, il test se ne accorge.
function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sense-pull-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const script = path.join(dir('repo', 'scripts'), 'pull-telemetry.sh');
  fs.copyFileSync(new URL('../scripts/pull-telemetry.sh', import.meta.url), script);
  fs.writeFileSync(path.join(dir('bin'), 'ssh'), `#!/bin/sh\necho called >> '${root}/ssh.log'\nexit 1\n`, { mode: 0o700 });
  const remote = dir('remote');
  dir('remote', 'diagnostics');
  fs.writeFileSync(path.join(remote, 'sessions.jsonl'), '{}\n');
  fs.writeFileSync(path.join(remote, 'events-v2.jsonl'), '{}\n{}\n');
  return {
    remote,
    traces: path.join(root, 'repo', 'data', 'traces'),
    put: (name, text, mode = 0o600) => fs.writeFileSync(path.join(dir('remote', 'traces'), name), text, { mode }),
    run: () => {
      const r = spawnSync('bash', [script], {
        cwd: root, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, PATH: `${root}/bin${path.delimiter}${process.env.PATH}`, CALIB_PULL_SOURCE: remote },
      });
      assert.equal(fs.existsSync(path.join(root, 'ssh.log')), false, 'never connects');
      assert.deepEqual(fs.readdirSync(path.join(root, 'repo')).sort(), ['data', 'scripts'], 'writes only inside data/');
      return r;
    },
  };
}

test('pull without a traces folder on the server is not an error and keeps the local copy', t => {
  const h = harness(t);
  let r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no traces folder on the server yet/);
  assert.equal(fs.existsSync(h.traces), false);
  h.put('2027-01-01.sctp', 'a');
  assert.equal(h.run().status, 0);
  fs.rmSync(path.join(h.remote, 'traces'), { recursive: true });
  r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(h.traces), ['2027-01-01.sctp']);
});

test('pull copies days, follows growth and mirrors deletions, leaving other files alone', t => {
  const h = harness(t);
  h.put('2026-01-01.sctp', 'old');
  h.put('2027-01-01.sctp', 'one', 0o644);
  h.put('notes.txt', 'x');
  let r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /trace days: 2/);
  assert.deepEqual(fs.readdirSync(h.traces).sort(), ['2026-01-01.sctp', '2027-01-01.sctp']);
  assert.equal(fs.statSync(h.traces).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(h.traces, '2027-01-01.sctp')).mode & 0o777, 0o600);

  fs.writeFileSync(path.join(h.traces, 'mine.txt'), 'kept');
  fs.rmSync(path.join(h.remote, 'traces', '2026-01-01.sctp'));
  h.put('2027-01-01.sctp', 'one and two');
  r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(h.traces).sort(), ['2027-01-01.sctp', 'mine.txt']);
  assert.equal(fs.readFileSync(path.join(h.traces, '2027-01-01.sctp'), 'utf8'), 'one and two');

  // Cartella vuota sul server: tutti i giorni sono scaduti.
  fs.rmSync(path.join(h.remote, 'traces', '2027-01-01.sctp'));
  assert.equal(h.run().status, 0);
  assert.deepEqual(fs.readdirSync(h.traces), ['mine.txt']);
});

test('pull fails, and deletes nothing, when the server cannot be read', t => {
  const h = harness(t);
  h.put('2027-01-01.sctp', 'a');
  assert.equal(h.run().status, 0);
  fs.rmSync(h.remote, { recursive: true });
  assert.notEqual(h.run().status, 0);
  assert.deepEqual(fs.readdirSync(h.traces), ['2027-01-01.sctp']);
});
