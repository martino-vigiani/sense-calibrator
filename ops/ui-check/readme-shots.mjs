// Rigenera le immagini del README e la social preview in docs/images/. Solo
// sviluppo, non fa parte di npm test: Playwright non è una dipendenza.
//
//   PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs \
//     node ops/ui-check/readme-shots.mjs [cartella-di-uscita]
//
// CHROMIUM=/path/to/chrome-headless-shell se il browser di quella versione di
// Playwright non è installato.
//
// Serve il repo da sé su una porta libera di 127.0.0.1, blocca ogni altra
// richiesta, rifiuta la telemetria e mette al posto di navigator.hid il
// DualSense virtuale (ops/sim/fake-dualsense.mjs). Le immagini mostrano quindi
// un controller SIMULATO: il README deve dirlo (didascalia e alt).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = path.resolve(process.argv[2] ?? path.join(root, 'docs', 'images'));
const pwPath = process.env.PLAYWRIGHT;
if (!pwPath) throw new Error('set PLAYWRIGHT to the playwright index.mjs path');
const { chromium } = await import(pwPath);

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// Eseguita nella pagina prima dei suoi script. Il sinistro riposa circa 4% fuori
// centro, il destro al pavimento; il modello non aggiunge errore di cattura, quindi
// l'esito mostrato è il caso buono, non una promessa.
function fakeHid() {
  localStorage.setItem('sense-telemetry-consent', '0');
  localStorage.setItem('sense-telemetry-notice', '1');
  let dev = null;
  const make = async () => {
    const { FakeDualSense } = await import('/ops/sim/fake-dualsense.mjs');
    const clock = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id), now: () => performance.now() };
    dev = new FakeDualSense({
      clock, seed: 9,
      sticks: [{ drift: [-4.6, 2.3], noise: 0.25, bias: { axis: 0, B: 0 } }, { drift: [-0.5, -0.5], noise: 0.25, bias: { axis: 0, B: 0 } }],
      fw: { sf: 0, cmdMs: [2, 6] }, timing: { period: 4, jitter: 0.3, gapProb: 0, gapMs: [30, 200] },
    });
    return dev;
  };
  const hid = {
    async getDevices() { return []; },
    async requestDevice() { return [dev ?? await make()]; },
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(Navigator.prototype, 'hid', { get: () => hid, configurable: true });
}

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
try {
  fs.mkdirSync(outDir, { recursive: true });
  const open = async (viewport, deviceScaleFactor) => {
    const context = await browser.newContext({ viewport, deviceScaleFactor, reducedMotion: 'reduce', locale: 'en-US' });
    await context.route('**/*', route => (route.request().url().startsWith(base) ? route.continue() : route.abort()));
    await context.addInitScript(fakeHid);
    const page = await context.newPage();
    page.on('pageerror', e => { throw e; });
    await page.goto(base + '/');
    await page.evaluate(() => document.fonts.ready);
    return { page, context };
  };
  // Ritaglio dal bordo superiore di `first` al bordo inferiore di `last`.
  const shot = async (page, name, first, last, pad = 16) => {
    await page.evaluate(() => scrollTo(0, 0));
    const clip = await page.evaluate(([a, b, p]) => {
      const top = document.querySelector(a).getBoundingClientRect();
      const bottom = document.querySelector(b).getBoundingClientRect();
      const left = Math.min(top.left, bottom.left), right = Math.max(top.right, bottom.right);
      return { x: left - p, y: top.top + scrollY - p, width: right - left + 2 * p, height: bottom.bottom - top.top + 2 * p };
    }, [first, last, pad]);
    await page.screenshot({ path: path.join(outDir, name), clip, fullPage: true, animations: 'disabled' });
    console.log(name, `${Math.round(fs.statSync(path.join(outDir, name)).size / 1024)} KB`);
  };

  // 1. Test di drift, poi 2. Quick e il pannello del risultato.
  const { page, context } = await open({ width: 860, height: 900 }, 1.5);
  await page.click('#btn-connect');
  await page.waitForSelector('#verdict-l:not(.hidden)', { timeout: 60000 });
  await shot(page, 'drift-test.png', '#drift-card', '.grid-sticks', 8);
  await page.click('#btn-quick');
  await page.click('#btn-quick-go');
  await page.waitForSelector('#calib-outcome:not(.hidden)', { timeout: 90000 });
  await page.waitForSelector('#modal-quick.hidden', { state: 'attached', timeout: 30000 });
  await page.waitForTimeout(1200); // drift test di controllo e passo "salva"
  await shot(page, 'quick-result.png', '#calib-outcome', '#banner-unsaved', 12);
  await context.close();

  // 3. Social preview 1280x640: pagina a parte con il solo foglio di stile del
  // sito (font e colori) e l'immagine del test appena fatta.
  const card = await browser.newPage({ viewport: { width: 1280, height: 640 } });
  await card.route('**/*', route => (route.request().url().startsWith(base) ? route.continue() : route.abort()));
  await card.goto(base + '/css/style.css'); // stessa origine, nessuno script dell'app
  const dials = fs.readFileSync(path.join(outDir, 'drift-test.png')).toString('base64');
  await card.setContent(`<!doctype html><link rel="stylesheet" href="${base}/css/style.css">
    <body style="margin:0;padding:0">
      <div style="width:1280px;height:640px;box-sizing:border-box;padding:0 64px;display:flex;align-items:center;gap:56px;background:var(--bg)">
        <div style="width:440px;flex:none">
          <p style="margin:0 0 20px;font-size:20px;letter-spacing:.08em;font-weight:600;color:var(--ink-3)">SENSE CALIBRATOR</p>
          <h1 style="margin:0 0 24px;font-size:50px;line-height:1.12;color:var(--ink)">PS5 controller calibration and stick drift test</h1>
          <p style="margin:0;font-size:23px;line-height:1.45;color:var(--ink-2)">DualSense over USB, in desktop Chrome or Edge. Free and open source.</p>
        </div>
        <figure style="margin:0;flex:1;min-width:0;text-align:center">
          <img src="data:image/png;base64,${dials}" style="max-width:100%;max-height:540px">
          <figcaption style="margin-top:10px;font-size:15px;color:var(--ink-3)">Simulated controller</figcaption>
        </figure>
      </div>
    </body>`, { waitUntil: 'load' });
  await card.evaluate(() => document.fonts.ready);
  await card.screenshot({ path: path.join(outDir, 'social-preview.png') });
  console.log('social-preview.png', `${Math.round(fs.statSync(path.join(outDir, 'social-preview.png')).size / 1024)} KB`);
  await card.close();
} finally {
  await browser.close();
  server.close();
}
