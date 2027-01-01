import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Giorno UTC di `ago` giorni fa.
const day = ago => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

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
  h.put(`${day(1)}.sctp`, 'a');
  assert.equal(h.run().status, 0);
  fs.rmSync(path.join(h.remote, 'traces'), { recursive: true });
  r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(h.traces), [`${day(1)}.sctp`]);
});

test('pull copies days, follows growth and expires local days by name, not by what the server lacks', t => {
  const h = harness(t);
  h.put(`${day(364)}.sctp`, 'old');
  h.put(`${day(0)}.sctp`, 'one', 0o644);
  h.put(`${day(365)}.sctp`, 'expired');
  h.put('notes.txt', 'x');
  let r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /trace days: 2/);
  assert.deepEqual(fs.readdirSync(h.traces).sort(), [`${day(364)}.sctp`, `${day(0)}.sctp`]);
  assert.equal(fs.statSync(h.traces).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(h.traces, `${day(0)}.sctp`)).mode & 0o777, 0o600);

  fs.writeFileSync(path.join(h.traces, 'mine.txt'), 'kept');
  fs.writeFileSync(path.join(h.traces, `${day(400)}.sctp`), 'expired here');
  h.put(`${day(0)}.sctp`, 'one and two');
  // Cartella vuota sul server (disco non montato, percorso sbagliato): la copia resta.
  fs.rmSync(path.join(h.remote, 'traces', `${day(364)}.sctp`));
  assert.equal(h.run().status, 0);
  assert.equal(fs.readFileSync(path.join(h.traces, `${day(0)}.sctp`), 'utf8'), 'one and two');
  fs.rmSync(path.join(h.remote, 'traces'), { recursive: true });
  fs.mkdirSync(path.join(h.remote, 'traces'));
  r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(h.traces).sort(), [`${day(364)}.sctp`, `${day(0)}.sctp`, 'mine.txt'].sort());
});

test('pull keeps diagnostic reports when the server has none, and expires them by receivedDay', t => {
  const h = harness(t);
  const dir = path.join(h.remote, 'diagnostics');
  const local = path.join(h.traces, '..', 'diagnostics');
  const put = (code, ago) => fs.writeFileSync(path.join(dir, `SC-${code}.json`), `{"v":1,"note":"\\"receivedDay\\":\\"2001-01-01\\"}","receivedDay":"${day(ago)}"}\n`);
  put('AAAAAAAA', 179);
  put('BBBBBBBB', 180);
  fs.writeFileSync(path.join(dir, 'SC-CCCCCCCC.json'), '{}\n'); // senza data: non si tocca
  assert.equal(h.run().status, 0);
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  assert.equal(h.run().status, 0);
  assert.deepEqual(fs.readdirSync(local).sort(), ['SC-AAAAAAAA.json', 'SC-CCCCCCCC.json']);
});

test('pull follows a linked traces folder and fails on anything that is not a folder', t => {
  const h = harness(t);
  const link = path.join(h.remote, 'traces');
  fs.mkdirSync(path.join(h.remote, 'elsewhere'));
  fs.mkdirSync(path.join(h.remote, 'old traces'));
  fs.writeFileSync(path.join(h.remote, 'elsewhere', `${day(1)}.sctp`), 'a');
  assert.match(h.run().stdout, /no traces folder/, 'another name that ends the same is not it');
  fs.symlinkSync('elsewhere', link);
  let r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(h.traces), [`${day(1)}.sctp`]);
  fs.rmSync(link);
  fs.symlinkSync('missing', link);
  assert.notEqual(h.run().status, 0, 'broken link');
  fs.rmSync(link);
  fs.writeFileSync(link, 'x');
  r = h.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not a folder/);
  assert.deepEqual(fs.readdirSync(h.traces), [`${day(1)}.sctp`]);
});

test('pull fails, and deletes nothing, when the server cannot be read', t => {
  const h = harness(t);
  h.put(`${day(1)}.sctp`, 'a');
  assert.equal(h.run().status, 0);
  fs.rmSync(h.remote, { recursive: true });
  assert.notEqual(h.run().status, 0);
  assert.deepEqual(fs.readdirSync(h.traces), [`${day(1)}.sctp`]);
});
