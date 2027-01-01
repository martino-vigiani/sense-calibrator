// La scelta sulla condivisione: caselle, avviso di primo avvio e lo spazio che
// l'avviso occupa. Lo stato del consenso è in telemetry.js.

import { TELEMETRY_SCOPE } from '../telemetry-v2.js';
import { $, toast } from './dom.js';
import { reduceMotion } from './motion.js';
import { discardLandings } from './observers.js';
import {
  flushV2, noticeOpen, noticeSeen, releaseQueues, revokeQueued, saveConsent, saveNoticeSeen, saveScopeAccepted,
  scopeAccepted, setNoticeOpen, TELEMETRY_CONSENT_KEY, TELEMETRY_SCOPE_KEY, telemetryEnabled,
} from './telemetry.js';
import { revokeTraces, traceConsentChanged } from './traces.js';

// Due checkbox sincronizzate (dialogo calibrazione rapida + footer):
// stesso stato in localStorage, cambiarne una aggiorna l'altra.
const consentBoxes = ['telemetry-consent', 'telemetry-consent-footer'].map($).filter(Boolean);
function setConsent(on) {
  if (!on) {
    revokeQueued();
    discardLandings();
  }
  saveConsent(on);
  for (const box of consentBoxes) box.checked = telemetryEnabled();
  traceConsentChanged();
}

// Le altre schede usano lo stesso localStorage. Una revoca fatta là vale qui per
// tutto ciò che aspetta, anche se la condivisione è già tornata accesa quando
// l'evento arriva: conta il valore dell'evento, non quello riletto. Qui non si
// scrive nulla e l'avviso aperto resta aperto: riaccendere altrove non risponde
// al suo posto.
function consentChangedElsewhere({ key, newValue, storageArea }) {
  try { if (storageArea && storageArea !== localStorage) return; } catch { /* illeggibile: si revoca */ }
  if (key !== null && key !== TELEMETRY_CONSENT_KEY && key !== TELEMETRY_SCOPE_KEY) return;
  // key null è localStorage.clear(): spariscono sia la scelta sia lo scope.
  const revoked = key === null || (key === TELEMETRY_CONSENT_KEY ? newValue !== '1' : !(Number(newValue) >= TELEMETRY_SCOPE));
  if (revoked || !telemetryEnabled()) {
    revokeQueued();
    discardLandings();
    releaseQueues(false);
    revokeTraces();
  }
  for (const box of consentBoxes) box.checked = telemetryEnabled();
  traceConsentChanged();
}

// Spazio che l'avviso telemetria occupa in basso, in --notice-space: il CSS lo
// riserva come scroll-padding-bottom della pagina e come padding in fondo al
// body. Senza, su telefono il pannello dell'esito scorreva in vista con i suoi
// bottoni (Guided, recovery) sotto l'avviso, un foglio fisso di ~250 px.
function syncNoticeSpace() {
  const el = $('telemetry-notice');
  const root = document.documentElement;
  if (!el || !root?.style?.setProperty) return;
  let space = 0;
  if (!el.classList.contains('hidden') && typeof getComputedStyle === 'function')
    space = Math.ceil((el.offsetHeight || 0) + (parseFloat(getComputedStyle(el).bottom) || 0));
  root.style.setProperty('--notice-space', `${space}px`);
}

// Avviso una tantum al primo avvio. Banner persistente, non un toast che
// scompare: è una scelta da fare, e finché non è fatta niente lascia il browser.
function resolveNotice(keepSharing) {
  if (!noticeOpen) return;
  setNoticeOpen(false);
  saveNoticeSeen();
  // Lo scope si scrive solo con "Keep sharing": "Don't share" non accetta la
  // descrizione. Se poi la persona rispunta la casella del modale Quick, le
  // categorie v2 aspettano l'avviso al prossimo caricamento; il footer, che le
  // nomina tutte, lo scrive da sé.
  if (keepSharing) saveScopeAccepted();
  setConsent(keepSharing);
  releaseQueues(keepSharing);
  if (!keepSharing) {
    toast(noticeReturning
      ? 'Sharing is off. Nothing from this visit was sent, and nothing more will be. You can turn it back on in the footer.'
      : 'Nothing was sent. You can re-enable sharing anytime in the footer.', 5000);
  }
  const el = $('telemetry-notice');
  el.classList.add('closing');
  setTimeout(() => {
    el.classList.remove('closing');
    el.classList.add('hidden');
    syncNoticeSpace();
  }, reduceMotion.matches ? 0 : 180);
}

export function watchConsentBoxes() {
  window.addEventListener('storage', consentChangedElsewhere);
  for (const box of consentBoxes) {
    box.checked = telemetryEnabled();
    box.addEventListener('change', () => {
      // Togliere la spunta è "Don't share": con l'avviso a schermo lo risolve,
      // altrimenti spegne e scarta le code. Spuntarla riaccende; vale come
      // accettare la descrizione attuale (scope) solo nel footer, dove l'etichetta
      // nomina ogni categoria e porta alla descrizione completa. La casella del
      // modale Quick riaccende e basta: le categorie v2 aspettano l'avviso, che
      // ricompare al prossimo caricamento.
      if (!box.checked) {
        if (noticeOpen) { resolveNotice(false); return; }
        setConsent(false);
        releaseQueues(false);
        return;
      }
      setConsent(true);
      if (box.id === 'telemetry-consent-footer' && !noticeOpen) {
        saveNoticeSeen();
        saveScopeAccepted();
        flushV2(true);
        traceConsentChanged();
      }
    });
  }
}

// Senza WebHID non esiste controller, quindi nessun evento può essere prodotto
// e non c'è niente da divulgare: mostrare l'avviso sarebbe solo attrito per chi
// apre il link dal telefono. Il flag resta non impostato, così la scelta viene
// chiesta davvero la prima volta che la pagina si apre su un browser che può
// usare il tool. L'opt-out nel footer resta comunque visibile e funzionante.
// Chi aveva già accettato una descrizione precedente (avviso letto, scope
// inferiore a quello corrente) rivede l'avviso prima dei nuovi campi per asse.
const noticeReturning = noticeSeen();
export function showNoticeIfNeeded() {
  if (!navigator.hid || !telemetryEnabled() || scopeAccepted()) return;
  setNoticeOpen(true);
  $('notice-changed')?.classList.toggle('hidden', !noticeReturning);
  $('telemetry-notice').classList.remove('hidden');
  syncNoticeSpace();
  // L'altezza cambia con la larghezza (testo che va a capo, bottom sheet sotto
  // i 560 px): si rimisura a ogni cambio di dimensione dell'avviso.
  if (typeof ResizeObserver === 'function') new ResizeObserver(syncNoticeSpace).observe($('telemetry-notice'));
  else window.addEventListener('resize', syncNoticeSpace);
  $('btn-notice-ok').addEventListener('click', () => resolveNotice(true));
  $('btn-notice-optout').addEventListener('click', () => resolveNotice(false));
  // Il focus va all'avviso, non a una delle due scelte: lo screen reader lo
  // legge e nessuna risposta è preselezionata (né l'anello del focus fa
  // risaltare "Don't share", che è volutamente un link discreto).
  requestAnimationFrame(() => $('telemetry-notice').focus({ preventScroll: true }));
}
