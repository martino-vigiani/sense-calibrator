// Un modulo in basso che deve avvisare uno più in alto senza importarlo: chi
// possiede il segnale lo emette, chi è interessato si iscrive al proprio
// caricamento. Sincrono, nell'ordine di iscrizione. Si usa solo per invertire
// una dipendenza (docs/ARCHITECTURE.md li elenca tutti), non al posto di una
// normale chiamata.
export function createSignal() {
  const listeners = [];
  return {
    on(fn) { listeners.push(fn); },
    emit(...args) { for (const fn of listeners) fn(...args); },
  };
}
