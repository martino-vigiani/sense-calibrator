// Un segno che sopravvive a un ricaricamento di questa scheda
// (sessionStorage). Non porta mai un identificativo di dispositivo. Con lo
// storage negato si legge null e scrivere non fa nulla: chi lo usa tiene
// comunque lo stato in memoria.
export function createTabFlag(key) {
  const attempt = fn => { try { return fn(window.sessionStorage) ?? null; } catch { return null; } };
  return {
    get: () => attempt(store => store?.getItem(key)),
    set: (value = '1') => { attempt(store => store?.setItem(key, value)); },
    clear: () => { attempt(store => store?.removeItem(key)); },
  };
}
