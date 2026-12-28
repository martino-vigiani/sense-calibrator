// Dizionari dell'interfaccia (js/i18n/) e traduttore (js/i18n.js).
// Regole e glossario: docs/translations.md.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { createTranslator, LANGUAGES, localize, useDictionary } from '../js/i18n.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const codes = LANGUAGES.map(l => l.code).filter(code => code !== 'en');
const dictionaries = Object.fromEntries(await Promise.all(codes.map(async code =>
  [code, (await import(`../js/i18n/${code}.js`)).default])));
const reference = Object.keys(dictionaries.it);
const holes = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
const tags = text => text.match(/<\/?\w+>/g) ?? [];

// Tutto il testo inglese che l'interfaccia può scrivere, con le stringhe spezzate ricucite.
async function sources() {
  const files = ['index.html', 'js/game.js', 'js/ds5.js', 'js/quick-center-guard.js'];
  for (const dir of ['js/ui', 'js/app', 'js/calib', 'js/diag'])
    files.push(...(await readdir(new URL(`../${dir}`, import.meta.url))).filter(f => f.endsWith('.js')).map(f => `${dir}/${f}`));
  return (await Promise.all(files.map(read))).join('\n');
}

test('the language menu, the list and the dictionaries on disk agree', async () => {
  const html = await read('index.html');
  const menu = html.match(/<select[^>]*id="language-select"[\s\S]*?<\/select>/)[0];
  assert.deepEqual([...menu.matchAll(/<option value="(\w+)"[^>]*>([^<]+)</g)].map(m => ({ code: m[1], name: m[2] })), [...LANGUAGES]);
  const files = (await readdir(new URL('../js/i18n', import.meta.url))).map(f => f.replace('.js', '')).sort();
  assert.deepEqual(files, [...codes].sort());
});

test('every dictionary has the same sentences, holes and tags', () => {
  for (const code of codes) {
    const dictionary = dictionaries[code];
    const keys = new Set(Object.keys(dictionary));
    assert.deepEqual(reference.filter(k => !keys.has(k)), [], `${code}: missing sentences`);
    assert.deepEqual([...keys].filter(k => !(k in dictionaries.it)), [], `${code}: sentences the others don't have`);
    for (const [key, out] of Object.entries(dictionary)) {
      assert.ok(out.trim(), `${code}: empty translation of "${key}"`);
      assert.deepEqual(holes(out), holes(key), `${code}: holes of "${key}"`);
      assert.deepEqual(tags(out), tags(key), `${code}: tags of "${key}"`);
    }
  }
});

test('translations use only characters the page fonts have', () => {
  for (const code of codes) for (const [key, out] of Object.entries(dictionaries[code]))
    assert.doesNotMatch(out, /[^\u0020-\u007e\u00a0-\u00ff’‘“”…–—→·×−≈✓○•]|'/, `${code}: "${key}" → "${out}"`);
});

// Ciò che l'hardware non ha confermato resta un "dovrebbe" in ogni lingua.
test('no translation turns an unconfirmed claim into a promise', () => {
  const doubt = {
    de: { should: /sollte|müsste/i, unconfirmed: /nicht[^.]*bestätigt|unbestätigt/i },
    es: { should: /debería/i, unconfirmed: /(no|sin)\b[^.]*confirma/i },
    fr: { should: /devrai/i, unconfirmed: /(pas|non|jamais)\b[^.]*confirm/i },
    it: { should: /dovrebbe/i, unconfirmed: /non\b[^.]*conferma/i },
    pt: { should: /deveriam?\b/i, unconfirmed: /(não|sem)\b[^.]*confirm/i },
  };
  for (const code of codes) for (const [key, out] of Object.entries(dictionaries[code])) {
    if (/\bshould\b/.test(key)) assert.match(out, doubt[code].should, `${code}: "${key}"`);
    if (/(not|n’t)( been| yet)?( been)? confirmed/.test(key)) assert.match(out, doubt[code].unconfirmed, `${code}: "${key}"`);
  }
});

// Una frase cambiata nel sorgente lascia qui la sua vecchia chiave: si cercano le
// sue terne di parole, perché il codice spezza le frasi attorno ai valori.
test('every sentence of the dictionaries still exists in the page', async () => {
  const words = text => text.toLowerCase().replaceAll("'", '’').match(/[\p{L}\d]+(?:’[\p{L}\d]+)*/gu) ?? [];
  const triples = list => list.slice(2).map((_, i) => list.slice(i, i + 3).join(' '));
  const raw = (await sources()).replace(/\\'/g, '’').replace(/&rsquo;/g, '’').replace(/&\w+;/g, ' ');
  const known = new Set([...triples(words(raw)), ...triples(words(raw.replace(/<\/?\w+[^>]*>/g, ' ')))]);
  const flat = ` ${words(raw).join(' ')} ${words(raw.replace(/<\/?\w+[^>]*>/g, ' ')).join(' ')} `;
  const gone = reference.filter(key => {
    if (/^\w+:\S/.test(key)) return false; // parole che cambiano secondo la frase
    const all = key.replace(/<\/?\w+>/g, ' ').split(/\{\w+\}/).flatMap(piece => triples(words(piece)));
    const share = all.filter(t => known.has(t)).length / all.length;
    if (all.length > 5) return share < 0.4;
    const short = words(key.replace(/<\/?\w+>/g, ' ')).join(' ').replace(/^(left|right) /, '');
    return !key.includes('{') && short.split(' ').length < 6 && !flat.includes(` ${short} `);
  });
  assert.deepEqual(gone, []);
});

test('the static sentences of index.html are all translated', async () => {
  const body = (await read('index.html')).match(/<body[\s\S]*<\/body>/)[0]
    .replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|svg|noscript)\b[\s\S]*?<\/\1>/g, '');
  const known = text => reference.some(key => key.includes(text));
  const missing = [...body.matchAll(/aria-label="([^"]+)"/g)].map(m => m[1])
    .filter(label => !known(label.replaceAll("'", '’')) && !/aim|arena|output format/i.test(label));
  assert.deepEqual(missing, []);
});

test('translator: holes, lists, several sentences, unknown text', () => {
  const t = createTranslator({
    'side:left': 'sinistro', 'side:right': 'destro', ' and ': ' e ', up: 'alto', down: 'basso',
    'The {side} stick moved.': 'Lo stick {side} si è mosso.', '{n} of {n2}': '{n} di {n2}',
    'Still short: {list}.': 'Mancano: {list}.', 'Press <b>Start</b>.': 'Premi <b>Inizia</b>.', 'It’s fine.': 'Va bene.',
  });
  assert.equal(t('The left stick moved.'), 'Lo stick sinistro si è mosso.');
  assert.equal(t('3 of 4'), '3 di 4');
  assert.equal(t('Still short: up and down.'), 'Mancano: alto e basso.');
  assert.equal(t('  Press <b>Start</b>. The right stick moved.\n'), '  Premi <b>Inizia</b>. Lo stick destro si è mosso.\n');
  assert.equal(t("It's fine."), 'Va bene.', 'straight and curly apostrophes are the same');
  assert.equal(t('It’s fine. Nobody knows this.'), 'Va bene. Nobody knows this.', 'a missing sentence stays in English');
  assert.equal(t('<b>It’s fine. The left stick moved.</b> 3'), '<b>Va bene. Lo stick sinistro si è mosso.</b> 3');
  assert.equal(t('The upper stick moved.'), null, 'a listed hole takes only the listed words');
  assert.equal(t('Nobody knows this.'), null);
  assert.equal(t('12.5%'), null);
});

test('a sentence that depends on a number keeps the number', () => {
  for (const code of codes) {
    const t = createTranslator(dictionaries[code]);
    assert.match(t('Mild drift · 2.0% · 3 steps'), /2\.0%.*3/, code);
    assert.match(t('The left stick is still but reads 17.0% · 30 steps from center.'), /17\.0%.*30/, code);
    assert.doesNotMatch(t('Per-stick change: left stick 4.0% · 7 steps → 2.0% · 3 steps.'), /stick change|steps|left/, code);
  }
});

test('in English nothing is touched', () => {
  useDictionary(null);
  assert.equal(localize('Mild drift'), 'Mild drift');
});

// La calibrazione non sa in che lingua è la pagina: nessuna decisione può dipenderne.
test('only the display layer imports the translator', async () => {
  const allowed = new Set(['js/app/dom.js', 'js/app/language.js', 'js/app/range-flow.js', 'js/app/translate-dom.js', 'js/game.js']);
  const found = [];
  for (const dir of ['js', 'js/ui', 'js/app', 'js/calib', 'js/diag'])
    for (const file of await readdir(new URL(`../${dir}`, import.meta.url)))
      if (file.endsWith('.js') && /from '[./]*i18n\.js'/.test(await read(`${dir}/${file}`))) found.push(`${dir}/${file}`);
  assert.deepEqual(found.filter(f => !allowed.has(f)), []);
});
