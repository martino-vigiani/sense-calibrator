// I cinque controlli nel browser insieme, con il server incluso (solo sviluppo).
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node ops/ui-check/all.mjs [nomi]
//
// Nomi: range game telemetry-v2 a11y i18n (predefinito: tutti). Ogni controllo resta
// eseguibile da solo; qui se ne stampa l'uscita quando finisce.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ALL = ['range', 'game', 'telemetry-v2', 'a11y', 'i18n'];
const names = process.argv.slice(2);
const unknown = names.filter(n => !ALL.includes(n));
if (unknown.length) throw new Error(`unknown check: ${unknown.join(', ')} (use ${ALL.join(', ')})`);
if (!process.env.PLAYWRIGHT) throw new Error('set PLAYWRIGHT to the playwright index.mjs path');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  let file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  try {
    if (file !== root && !file.startsWith(root + path.sep)) throw new Error('outside the root');
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const run = name => new Promise(resolve => {
  const t0 = Date.now();
  const child = spawn(process.execPath, [path.join(here, `${name}-check.mjs`), base], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  child.on('close', code => {
    console.log(`\n== ${name}: ${code === 0 ? 'ok' : `FAILED (${code})`} in ${Math.round((Date.now() - t0) / 1000)} s\n${out.trimEnd()}`);
    resolve(code === 0);
  });
});
const results = await Promise.all((names.length ? names : ALL).map(run));
server.close();
process.exitCode = results.every(Boolean) ? 0 : 1;
