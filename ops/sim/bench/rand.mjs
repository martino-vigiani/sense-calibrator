// Estrazioni usate dal banco, tutte su un generatore passato dal chiamante.
import { rng, gauss } from '../fake-dualsense.mjs';
export { rng, gauss };
export const uni = (r, [a, b]) => a + r() * (b - a);
export const logNormal = (r, median, sigma) => median * Math.exp(sigma * gauss(r));
export const logUni = (r, a, b) => Math.exp(Math.log(a) + r() * Math.log(b / a));
export const expo = (r, mean) => -Math.log(r() + 1e-12) * mean;
export const sign = r => (r() < 0.5 ? -1 : 1);
export function pick(r, weights) {
  const entries = Object.entries(weights);
  let u = r() * entries.reduce((s, [, w]) => s + w, 0);
  for (const [k, w] of entries) { u -= w; if (u < 0) return k; }
  return entries.at(-1)[0];
}
// t di Student a due dimensioni (stesso χ² sui due assi: code isotrope).
export function studentPair(r, nu) {
  let chi = 0;
  for (let k = 0; k < nu; k++) chi += gauss(r) ** 2;
  const f = Math.sqrt(nu / Math.max(chi, 1e-6));
  return [gauss(r) * f, gauss(r) * f];
}
// Semi indipendenti da (seed, indice, scopo).
export function subSeed(seed, index, tag) {
  let h = (seed * 0x9e3779b1) ^ (index * 0x85ebca6b);
  for (const c of tag) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return (h ^ (h >>> 13)) >>> 0;
}
