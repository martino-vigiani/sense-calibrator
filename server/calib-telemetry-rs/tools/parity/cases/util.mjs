// Definizione di un caso: id, profilo, descrizione, funzione dei passi.
export function def(id, profile, desc, run, opts = {}) {
  return { id, profile, desc, run, severity: opts.severity ?? 'alta', slow: !!opts.slow, logMode: opts.logMode ?? 'exact' };
}

export const V1 = '/api/calib/v1/sessions';
export const V2E = '/api/calib/v2/events';
export const V2D = '/api/calib/v2/diagnostics';
export const V2T = '/api/calib/v2/traces';
export const HEALTH = '/api/calib/health';

/** Tabella [etichetta, corpo] -> un POST per riga. */
export async function table(c, target, rows, opts = {}) {
  for (const [label, body, extra] of rows) {
    await c.post(label, target, body, { ...opts, ...(extra ?? {}) });
  }
}
