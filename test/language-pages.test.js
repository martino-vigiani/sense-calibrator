// Le pagine tradotte con un indirizzo proprio (de/index.html e le altre), scritte
// da scripts/build-language-pages.mjs. Regole: docs/translations.md.
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import { buildPage, CODES, PAGES, pageUrl, parse, SITE } from '../scripts/build-language-pages.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const pages = Object.fromEntries(await Promise.all(CODES.map(async code => [code, await read(`${code}/index.html`)])));
const alternates = html => [...html.matchAll(/<link rel="alternate" hreflang="([\w-]+)" href="([^"]+)">/g)].map(m => [m[1], m[2]]);

test('the reader keeps index.html as it is', async () => {
  const html = await read('index.html');
  const same = text => text.replace(/&(rsquo|hellip|middot);/g, (_, n) => ({ rsquo: '’', hellip: '…', middot: '·' })[n]).replace(/\s+/g, '').toLowerCase();
  const page = parse(html);
  assert.equal(same(`${page.doctype}${page}`).replaceAll('&gt;', '>'), same(html).replaceAll('&gt;', '>'));
});

test('every language has an up-to-date page', async () => {
  const html = await read('index.html');
  assert.deepEqual(Object.keys(PAGES), CODES);
  for (const code of CODES)
    assert.ok(await buildPage(code, html) === pages[code], `${code}/index.html is old: run node scripts/build-language-pages.mjs`);
});

test('the pages point to each other, and each one to itself', async () => {
  const expected = [['en', SITE], ...CODES.map(code => [code, pageUrl(code)]), ['x-default', SITE]];
  assert.deepEqual(alternates(await read('index.html')), expected);
  const sitemap = await read('sitemap.xml');
  for (const code of CODES) {
    const html = pages[code];
    assert.deepEqual(alternates(html), expected, code);
    assert.match(html, new RegExp(`<html lang="${code}">`));
    assert.ok(html.includes(`<link rel="canonical" href="${pageUrl(code)}">`), code);
    assert.ok(html.includes(`<meta property="og:url" content="${pageUrl(code)}">`), code);
    assert.ok(sitemap.includes(`<loc>${pageUrl(code)}</loc>`), `${code} in the sitemap`);
    assert.doesNotMatch(html, /noindex/);
  }
});

test('titles and descriptions are translated, unique and fit a search result', async () => {
  const texts = html => [html.match(/<title[^>]*>([^<]+)</)[1].replaceAll('&amp;', '&'), html.match(/<meta name="description" content="([^"]+)"/)[1]];
  const all = [await read('index.html'), ...Object.values(pages)].map(texts);
  for (const [title, description] of all) {
    assert.ok(title.length <= 65, `${title.length}: ${title}`);
    assert.ok(description.length <= 160, `${description.length}: ${description}`);
  }
  for (const i of [0, 1]) assert.equal(new Set(all.map(t => t[i])).size, all.length);
});

test('links, styles and modules of the pages exist', async () => {
  for (const code of CODES) {
    const refs = [...pages[code].matchAll(/\s(?:href|src)="([^"]+)"/g)].map(m => m[1]).filter(ref => !/^(?:[a-z]+:|#)/.test(ref));
    assert.ok(refs.length > 60);
    for (const ref of new Set(refs)) await stat(new URL(ref.split('#')[0], new URL(`${code}/index.html`, root)));
  }
});

test('structured data repeats the visible questions, in the page language', () => {
  for (const code of CODES) {
    const page = parse(pages[code]);
    const data = JSON.parse(page.querySelectorAll('script').find(el => el.getAttribute('type') === 'application/ld+json').textContent)['@graph'];
    const faq = data.find(node => node['@type'] === 'FAQPage');
    assert.equal(faq.inLanguage, code);
    assert.ok(faq.mainEntity.length >= 7);
    const visible = page.querySelector('.faq').textContent;
    for (const item of faq.mainEntity) {
      assert.ok(visible.includes(item.name), item.name);
      assert.ok(visible.includes(item.acceptedAnswer.text), item.acceptedAnswer.text);
    }
  }
});

// Ciò che si legge senza controller è tradotto per intero nel file: chi cerca (e
// chi non ha ancora caricato i moduli) non trova frasi in inglese.
test('no visible sentence is left in English', async () => {
  const landing = html => parse(html).querySelector('#view-hero');
  const sentences = el => [...el.all()].flatMap(e => (e.closest('svg') ? [] : e.childNodes.filter(c => c.nodeType === 3)
    .map(c => c.data.trim().replace(/\s+/g, ' ')).filter(t => t.split(' ').length > 3)));
  const english = new Set(sentences(landing(await read('index.html'))));
  assert.ok(english.size > 40);
  for (const code of CODES) assert.deepEqual(sentences(landing(pages[code])).filter(t => english.has(t)), [], code);
});
