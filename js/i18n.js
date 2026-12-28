'use strict';

// Traduzione dei testi dell'interfaccia. Modulo PURO: niente DOM, niente rete.
//
// L'inglese resta la lingua del codice: ogni modulo scrive i suoi testi in
// inglese e nessuna decisione legge mai un testo tradotto. Qui si traduce una
// frase già finita, con un dizionario di js/i18n/ caricato da
// js/app/language.js. Senza dizionario `localize` ritorna il testo com'è: in
// inglese la pagina fa esattamente quello che faceva prima.
//
// Le chiavi del dizionario sono le frasi inglesi. `{nome}` è un pezzo che
// cambia; se il nome comincia per `n` vale solo per un numero. Un pezzo
// catturato si traduce a sua volta: prima con la chiave `nome:testo` (serve
// quando la stessa parola cambia secondo la frase), poi come testo normale. Se
// il dizionario ha chiavi `nome:…`, quel pezzo vale solo per i testi elencati.
// Un testo fatto di più frasi si traduce frase per frase. Una frase che manca
// resta in inglese: meglio leggibile che inventata.

export const LANGUAGES = Object.freeze([
  { code: 'en', name: 'English' },
  { code: 'de', name: 'Deutsch' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'it', name: 'Italiano' },
  { code: 'pt', name: 'Português' },
]);

const CACHE_MAX = 2000; // i testi con le percentuali cambiano di continuo
const HAS_LETTER = /\p{L}/u;
// Fine di una frase del dizionario dentro un testo più lungo.
const SENTENCE_KEY = /[.:?!…)](?:<\/\w+>)?$|<\/[ab]>$/;
const GAP = /(?:\s|<br>)+/y;
const NEXT_SENTENCE = /[\s\S]*?[.:?!…](?:<\/\w+>)?(?=\s|<br>|$)|[\s\S]+$/y;
const TAG = /<\/?\w+>/y;
// Dal più largo al più stretto: "L: 1 more turn, R: 2 more turns" si divide
// prima sulla virgola.
const SEPARATORS = [' · ', '; ', ' → ', ', ', ' and ', ': '];

const tidy = text => text.replace(/\s+/g, ' ').replaceAll("'", '’');

// { exact: Map, entries: [{ find(text, at) → { end, out } | null }] }
export function compileDictionary(source) {
  const exact = new Map();
  const entries = [];
  const literally = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const listed = {}; // nome → i testi che può valere
  for (const key of Object.keys(source)) {
    const [, name, text] = key.match(/^(\w+):(\S.*)$/) ?? [];
    if (name) (listed[name] ??= []).push(literally(tidy(text)));
  }
  const hole = name => {
    if (listed[name]) return `(${listed[name].join('|')})`;
    // Un pezzo che cambia non scavalca mai la fine di una frase.
    return name.startsWith('n') ? '([-+−±]?\\d[\\d.,]*)' : '((?:(?![.?!…]\\s)[^<>])+?)';
  };
  for (const [rawKey, out] of Object.entries(source)) {
    const key = tidy(rawKey);
    const names = [...key.matchAll(/\{(\w+)\}/g)].map(m => m[1]);
    if (!names.length) exact.set(key, out);
    const literal = key.replace(/\{\w+\}/g, '').length;
    if (!names.length) {
      if (SENTENCE_KEY.test(key)) entries.push({ literal, key, out, names });
      continue;
    }
    const body = key.split(/\{\w+\}/).map(literally)
      .reduce((re, part, i) => `${re}${hole(names[i - 1])}${part}`);
    entries.push({ literal, key, out, names, re: new RegExp(`${body}(?=\\s|<|$)`, 'y'), whole: new RegExp(`^${body}$`) });
  }
  // Prima le chiavi con più testo fisso: sono le più precise.
  entries.sort((a, b) => b.literal - a.literal);
  return { exact, entries };
}

export function createTranslator(source) {
  const { exact, entries } = compileDictionary(source);
  const cache = new Map();

  const value = (name, text) => exact.get(`${name}:${text}`) ?? whole(text) ?? text;
  const fill = (entry, match) => entry.out.replace(/\{(\w+)\}/g, (_, name) =>
    value(name, match[entry.names.indexOf(name) + 1]));

  function whole(text) {
    if (!HAS_LETTER.test(text)) return text;
    const fixed = exact.get(text);
    if (fixed !== undefined) return fixed;
    for (const entry of entries) {
      const match = entry.whole?.exec(text);
      if (match) return fill(entry, match);
    }
    // Un elenco ("left, up", "Mild drift · 2.0%"): solo se si conosce ogni voce.
    for (const sep of SEPARATORS) {
      if (!text.includes(sep)) continue;
      const parts = text.split(sep).map(whole);
      if (!parts.includes(null)) return parts.join(exact.get(sep) ?? sep);
    }
    return null;
  }

  // Un testo di più frasi. `missed` conta i caratteri rimasti in inglese.
  function sentences(text, at, memo) {
    if (at >= text.length) return { out: '', missed: 0 };
    if (memo.has(at)) return memo.get(at);
    GAP.lastIndex = at;
    const gap = GAP.exec(text)?.[0] ?? '';
    const from = at + gap.length;
    let best = null;
    const consider = (end, out, missed) => {
      const rest = sentences(text, end, memo);
      if (!best || missed + rest.missed < best.missed) best = { out: gap + out + rest.out, missed: missed + rest.missed };
    };
    if (from >= text.length) best = { out: gap, missed: 0 };
    for (const entry of entries) {
      if (best?.missed === 0) break;
      if (!entry.re) {
        const end = from + entry.key.length;
        if (text.startsWith(entry.key, from) && (end === text.length || /[\s<]/.test(text[end]))) consider(end, entry.out, 0);
      } else if (SENTENCE_KEY.test(entry.key)) {
        entry.re.lastIndex = from;
        const match = entry.re.exec(text);
        if (match) consider(from + match[0].length, fill(entry, match), 0);
      }
    }
    if (best?.missed !== 0) {
      // Un grassetto che copre più frasi: si passa oltre il tag.
      TAG.lastIndex = from;
      const tag = TAG.exec(text)?.[0];
      if (tag) consider(from + tag.length, tag, 0);
    }
    if (best?.missed !== 0) {
      NEXT_SENTENCE.lastIndex = from;
      const raw = NEXT_SENTENCE.exec(text)[0];
      consider(from + raw.length, raw, raw.length);
    }
    memo.set(at, best);
    return best;
  }

  // Ritorna il testo tradotto, o null se nessun pezzo è nel dizionario.
  return function translate(raw) {
    if (!HAS_LETTER.test(raw)) return null;
    if (cache.has(raw)) return cache.get(raw);
    const [, before, core, after] = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const text = tidy(core);
    let out = whole(text);
    if (out === null) {
      const found = sentences(text, 0, new Map());
      if (found.missed < text.length) out = found.out;
    }
    const result = out === null ? null : before + out + after;
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(raw, result);
    return result;
  };
}

let translate = null;
export function useDictionary(source) { translate = source ? createTranslator(source) : null; }

export const isTranslating = () => translate !== null;

// La frase nella lingua scelta; com'è, se siamo in inglese o se manca.
export const localize = text => translate?.(text) ?? text;
