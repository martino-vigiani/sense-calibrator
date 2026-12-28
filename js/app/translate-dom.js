// Traduce un pezzo di pagina sul posto. Di ogni nodo si ricorda il testo inglese,
// così la stessa funzione passa da una lingua all'altra e riporta all'inglese.
// Non sa quale lingua è attiva: lo sa js/i18n.js.

import { localize } from '../i18n.js';

export const ATTRIBUTES = ['aria-label', 'title'];
// Gli elementi che stanno dentro una frase: il loro testo si traduce con il
// resto, non parola per parola.
const INLINE = new Set(['A', 'B', 'BR', 'CODE', 'I', 'SPAN']);
const SKIPPED = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'SVG']);

const englishText = new WeakMap(); // Text → { en, shown }
const englishAttributes = new WeakMap(); // Element → { nome: { en, shown } }
const isText = node => node.nodeType === 3;
export const isElement = node => node.nodeType === 1;
const skipped = el => SKIPPED.has(el.tagName.toUpperCase()) || el.getAttribute('translate') === 'no';

// Una pagina pubblicata già tradotta (de/index.html e le altre, scritte da
// scripts/build-language-pages.mjs) porta con sé l'inglese dei suoi testi: così
// può cambiare lingua come le altre. Si legge al caricamento del modulo, prima
// che un flusso scriva qualcosa. `text` ha una voce per figlio: [inglese,
// mostrato], o 0 per un elemento.
export function rememberEnglish(root, records) {
  for (const el of root.querySelectorAll('[data-en]')) {
    const { text = [], attributes = [] } = records[el.getAttribute('data-en')];
    let next = el.firstChild;
    for (const entry of text) {
      if (!entry) { next = next?.nextSibling ?? null; continue; }
      const [en, shown] = entry;
      let node = next;
      if (node && isText(node)) next = node.nextSibling;
      else { // un testo che la traduzione lascia vuoto non sopravvive nel file
        node = document.createTextNode('');
        el.insertBefore(node, next);
      }
      if (en !== shown) englishText.set(node, { en, shown });
    }
    if (attributes.length) englishAttributes.set(el, Object.fromEntries(attributes.map(([name, en, shown]) => [name, { en, shown }])));
  }
}
const saved = document.querySelector('script#page-english')?.textContent;
if (saved) rememberEnglish(document, JSON.parse(saved));

function sourceOf(node) {
  const known = englishText.get(node);
  return known && known.shown === node.data ? known.en : node.data;
}

function writeText(node, en, shown) {
  if (en === shown) englishText.delete(node); else englishText.set(node, { en, shown });
  if (node.data !== shown) node.data = shown;
}

export function translateAttributes(el) {
  for (const name of ATTRIBUTES) {
    const now = el.getAttribute(name);
    if (!now) continue;
    const known = englishAttributes.get(el) ?? {};
    const en = known[name]?.shown === now ? known[name].en : now;
    const shown = localize(en);
    if (en === shown) delete known[name]; else known[name] = { en, shown };
    englishAttributes.set(el, known);
    if (now !== shown) el.setAttribute(name, shown);
  }
}

// Una frase con elementi dentro ("Premi <b>Start</b>.") come lista di pezzi:
// testo, apertura, chiusura. Null se contiene altro che elementi di riga.
function inlinePieces(el, pieces = []) {
  for (const child of el.childNodes) {
    if (isText(child)) pieces.push({ node: child, text: sourceOf(child) });
    else if (isElement(child)) {
      if (!INLINE.has(child.tagName) || skipped(child)) return null;
      const tag = child.tagName.toLowerCase();
      pieces.push({ tag: `<${tag}>`, before: child });
      if (tag === 'br') continue;
      if (!inlinePieces(child, pieces)) return null;
      pieces.push({ tag: `</${tag}>`, end: child });
    }
  }
  return pieces;
}

// Riscrive solo i nodi di testo: gli elementi, con i loro id e i loro ascolti,
// restano quelli. Per questo una traduzione ha gli stessi tag nello stesso ordine.
function translateSentence(el) {
  const pieces = inlinePieces(el);
  if (!pieces || pieces.some(p => p.text?.includes('<'))) return false;
  const en = pieces.map(p => p.tag ?? p.text).join('');
  const shown = localize(en);
  if (shown === en) return false; // i pezzi si provano da soli
  const texts = shown.split(/(<\/?[a-z]+>)/);
  const tags = pieces.filter(p => p.tag);
  if (texts.length !== tags.length * 2 + 1 || tags.some((p, i) => p.tag !== texts[i * 2 + 1])) return false;
  // Il testo prima di ogni tag, e quello dopo l'ultimo.
  let slot = 0;
  let written = false;
  const missing = tag => {
    if (written || !texts[slot * 2]) return;
    const node = document.createTextNode('');
    if (!tag) el.append(node);
    else if (tag.before) tag.before.before(node);
    else tag.end.append(node);
    writeText(node, '', texts[slot * 2]);
  };
  for (const piece of pieces) {
    if (piece.tag) { missing(piece); slot++; written = false; continue; }
    writeText(piece.node, piece.text, written ? '' : texts[slot * 2]);
    written = true;
  }
  missing(null);
  return true;
}

export function translateTree(el) {
  if (isElement(el)) { // non un frammento (setLive in dom.js)
    translateAttributes(el);
    if (skipped(el)) return;
  }
  const children = [...el.childNodes];
  const hasText = children.some(n => isText(n) && sourceOf(n).trim());
  if (hasText && children.some(isElement) && translateSentence(el)) {
    for (const child of el.querySelectorAll('[aria-label], [title]')) translateAttributes(child);
    return;
  }
  for (const child of children) {
    if (isElement(child)) translateTree(child);
    else if (isText(child)) { const en = sourceOf(child); writeText(child, en, localize(en)); }
  }
}

// La frase intera a cui appartiene un elemento di riga.
export function sentenceRoot(el) {
  let root = el;
  while (INLINE.has(root.tagName) && root.parentElement
    && [...root.parentElement.childNodes].some(n => isText(n) && sourceOf(n).trim())) root = root.parentElement;
  return root;
}
