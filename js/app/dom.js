// Gli attrezzi minimi della pagina: elementi per id, registro in fondo alla
// pagina, toast e scrittura delle regioni live. Nessuno stato proprio.

import { isTranslating, localize } from '../i18n.js';
import { escapeHtml } from '../ui/outcome.js';
import { translateTree } from './translate-dom.js';

// Solo qui esistono gli strumenti sperimentali e l'esportazione delle tracce.
export const LOCAL_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const $ = id => document.getElementById(id);
export const esc = escapeHtml;

const logEl = $('log');
export function log(msg) {
  // Locale del browser: l'interfaccia è in inglese, e 'it-IT' era un residuo.
  const ts = new Date().toLocaleTimeString(undefined, { hour12: false });
  logEl.textContent += `${ts}  ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

// `alert: true` per gli errori: il toast visibile resta nella stessa pila, ma
// il testo va anche nella regione role="alert" (#alerts), annunciata subito;
// il toast è allora aria-hidden, così lo screen reader non lo legge due volte.
export function toast(msg, ms = 3200, { alert = false } = {}) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  if (alert) {
    el.setAttribute('aria-hidden', 'true');
    $('alerts').textContent = msg;
  }
  $('toasts').appendChild(el);
  setTimeout(() => {
    if (alert && $('alerts').textContent === localize(msg)) $('alerts').textContent = '';
    el.classList.add('out');
    setTimeout(() => el.remove(), 350);
  }, ms);
}

// Le regioni live (role="status") vanno riscritte solo quando il testo cambia:
// riassegnare lo stesso testo produce comunque una mutazione, e uno screen
// reader può rileggerla. Il range lo farebbe ogni 120 ms e la quick a ogni
// evento di progresso. Il confronto è con il DOM, non con una cache: se altro
// codice scrive l'elemento, il valore di riferimento resta quello vero. Per
// l'HTML si serializza il nuovo valore con lo stesso parser del browser, così
// entità e spazi non producono falsi "cambiato". Si scrive sempre l'inglese e si
// confronta con ciò che language.js ne ha fatto: in inglese è lo stesso testo.
export function setLive(el, value, { html = false } = {}) {
  if (!el) return;
  if (!html) {
    if (el.textContent !== localize(value)) el.textContent = value;
    return;
  }
  const probe = document.createElement('template');
  probe.innerHTML = value;
  if (isTranslating()) translateTree(probe.content);
  const normalized = probe.innerHTML ?? value;
  if (el.innerHTML !== normalized) el.innerHTML = value;
}
