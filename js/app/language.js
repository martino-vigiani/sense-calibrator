// La lingua della pagina: scelta, ricordo, testo nuovo da tradurre.
//
// Il resto della pagina continua a scrivere in inglese dove ha sempre scritto.
// Un MutationObserver vede il testo nuovo e lo sostituisce prima che il browser
// disegni (translate-dom.js). Così nessun flusso di calibrazione cambia per una
// traduzione, e in inglese l'osservatore non esiste. La lingua si cambia anche a
// controller collegato, senza ricaricare.
//
// I dizionari stanno nel sito e si caricano solo se servono: nessun testo
// della pagina va a un servizio di traduzione.

import { LANGUAGES, localize, useDictionary } from '../i18n.js';
import { $, toast } from './dom.js';
import { storageRead, storageWrite } from './local-store.js';
import { ATTRIBUTES, isElement, sentenceRoot, translateAttributes, translateTree } from './translate-dom.js';

const LANGUAGE_KEY = 'sense-language';
let observer = null;
let current = 'en';
let wanted = 'en';

function translateRecords(records) {
  const roots = new Set();
  for (const { type, target } of records) {
    const el = isElement(target) ? target : target.parentElement;
    if (!el?.isConnected || el.closest('[translate="no"]')) continue;
    if (type === 'attributes') translateAttributes(el);
    else roots.add(sentenceRoot(el));
  }
  for (const root of roots) translateTree(root);
  observer.takeRecords(); // solo le nostre scritture: tutto qui è sincrono
}

function translatePage() {
  document.documentElement.lang = current;
  translateTree(document.querySelector('title'));
  translateTree(document.body);
}

// I dialoghi del browser non passano dal DOM.
const nativeConfirm = window.confirm;
const localizedConfirm = message => nativeConfirm.call(window, localize(message));

async function setLanguage(code) {
  wanted = code;
  const dictionary = code === 'en' ? null : (await import(`../i18n/${code}.js`)).default;
  if (wanted !== code) return; // nel frattempo ne è stata scelta un'altra
  observer?.disconnect();
  observer = null;
  useDictionary(dictionary);
  current = code;
  window.confirm = dictionary ? localizedConfirm : nativeConfirm;
  translatePage();
  if (!dictionary) return;
  observer = new MutationObserver(translateRecords);
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES,
  });
}

export function watchLanguage() {
  const select = $('language-select');
  const choose = async code => {
    try { await setLanguage(code); return true; } catch {
      wanted = current;
      select.value = current;
      return false;
    }
  };
  select.addEventListener('change', async () => {
    const code = select.value;
    if (await choose(code)) storageWrite(LANGUAGE_KEY, code);
    else toast('That language could not be loaded. Check the connection and try again.', 5000, { alert: true });
  });
  // I collegamenti in fondo alla pagina valgono come il menu: chi torna alla
  // home da /de/ con «English» non deve ritrovarla in tedesco.
  for (const link of document.querySelectorAll('.footer-languages a'))
    link.addEventListener('click', () => storageWrite(LANGUAGE_KEY, link.getAttribute('hreflang')));
  // Una pagina con il suo indirizzo (/de/) è già in quella lingua. Sulla home
  // vale solo la scelta fatta a mano: le traduzioni non riviste da un
  // madrelingua non si impongono a chi non le ha chieste.
  const known = code => code && code !== 'en' && LANGUAGES.some(l => l.code === code);
  const page = document.documentElement?.lang;
  const start = known(page) ? page : storageRead(LANGUAGE_KEY);
  if (known(start)) {
    select.value = start;
    choose(start);
  } else select.value = 'en'; // Firefox e il ritorno indietro ricordano il valore del campo
}

// Subito, per chi misura il pannello appena scritto (js/app/outcome-panel.js).
export function flushTranslations() {
  if (observer) translateRecords(observer.takeRecords());
}
