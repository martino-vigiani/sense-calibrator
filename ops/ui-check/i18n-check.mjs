// Verifica delle lingue sulla pagina vera, con lo stesso fake WebHID degli altri
// ui-check. Solo sviluppo, model-verified: nessun controller fisico.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node ops/ui-check/i18n-check.mjs \
//     http://localhost:8799 /tmp/sense-i18n-shots
//   I18N_LANGS=de,fr  I18N_WIDTHS='[[375,740]]'   per una parte sola
//
// Il giro "finta lingua" sostituisce ogni lettera tradotta con "ж": quello che
// resta in lettere latine è una frase che nessuno ha messo nei dizionari. Poi
// ogni lingua vera percorre gli stessi schermi e controlla l'impaginazione.

const [, , base = 'http://localhost:8799', shotDir = null] = process.argv;
if (!process.env.PLAYWRIGHT) throw new Error('set PLAYWRIGHT to the existing playwright index.mjs');
const { chromium } = await import(process.env.PLAYWRIGHT);
const { mkdir } = await import('node:fs/promises');
const { join } = await import('node:path');
if (shotDir) await mkdir(shotDir, { recursive: true });
const langs = (process.env.I18N_LANGS ?? 'pseudo,de,es,fr,it,pt').split(',');
const widths = JSON.parse(process.env.I18N_WIDTHS ?? '[[320,640],[1280,900]]');
const failures = [];
function check(condition, expected, obtained = '') {
  console.log(`${condition ? 'ok' : 'FAIL'} ${expected}${condition ? '' : `; obtained ${JSON.stringify(obtained)}`}`);
  if (!condition) failures.push(expected);
}

function fakeHid() {
  let dev;
  const hid = {
    async getDevices() { return []; },
    async requestDevice() {
      if (!dev) {
        const { FakeDualSense } = await import('/ops/sim/fake-dualsense.mjs');
        dev = new FakeDualSense({
          clock: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id), now: () => performance.now() }, seed: 9,
          sticks: [{ drift: [-4.6, 2.3], noise: 0.25, bias: { axis: 0, B: 0 } }, { drift: [-0.5, -0.5], noise: 0.25, bias: { axis: 0, B: 0 } }],
          fw: { sf: 0, cmdMs: [2, 6] }, timing: { period: 4, jitter: 0.3, gapProb: 0, gapMs: [30, 200] },
        });
        window.__fakeDev = dev;
      }
      return [dev];
    },
    addEventListener() {}, removeEventListener() {},
  };
  Object.defineProperty(Navigator.prototype, 'hid', { get: () => hid, configurable: true });
}

// Testi visibili ancora in inglese (solo con la finta lingua). Restano fuori i
// nomi, i codici e ciò che docs/translations.md dichiara non tradotto.
function leftovers() {
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const el = walker.currentNode.parentElement;
    if (!el.checkVisibility() || el.closest('[translate="no"], script, style, noscript, #device-info, #sensitivity-section, #gameplay-section')) continue;
    const text = walker.currentNode.data.replace(/DualSense|Sense Calibrator|GitHub|HTTP|USB|JSON|LSB|SC-\w+/g, '');
    const found = text.match(/[A-Za-z’]{2,}(?: [A-Za-z’]+)+|[A-Za-z]{4,}/);
    if (found) out.push(walker.currentNode.data.trim().slice(0, 140));
  }
  return [...new Set(out)];
}

// Pagina che scorre di lato, testo tagliato in un comando, parola spezzata.
function brokenLayout() {
  const out = [];
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${innerWidth}`);
  const layer = document.querySelector('.modal:not(.hidden), [role="dialog"]:not(.hidden)');
  for (const el of (layer ?? document).querySelectorAll('button, select, h1, h2, h3, h4, p, li, summary, label, td, th, .badge, .pill')) {
    if (!el.checkVisibility({ visibilityProperty: true }) || el.closest('.sr-only, .visually-hidden, #log') || !el.textContent.trim()) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    const cut = getComputedStyle(el).overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1;
    if (cut || box.right > innerWidth + 1 || box.left < -1) out.push(`${el.tagName.toLowerCase()}#${el.id}: ${el.textContent.trim().slice(0, 60)}`);
  }
  // Una parola spezzata su due righe: la colonna era misurata sull'inglese.
  const walker = document.createTreeWalker(layer ?? document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement.checkVisibility() || node.parentElement.closest('.sr-only, #log, select, script, style')) continue;
    for (const word of node.data.matchAll(/\p{L}{2,}/gu)) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      if (new Set([...range.getClientRects()].map(r => Math.round(r.top))).size > 1) out.push(`broken word: ${word[0]}`);
    }
  }
  return out;
}

// La pagina con il suo indirizzo (/de/) mostra lo stesso testo della home con la
// lingua scelta dal menu, e da lì si torna all'inglese senza ricaricare.
async function ownAddress(page, code, name, english) {
  const text = () => page.evaluate(() => document.body.innerText);
  await page.selectOption('#language-select', code);
  await page.waitForFunction(c => document.documentElement.lang === c, code);
  const chosen = await text();
  await page.evaluate(() => localStorage.removeItem('sense-language'));
  await page.goto(new URL(`${code}/`, `${base}/`).href);
  await page.waitForTimeout(300);
  check(await text() === chosen, `${name}: /${code}/ reads like the home page in that language`);
  check(await page.inputValue('#language-select') === code, `${name}: /${code}/ selects its language in the menu`);
  const title = await page.title();
  await page.selectOption('#language-select', 'en');
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  check(await text() === english, `${name}: /${code}/ goes back to the original English`);
  check(await page.title() !== title, `${name}: /${code}/ title goes back to English too`);
  await page.selectOption('#language-select', code);
  await page.waitForFunction(c => document.documentElement.lang === c, code);
  await page.click('.footer-languages a[hreflang="en"]');
  await page.waitForLoadState();
  await page.waitForTimeout(300);
  check(await text() === english, `${name}: the English link opens the page in English`);
}

async function run(browser, lang, [width, height]) {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return route.abort();
    if (lang !== 'pseudo' || url.pathname !== '/js/i18n/it.js' || url.search) return route.continue();
    return route.fulfill({ contentType: 'text/javascript', body: `import it from './it.js?real';
      export default Object.fromEntries(Object.entries(it).map(([k, v]) => [k,
        v.split(/(\\{\\w+\\}|<\\/?\\w+>)/).map((p, i) => i % 2 ? p : p.replace(/\\p{L}/gu, 'ж')).join('')]));` });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('dialog', dialog => dialog.accept());
  await page.addInitScript(fakeHid);
  await page.goto(base);
  const code = lang === 'pseudo' ? 'it' : lang;
  const name = `${lang} ${width}px`;
  let n = 0;
  const look = async screen => {
    await page.waitForTimeout(350);
    if (shotDir) await page.screenshot({ path: join(shotDir, `${lang}-${width}-${++n}-${screen}.png`), fullPage: !(await page.$('.modal:not(.hidden)')) });
    if (lang === 'pseudo') {
      const left = await page.evaluate(leftovers);
      check(left.length === 0, `${name} ${screen}: nothing left in English`, left);
    } else {
      const broken = await page.evaluate(brokenLayout);
      check(broken.length === 0, `${name} ${screen}: layout holds`, broken);
    }
  };
  const english = await page.evaluate(() => document.body.innerText);
  if (lang !== 'pseudo') await ownAddress(page, code, name, english);
  await page.selectOption('#language-select', code);
  try { await page.waitForFunction(c => document.documentElement.lang === c, code); } catch {
    throw new Error(`the language did not change: ${JSON.stringify({ errors, toast: await page.textContent('#toasts') })}`);
  }
  await look('home');
  await page.click('#btn-connect');
  await page.waitForSelector('#verdict-l:not(.hidden)', { timeout: 30000 });
  await look('connected');
  for (const [open, modal] of [['#btn-range', '#modal-range'], ['#btn-wizard', '#modal-wizard'], ['#btn-game', '#modal-game']]) {
    await page.click(open);
    await page.waitForSelector(`${modal}:not(.hidden)`);
    await look(modal.slice(7));
    await page.keyboard.press('Escape');
    await page.waitForSelector(`${modal}.hidden`, { state: 'attached' });
  }
  await page.click('#btn-quick');
  await look('quick');
  await page.click('#btn-quick-go');
  await page.waitForSelector('#calib-outcome:not(.hidden)', { timeout: 90000 });
  await page.waitForSelector('#modal-quick.hidden', { state: 'attached', timeout: 30000 });
  await look('quick-result');
  const hid = await page.evaluate(() => ({ ...window.__fakeDev.counts, samples: window.__fakeDev.committedSamples, open: window.__fakeDev.cal !== null }));
  check(hid.begin === hid.end && hid.samples.every(s => s === 12) && !hid.open, `${name}: calibration commands are the usual ones`, hid);
  await page.click('#btn-flash');
  await look('write');
  await page.click('#btn-flash-go');
  await page.waitForSelector('#modal-flash.hidden', { state: 'attached', timeout: 30000 });
  await look('written');
  // Ritorno all'inglese a controller collegato: niente resta nell'altra lingua.
  await page.selectOption('#language-select', 'en');
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  const back = await page.evaluate(() => document.body.innerText);
  if (lang === 'pseudo') check(!/ж/.test(back), `${name}: back to English leaves nothing behind`, back.match(/.*ж.*/g)?.slice(0, 5));
  await page.reload();
  check(await page.evaluate(() => document.body.innerText) === english, `${name}: the English page is the original one`);
  check(errors.length === 0, `${name}: no page errors`, errors);
  await context.close();
}

const browser = await chromium.launch();
try {
  // Pagine separate: girano insieme senza toccarsi.
  const jobs = langs.flatMap(lang => (lang === 'pseudo' ? widths.slice(-1) : widths).map(size => [lang, size]));
  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      try { await run(browser, ...job); } catch (error) { check(false, `${job[0]} ${job[1][0]}px: finished`, String(error).slice(0, 600)); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
} finally { await browser.close(); }
if (failures.length) { console.error(`${failures.length} check(s) failed`); process.exit(1); }
console.log('done (model-verified)');
