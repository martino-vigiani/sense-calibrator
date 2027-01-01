// localStorage che può essere negato o pieno: nessuno dei due casi ferma la pagina.

// Lo storico locale delle sessioni: la voce più grande, quella che si sacrifica.
export const CALIB_STORE_KEY = 'sense-calib-sessions';

// Solo un SecurityError (storage negato dal browser) spegne lo storage per la
// pagina. Prima lo spegneva qualunque eccezione, anche la quota piena: da lì
// `telemetryEnabled()` tornava false e chi aveva scelto di condividere smetteva
// in silenzio, con la casella del consenso ancora spuntata.
export let storageAvailable = true;
const STORE_TRIM_ON_QUOTA = 50;
const isSecurityError = error => error?.name === 'SecurityError';
const isQuotaError = error => error?.name === 'QuotaExceededError'
  || error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error?.code === 22 || error?.code === 1014;

export function storageRead(key, fallback = null) {
  if (!storageAvailable) return fallback;
  try { return localStorage.getItem(key) ?? fallback; }
  catch (error) {
    if (isSecurityError(error)) storageAvailable = false;
    return fallback;
  }
}

// Il valore (null se non c'è), o undefined se non si riesce a leggere: per il
// consenso le due cose non sono uguali.
export function storageProbe(key) {
  if (!storageAvailable) return undefined;
  try { return localStorage.getItem(key); }
  catch (error) {
    if (isSecurityError(error)) storageAvailable = false;
    return undefined;
  }
}

export function storageRemove(key) {
  try { localStorage.removeItem(key); } catch { /* negato: non c'è nulla da togliere */ }
}

// Ultime STORE_TRIM_ON_QUOTA sessioni locali, o un array vuoto se il valore
// salvato non è un array leggibile.
function trimmedSessions(json) {
  try {
    const arr = JSON.parse(json ?? '[]');
    return JSON.stringify(Array.isArray(arr) ? arr.slice(-STORE_TRIM_ON_QUOTA) : []);
  } catch { return '[]'; }
}

export function storageWrite(key, value) {
  if (!storageAvailable) return false;
  try { localStorage.setItem(key, value); return true; }
  catch (error) {
    if (isSecurityError(error)) { storageAvailable = false; return false; }
    if (!isQuotaError(error)) return false;
  }
  // Quota piena: si sacrifica lo storico locale delle sessioni (la voce più
  // grande), mai il consenso, e si riprova una volta.
  try {
    if (key === CALIB_STORE_KEY) {
      localStorage.setItem(key, trimmedSessions(value));
    } else {
      localStorage.setItem(CALIB_STORE_KEY, trimmedSessions(localStorage.getItem(CALIB_STORE_KEY)));
      localStorage.setItem(key, value);
    }
    return true;
  } catch (error) {
    if (isSecurityError(error)) storageAvailable = false;
    return false;
  }
}
