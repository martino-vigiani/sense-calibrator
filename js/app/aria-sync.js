import { $ } from './dom.js';

// Stato annunciabile derivato dal DOM visivo, in un punto solo: chi aggiorna
// le barre (rapida, range, gioco) e i pallini del wizard continua a scrivere
// solo `style.width` e le classi, e non deve ricordarsi l'ARIA. Un osservatore
// per elemento, nessun lavoro per frame: scatta solo quando cambia qualcosa.
function syncProgressBar(bar) {
  const fill = bar.querySelector('i');
  const pct = Math.round(Number.parseFloat(fill?.style.width) || 0);
  const now = String(Math.max(0, Math.min(100, pct)));
  if (bar.getAttribute('aria-valuenow') !== now) bar.setAttribute('aria-valuenow', now);
}

// I pallini sono aria-hidden: il passo arriva come testo. Pallino 0 = intro,
// 1..5 = i cinque passi della procedura.
const WIZARD_STEPS = 5;
function syncWizardStep() {
  const dots = [...$('wizard-dots').children];
  const active = dots.findIndex(dot => dot.classList.contains('active'));
  const text = active <= 0 ? 'Not started' : `Step ${Math.min(active, WIZARD_STEPS)} of ${WIZARD_STEPS}`;
  const el = $('wizard-step');
  if (el.textContent !== text) el.textContent = text;
}

export function watchA11yState() {
  if (typeof MutationObserver !== 'function') return;
  for (const bar of document.querySelectorAll('.progress[role="progressbar"]')) {
    const fill = bar.querySelector('i');
    if (!fill) continue;
    new MutationObserver(() => syncProgressBar(bar)).observe(fill, { attributes: true, attributeFilter: ['style'] });
    syncProgressBar(bar);
  }
  new MutationObserver(syncWizardStep)
    .observe($('wizard-dots'), { subtree: true, attributes: true, attributeFilter: ['class'] });
  syncWizardStep();
}
