// Che cosa una persona può premere adesso: né disabilitato né nascosto, dentro
// il modale aperto o, senza modali, nella pagina. Solo id e classi pubbliche
// di index.html.
const MODALS = ['modal-quick', 'modal-wizard', 'modal-range', 'modal-flash'];
const OWNER = {
  'btn-quick-go': 'modal-quick', 'btn-quick-alt': 'modal-quick', 'btn-quick-cancel': 'modal-quick',
  'btn-wizard-next': 'modal-wizard', 'btn-wizard-cancel': 'modal-wizard', 'btn-wizard-escape': 'modal-wizard',
  'btn-range-start': 'modal-range', 'btn-range-done': 'modal-range', 'btn-range-cancel': 'modal-range',
  'btn-flash-go': 'modal-flash', 'btn-flash-cancel': 'modal-flash',
  'btn-flash': 'banner-unsaved',
};
export function makeDocumentGuard(h) {
  const shown = id => { const el = h.$(id); return !el.classList.contains('hidden') && !el.hidden; };
  const openModal = () => MODALS.find(shown) ?? null;
  return {
    openModal,
    canPress(id) {
      if (h.$(id).disabled || !shown(id)) return false;
      const owner = OWNER[id], modal = openModal();
      if (owner && MODALS.includes(owner)) return modal === owner;
      return modal === null && (!owner || shown(owner));
    },
  };
}
