#!/usr/bin/env node
// Scrive de/index.html, es/index.html, … : la home già tradotta, a un indirizzo
// suo, perché chi cerca nella propria lingua la trovi. Google non vede una
// lingua scelta dal menu: vede solo una pagina con il suo indirizzo.
//
//   node scripts/build-language-pages.mjs           scrive le pagine
//   node scripts/build-language-pages.mjs --check   dice se sono vecchie
//
// Le pagine escono da index.html e dai dizionari di js/i18n/, con lo stesso
// traduttore del sito (js/app/translate-dom.js): non si modificano a mano. Si
// rigenerano dopo ogni modifica di index.html o dei dizionari; lo controlla
// test/language-pages.test.js.
//
// Qui si traduce solo ciò che si vede prima di collegare un controller. Il
// resto (nascosto) resta in inglese nel file e lo traduce il sito all'avvio,
// come fa sulla home: i moduli lo leggono come testo di partenza.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { LANGUAGES, localize, useDictionary } from '../js/i18n.js';

const ROOT = new URL('../', import.meta.url);
export const SITE = 'https://martino-vigiani.github.io/sense-calibrator/';
export const pageUrl = code => (code === 'en' ? SITE : `${SITE}${code}/`);

// Il titolo e l'H1 stanno nei dizionari; qui ciò che esiste solo nel <head>.
export const PAGES = {
  de: { locale: 'de_DE', description: 'Stick-Drift messen und den DualSense neu kalibrieren: kostenlos im Browser, per USB mit Chrome oder Edge am Computer. Nur für den Standard-DualSense.' },
  es: { locale: 'es_ES', description: 'Mide el drift de los sticks y calibra tu DualSense en el navegador: gratis, por USB, con Chrome o Edge en un ordenador. Solo para el DualSense estándar.' },
  fr: { locale: 'fr_FR', description: 'Test de manette PS5 : mesurez le drift des sticks et calibrez la DualSense. Gratuit, en USB, avec Chrome ou Edge sur ordinateur. DualSense standard seulement.' },
  it: { locale: 'it_IT', description: 'Misura il drift degli stick e calibra il controller PS5 nel browser: gratis, via USB, con Chrome o Edge da computer. Solo per il DualSense standard.' },
  pt: { locale: 'pt_BR', description: 'Meça o drift dos analógicos e calibre o DualSense no navegador: grátis, por USB, com Chrome ou Edge no computador. Só para o DualSense padrão.' },
};

// Le parti della pagina che si vedono senza controller.
const VISIBLE = ['.skip-link', '.topbar', '#view-hero', '.footer'];

/* --------- un DOM minimo: quanto basta a translate-dom.js --------- */

const VOID = new Set(['area', 'br', 'col', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);
const RAW = new Set(['script', 'style']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0', hellip: '…', middot: '·', rsquo: '’' };

const decode = text => text.replace(/&(#\d+|\w+);/g, (all, name) => {
  if (name[0] === '#') return String.fromCodePoint(Number(name.slice(1)));
  if (!(name in ENTITIES)) throw new Error(`entity ${all} is not in ENTITIES`);
  return ENTITIES[name];
});
const encode = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\u00a0', '&nbsp;');

class Node {
  parentElement = null;
  before(node) {
    const siblings = this.parentElement.childNodes;
    siblings.splice(siblings.indexOf(this), 0, node);
    node.parentElement = this.parentElement;
  }
}
class Text extends Node {
  nodeType = 3;
  constructor(data) { super(); this.data = data; }
  toString() { return RAW.has(this.parentElement?.name) ? this.data : encode(this.data); }
}
class Comment extends Node {
  nodeType = 8;
  constructor(data) { super(); this.data = data; }
  toString() { return `<!--${this.data}-->`; }
}
class Element extends Node {
  nodeType = 1;
  childNodes = [];
  constructor(name, attributes, closed) { super(); Object.assign(this, { name, attributes, closed }); }
  get tagName() { return this.name.toUpperCase(); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  append(node) { this.childNodes.push(node); node.parentElement = this; }
  // Discendenti nell'ordine della pagina.
  * all() { for (const child of this.childNodes) if (child.nodeType === 1) { yield child; yield* child.all(); } }
  matches(selector) {
    const [, kind, name] = selector.match(/^([.#[]?)([\w-]+)\]?$/);
    if (kind === '#') return this.getAttribute('id') === name;
    if (kind === '.') return (this.getAttribute('class') ?? '').split(/\s+/).includes(name);
    return kind === '[' ? this.attributes.has(name) : this.name === name;
  }
  querySelectorAll(selectors) {
    const list = selectors.split(', ');
    return [...this.all()].filter(el => list.some(selector => el.matches(selector)));
  }
  querySelector(selectors) { return this.querySelectorAll(selectors)[0] ?? null; }
  get textContent() { return this.childNodes.map(c => (c.nodeType === 3 ? c.data : c.textContent ?? '')).join(''); }
  set textContent(text) { this.childNodes = []; this.append(new Text(text)); }
  closest(name) { return this.name === name ? this : this.parentElement?.closest?.(name) ?? null; }
  inner() { return this.childNodes.join(''); }
  toString() {
    if (!this.name) return this.inner();
    const attributes = [...this.attributes].map(([k, v]) => (v === null ? ` ${k}` : ` ${k}="${encode(v).replaceAll('"', '&quot;')}"`)).join('');
    if (this.closed) return `<${this.name}${attributes}/>`;
    return VOID.has(this.name) ? `<${this.name}${attributes}>` : `<${this.name}${attributes}>${this.inner()}</${this.name}>`;
  }
}

// Solo per l'HTML di questo repo: ogni elemento chiuso a mano, attributi fra
// virgolette doppie. Ciò che non torna ferma tutto invece di essere indovinato.
export function parse(html) {
  const root = new Element('', new Map());
  let open = root;
  const token = /<!--([\s\S]*?)-->|<(!doctype[^>]*)>|<\/([\w-]+)>|<([\w-]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
  let at = 0;
  while (at < html.length) {
    token.lastIndex = at;
    const match = token.exec(html);
    if (match?.index !== at) throw new Error(`cannot read the page at: ${html.slice(at, at + 80)}`);
    const [all, comment, doctype, end, name, attributes, closed, text] = match;
    at += all.length;
    if (comment !== undefined) open.append(new Comment(comment));
    else if (doctype) root.doctype = all;
    else if (end) {
      if (open.name !== end) throw new Error(`</${end}> closes <${open.name}>`);
      open = open.parentElement;
    } else if (text !== undefined) open.append(new Text(decode(text)));
    else {
      const el = new Element(name, new Map([...attributes.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)]
        .map(([, key, value]) => [key, value === undefined ? null : decode(value)])), closed);
      open.append(el);
      if (RAW.has(name)) {
        const stop = html.indexOf(`</${name}>`, at);
        el.append(new Text(html.slice(at, stop)));
        at = stop + name.length + 3;
      } else if (!closed && !VOID.has(name)) open = el;
    }
  }
  if (open !== root) throw new Error(`<${open.name}> is never closed`);
  return root;
}

/* --------- la pagina in un'altra lingua --------- */

// L'inglese di ogni elemento tradotto, per tornare all'inglese senza ricaricare
// (rememberEnglish in translate-dom.js). `text` ha una voce per figlio: la
// coppia inglese e tradotto, o 0 per un elemento.
function snapshot(root) {
  const before = new Map();
  for (const el of [root, ...root.all()]) {
    before.set(el, new Map([['aria-label', el.getAttribute('aria-label')], ['title', el.getAttribute('title')]]));
    for (const child of el.childNodes) if (child.nodeType === 3) before.set(child, child.data);
  }
  return before;
}
function changes(root, before, records) {
  for (const el of [root, ...root.all()]) {
    if (el.closest('noscript')) continue; // con JavaScript acceso lì dentro è solo testo
    const text = el.childNodes.map(c => (c.nodeType === 3 ? [before.get(c) ?? '', c.data] : 0));
    const attributes = [...before.get(el)].map(([name, en]) => [name, en, el.getAttribute(name)]).filter(([, en, now]) => en !== now);
    const record = {};
    if (text.some(pair => pair && pair[0] !== pair[1])) record.text = text;
    if (attributes.length) record.attributes = attributes;
    if (!record.text && !record.attributes) continue;
    el.setAttribute('data-en', String(records.length));
    records.push(record);
  }
}

// I commenti di index.html spiegano index.html: qui sarebbero solo peso, e
// spezzerebbero i testi. Via anche le righe vuote che lasciano.
function dropComments(el) {
  const kept = [];
  for (const child of el.childNodes) {
    if (child.nodeType === 8) continue;
    if (child.nodeType === 3 && kept.at(-1)?.nodeType === 3) kept.at(-1).data += child.data;
    else kept.push(child);
    if (child.nodeType === 1) dropComments(child);
  }
  el.childNodes = kept;
  for (const child of kept) if (child.nodeType === 3 && !child.data.trim()) child.data = child.data.replace(/^[\s\S]*\n/, '\n');
}

const meta = (head, name) => head.querySelectorAll('meta').find(el => [el.getAttribute('name'), el.getAttribute('property')].includes(name));

function structuredData(source, { code, description, faq }) {
  const graph = JSON.parse(source)['@graph'];
  const site = graph.find(node => node['@type'] === 'WebSite');
  const app = graph.find(node => node['@type'] === 'WebApplication');
  const url = pageUrl(code);
  delete app.featureList;
  delete app.browserRequirements;
  Object.assign(app, { '@id': `${url}#application`, url, description, inLanguage: code });
  return { '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebSite', '@id': site['@id'], url: site.url, name: site.name },
    app,
    {
      '@type': 'FAQPage', '@id': `${url}#faq`, isPartOf: { '@id': site['@id'] }, about: { '@id': app['@id'] }, inLanguage: code,
      mainEntity: faq.map(([name, text]) => ({ '@type': 'Question', name, acceptedAnswer: { '@type': 'Answer', text } })),
    },
  ] };
}

export async function buildPage(code, html) {
  const { default: dictionary } = await import(`../js/i18n/${code}.js`);
  globalThis.document ??= { createTextNode: data => new Text(data), querySelector: () => null };
  const { translateTree } = await import('../js/app/translate-dom.js');
  const root = parse(html);
  dropComments(root);
  const [head, body] = ['head', 'body'].map(name => root.querySelector(name));
  const { description, locale } = PAGES[code];
  const records = [];
  useDictionary(dictionary);
  try {
    for (const part of [head.querySelector('title'), ...VISIBLE.map(selector => body.querySelector(selector))]) {
      const before = snapshot(part);
      translateTree(part);
      changes(part, before, records);
    }
  } finally { useDictionary(null); }

  const title = head.querySelector('title').textContent;
  root.querySelector('html').setAttribute('lang', code);
  for (const name of ['og:title', 'twitter:title', 'og:image:alt', 'twitter:image:alt']) meta(head, name).setAttribute('content', title);
  for (const name of ['description', 'og:description', 'twitter:description']) meta(head, name).setAttribute('content', description);
  meta(head, 'og:locale').setAttribute('content', locale);
  meta(head, 'og:url').setAttribute('content', pageUrl(code));
  head.querySelectorAll('link').find(el => el.getAttribute('rel') === 'canonical').setAttribute('href', pageUrl(code));

  // La pagina sta una cartella più in basso.
  for (const el of root.all()) for (const name of ['href', 'src']) {
    const value = el.getAttribute(name);
    if (value !== null && !/^(?:[a-z]+:|#|\/)/i.test(value)) el.setAttribute(name, `../${value}`.replace(/^\.\.\/\.\/$/, '../'));
  }
  const entry = head.querySelectorAll('link').find(el => el.getAttribute('href') === '../js/app.js');
  entry.before(new Element('link', new Map([['rel', 'modulepreload'], ['href', `../js/i18n/${code}.js`], ['fetchpriority', 'low']])));
  entry.before(new Text('\n  '));
  for (const option of body.querySelector('#language-select').querySelectorAll('option'))
    if (option.getAttribute('value') === code) option.setAttribute('selected', null);
  for (const link of body.querySelector('.footer-languages').querySelectorAll('a')) {
    link.attributes.delete('aria-current');
    if (link.getAttribute('hreflang') === code) link.setAttribute('aria-current', 'page');
  }

  const faq = body.querySelector('.faq').querySelectorAll('details')
    .map(el => ['summary', 'p'].map(name => el.querySelector(name).textContent.trim()));
  const ld = head.querySelectorAll('script').find(el => el.getAttribute('type') === 'application/ld+json');
  ld.textContent = `\n${JSON.stringify(structuredData(ld.textContent, { code, description, faq }), null, 1)}\n  `;

  const english = new Element('script', new Map([['id', 'page-english'], ['type', 'application/json']]));
  english.textContent = JSON.stringify(records).replaceAll('<', '\\u003c');
  body.append(english);
  body.append(new Text('\n'));
  root.childNodes.unshift(new Comment(' Generata da scripts/build-language-pages.mjs: non si modifica a mano. '), new Text('\n'));
  return `${root.doctype}\n${String(root).trim()}\n`;
}

export const CODES = LANGUAGES.map(l => l.code).filter(code => code !== 'en');

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const check = process.argv.includes('--check');
  const html = await readFile(new URL('index.html', ROOT), 'utf8');
  for (const code of CODES) {
    const page = await buildPage(code, html);
    const file = new URL(`${code}/index.html`, ROOT);
    if (check) {
      if (await readFile(file, 'utf8').catch(() => null) === page) continue;
      console.error(`${code}/index.html is out of date: run node scripts/build-language-pages.mjs`);
      process.exitCode = 1;
      continue;
    }
    await mkdir(new URL(`${code}/`, ROOT), { recursive: true });
    await writeFile(file, page);
    console.log(`${code}/index.html ${(page.length / 1024).toFixed(0)} KB`);
  }
}
