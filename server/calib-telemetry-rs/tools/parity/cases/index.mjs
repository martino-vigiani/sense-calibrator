// Catalogo dei casi: l'ordine dentro un profilo e' l'ordine di esecuzione.
import { cases as v1 } from './v1.mjs';
import { cases as http } from './http.mjs';
import { cases as v2 } from './v2.mjs';
import { cases as diag } from './diag.mjs';
import { cases as quota } from './quota.mjs';
import { cases as xff } from './xff.mjs';
import { cases as general } from './general.mjs';
import { cases as files } from './files.mjs';
import { cases as traces } from './traces.mjs';

export async function buildCatalog() {
  const t = await traces();
  const all = [...v1(), ...http(), ...v2(), ...diag(), ...quota(), ...xff(), ...general(), ...files(), ...t];
  const seen = new Set();
  for (const c of all) {
    if (seen.has(c.id)) throw new Error(`id duplicato: ${c.id}`);
    seen.add(c.id);
  }
  return all;
}
