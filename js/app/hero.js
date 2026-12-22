// La vista senza controller: collegamento, errori, aiuto e browser non adatti.

import { CONNECT_CHECKLIST, connectErrorCopy } from '../ui/connect-help.js';
import { $, esc, setLive, toast } from './dom.js';

export function setConnChip(connected) {
  $('conn-dot').classList.toggle('on', connected);
  $('chip-conn').classList.toggle('chip-on', connected);
  $('chip-conn-text').textContent = connected ? 'Connected · USB' : 'Not connected';
}

export function showHeroError(html) {
  const el = $('hero-error');
  el.innerHTML = html;
  el.classList.remove('hidden');
}

// Selettore vuoto o apertura fallita: la lista di controlli al posto del
// silenzio (prima `devices.length === 0` usciva senza dire nulla).
export function showConnectHelp(status = '') {
  $('connect-help-list').innerHTML = CONNECT_CHECKLIST.map(item => `<li>${esc(item)}</li>`).join('');
  $('connect-help').classList.remove('hidden');
  setLive($('connect-help-status'), status);
}

export function showConnectError(error) {
  const copy = connectErrorCopy(error);
  showHeroError(`<b>${esc(copy.title)}</b> ${esc(copy.detail)}`);
  showConnectHelp();
}

/* Browser senza WebHID (mobile e tablet in generale, Safari, Firefox).
   Solo presentazione: sostituisce la CTA con un'istruzione chiara e lascia
   leggibili hero, steps e FAQ. Nessun impatto sulla calibrazione. */
export function showUnsupported() {
  const touchOnly = window.matchMedia('(pointer: coarse)').matches;
  if (!touchOnly) {
    $('unsupported-title').textContent = 'Open this page in Chrome or Edge';
    $('unsupported-msg').innerHTML = 'This tool needs WebHID on a computer. Open this page in '
      + '<b>desktop Chrome or Edge</b> and connect a standard DualSense with a USB data cable. '
      + 'Safari and Firefox don’t support WebHID.';
  }
  // Sul telefono il foglio di condivisione nativo (mail, messaggi, AirDrop) è
  // il modo più rapido per ritrovare il link sul computer. Solo se esiste.
  if (touchOnly && typeof navigator.share === 'function') $('btn-share-link').hidden = false;
  $('btn-connect').disabled = true;
  document.querySelector('.hero-cta').classList.add('hidden');
  // "NOT CONNECTED" qui è rumore: non si potrà mai connettere nulla.
  // Liberato lo spazio, la topbar può tenere l'etichetta "GitHub" (vedi CSS).
  $('chip-conn').classList.add('hidden');
  document.body.classList.add('no-hid');
  $('unsupported').classList.remove('hidden');
}

// "Invia al computer": condivisione nativa. Annullare il foglio non è un errore;
// se la condivisione fallisce resta "Copia link" accanto.
export async function shareLink() {
  try {
    await navigator.share({
      title: 'Sense Calibrator',
      text: 'Open on a computer in Chrome or Edge, with the DualSense plugged in by USB.',
      url: location.href,
    });
  } catch (error) {
    if (error?.name !== 'AbortError') toast('Sharing didn’t work here. Use Copy link instead.');
  }
}

// "Copia link": su mobile l'azione utile è mandarsi la pagina sul desktop.
export async function copyLink() {
  const btnCopyLink = $('btn-copy-link');
  const url = location.href;
  let ok = false;
  try {
    await navigator.clipboard.writeText(url);
    ok = true;
  } catch {
    // contesti non sicuri / permessi negati
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  const fallback = $('copy-link-url');
  if (ok) {
    const hadFallbackFocus = document.activeElement === fallback;
    fallback.hidden = true;
    if (hadFallbackFocus) btnCopyLink.focus();
  } else {
    fallback.value = url;
    fallback.hidden = false;
    fallback.focus();
    fallback.select();
  }
  btnCopyLink.textContent = ok ? 'Link copied' : 'Select and copy the link below';
  toast(ok ? 'Link copied — open it on a desktop with Chrome or Edge.' : 'Select and copy the link below');
  setTimeout(() => { btnCopyLink.textContent = 'Copy link'; }, 2400);
}

const CONNECT_LABEL = 'Connect DualSense';
export function setConnecting(on) {
  const btn = $('btn-connect');
  if (!btn || !navigator.hid) return;
  btn.disabled = on;
  btn.textContent = on ? 'Connecting…' : CONNECT_LABEL;
}
