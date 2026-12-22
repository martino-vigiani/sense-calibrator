// I blocchi che seguono un controller: "va spento prima di altri comandi",
// "il centro in RAM non si può scrivere", "il range in RAM non si può
// scrivere". Solo stato, senza DOM né HID: la pagina (js/app/power-cycle.js e
// js/app/write-lock.js) ci aggiunge testi e bottoni, i test lo guidano a mano.
//
// La chiave è un hash salato del seriale, valido per un caricamento di pagina;
// null se il seriale non si legge. Regole comuni:
//  - un blocco vale per il controller con la stessa chiave;
//  - se una delle due chiavi manca non si può escludere che sia lo stesso
//    controller, quindi vale (prudente);
//  - due chiavi note e diverse sono due controller: il blocco resta, sospeso,
//    e torna quando si ricollega il suo (A → B → A);
//  - un blocco senza chiave smette di valere per i controller che hanno poi
//    dimostrato di esserne fuori (`exempt`), non per gli altri.
//
// `flag` è il segno per scheda ({ get, set, clear }, js/app/tab-flag.js). Non
// porta la chiave: dopo un ricaricamento diventa un blocco senza chiave.

export class KeyedLocks extends Map {
  put(key, lock) { this.set(key, { ...lock, exempt: new Set() }); }

  // Il blocco che vale per `key`, o null. `owns` dice quando un blocco è
  // sicuramente di questo controller; gli altri valgono solo se una delle due
  // chiavi manca, e vince il primo messo.
  lockFor(key, owns = lockKey => lockKey === key) {
    let found = null;
    for (const [lockKey, lock] of this) {
      if (owns(lockKey, lock)) return lock;
      if (lockKey !== null && key !== null) continue;
      if (key !== null && lock.exempt.has(key)) continue;
      found ??= lock;
    }
    return found;
  }

  // Toglie solo il blocco di questo controller. Senza chiave i blocchi con
  // chiave restano: potrebbe non essere il loro controller.
  release(key) {
    this.delete(key);
    if (key !== null) this.get(null)?.exempt.add(key);
  }
}

/* --------- sessione di calibrazione lasciata aperta --------- */

export function createPowerCycleLocks({ flag }) {
  const locks = new KeyedLocks();
  // Qualunque valore non vuoto blocca, anche uno sconosciuto (formato futuro,
  // dato corrotto).
  if (flag.get()) locks.put(null, { controller: null, reload: true });
  // Seconda linea di difesa: da quando questa scheda ha lasciato (o ereditato
  // da un reload) una sessione aperta, calibBegin non ripara più una sessione
  // rifiutata: fallisce e rimette il blocco. Così una conferma di spegnimento
  // sbagliata, o un Restart che non ha riavviato nulla, non committa il parziale.
  let repairAllowed = !locks.size;
  let sessionGuard = null;
  // Come è stato tolto l'ultimo blocco, per controller, solo in memoria: un
  // Range rifiutato subito dopo un "I already turned it off" dice che
  // probabilmente non era spento del tutto (telemetria v2: i tre avvii
  // rifiutati della build 20261013 arrivavano dopo un blocco tolto).
  const clearedBy = new Map();

  // Il segno resta finché c'è almeno un blocco, anche solo sospeso.
  const syncFlag = () => { if (locks.size) flag.set(); else flag.clear(); };

  // Vale anche il blocco messo su quello stesso oggetto DS5, qualunque chiave.
  const lockFor = (controller, key) => locks.lockFor(key, (lockKey, lock) =>
    (controller && lock.controller === controller) || (lockKey !== null && lockKey === key));

  return {
    locks,
    lockFor,
    get repairAllowed() { return repairAllowed; },
    flagged: () => !!flag.get(),
    clearedBy: key => clearedBy.get(key) ?? null,

    // `key`: chiave letta quando il ciclo è partito (il controller può essersi
    // staccato nel frattempo). Un nuovo blocco senza chiave riparte senza
    // esenzioni: il controller illeggibile potrebbe essere uno degli esentati.
    mark(controller, key) {
      clearedBy.delete(key);
      locks.put(key ?? null, { controller, reload: false });
      repairAllowed = false;
      // Il blocco sostituisce il segno provvisorio della sessione in volo: il
      // suo rilascio non deve più togliere nulla.
      sessionGuard = null;
      syncFlag();
    },

    // Riavvio mostrato per questo controller. false se non c'era nulla.
    clear(controller, key, how = null) {
      if (!lockFor(controller, key)) return false;
      if (how) clearedBy.set(key, how);
      locks.release(key);
      for (const [lockKey, lock] of locks) {
        if (controller && lock.controller === controller) locks.delete(lockKey);
      }
      syncFlag();
      return true;
    },

    // Segno provvisorio di sessione in volo. Si scrive in modo sincrono PRIMA
    // di ogni calibBegin (Quick e Guided), non dopo che il ciclo è uscito: un
    // reload o una chiusura della scheda a sessione aperta (fra due angoli del
    // wizard, o a metà campionamento di Quick) non passa da fail()/catch, e
    // senza il segno la pagina nuova partirebbe con repairAllowed = true, cioè
    // con un calibBegin che "ripara" il parziale committandolo. In memoria
    // cambia solo repairAllowed: il blocco vero lo mette chi vede la sessione
    // restare aperta.
    openGuard() {
      const guard = { repairAllowed, hadFlag: !!flag.get() };
      sessionGuard = guard;
      repairAllowed = false;
      flag.set();
      return guard;
    },
    // Dopo il calibEnd riuscito di quella sessione, o a ciclo finito senza
    // blocco: rimette lo stato di prima. Dopo un mark non fa nulla.
    releaseGuard(guard) {
      if (!guard || sessionGuard !== guard) return;
      sessionGuard = null;
      repairAllowed = guard.repairAllowed;
      if (!guard.hadFlag && !locks.size) flag.clear();
    },
  };
}

/* --------- risultato del centro --------- */

// `modeOf(center)` è la regola di Write (writeLockFor in js/ui/outcome.js):
// 'allowed', 'guarded' o 'disabled'.
export function createCenterLocks({ flag, modeOf }) {
  const locks = new KeyedLocks();
  const previous = flag.get();
  if (previous) {
    locks.put(null, { center: null, view: null, reload: true, mode: previous === 'guarded' ? 'guarded' : 'disabled' });
  }
  function syncFlag() {
    if (!locks.size) { flag.clear(); return; }
    const disabled = [...locks.values()].some(lock => (lock.reload ? lock.mode !== 'guarded' : modeOf(lock.center) === 'disabled'));
    flag.set(disabled ? '1' : 'guarded');
  }
  const dropReloaded = () => { if (locks.get(null)?.reload) locks.delete(null); };

  return {
    locks,
    lockFor: key => locks.lockFor(key),
    // Un nuovo risultato sostituisce il vecchio solo per lo stesso controller.
    remember(view, key) {
      const mode = modeOf(view.center);
      // Una calibrazione completa e verificata sostituisce il risultato ignoto
      // ereditato dal reload; i blocchi espliciti di altri controller restano.
      if (view.center.committed && Number.isFinite(view.center.worst)
        && !['error', 'unverified', 'stalled', 'moved'].includes(view.outcome)) dropReloaded();
      if (mode === 'allowed') locks.release(key);
      else if (view.center.outcome !== 'stalled') locks.put(key, { center: view.center, view, reload: false });
      syncFlag();
    },
    // Salvataggio confermato su questo controller.
    saved(key) {
      locks.delete(key);
      dropReloaded();
      syncFlag();
    },
  };
}

/* --------- range incompleto o dall'esito ignoto --------- */

// Un blocco si toglie solo con un range completo che sostituisce quello in
// RAM. Non decade allo scollegamento: se il range in RAM sopravviva a uno
// stacco USB senza spegnimento è H11, non verificato, e un ricollegamento che
// riabilitasse Write porterebbe il range incompleto in NVS (aggirando H8).
// Neppure lo spegnimento lo toglie: l'app non distingue uno spegnimento da uno
// stacco, e che lo spegnimento annulli il range è H10.
export function createRangeLocks({ flag }) {
  const locks = new KeyedLocks();
  if (flag.get()) locks.put(null, { reason: 'reload' });
  const syncFlag = () => { if (locks.size) flag.set(); else flag.clear(); };
  return {
    locks,
    reasonFor: key => locks.lockFor(key)?.reason ?? null,
    // `reason` null = un range completo visto su QUEL controller.
    set(reason, key) {
      if (reason) locks.put(key, { reason });
      else locks.release(key);
      syncFlag();
    },
    // Il comando non è partito: torna il blocco di prima, se c'era.
    restore(key, previous) {
      if (previous) locks.set(key, previous);
      else locks.delete(key);
      syncFlag();
    },
  };
}
