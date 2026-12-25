// Orologio del banco: VClock senza limite di durata, più un orologio per pagina
// e byte casuali da un seme, così a parità di seme la visita è identica.
import { webcrypto } from 'node:crypto';
import { VClock } from '../vclock.mjs';
import { rng } from '../fake-dualsense.mjs';

export class BenchClock extends VClock {
  run(promise) { return super.run(promise, Infinity); }

  // Orologio di UNA pagina: un reload chiude la pagina vecchia, i cui timer nel
  // browser non esistono più. kill() li butta tutti.
  // L'harness realizza requestAnimationFrame con timer da 16 ms esatti: qui un
  // fotogramma dura `frameMs`. A 60 Hz un terzo del tempo andava nel disegno
  // dei quadranti su un canvas finto; la logica dell'app è tutta sui report.
  page({ frameMs = 100 } = {}) {
    const base = this;
    const own = new Set();
    let dead = false;
    return {
      now: base.now,
      setTimeout: (fn, ms, ...args) => {
        if (dead) return 0;
        const id = base.setTimeout(() => { own.delete(id); if (!dead) fn(...args); }, ms === 16 ? frameMs : ms);
        own.add(id);
        return id;
      },
      clearTimeout: id => { own.delete(id); base.clearTimeout(id); },
      run: promise => base.run(promise),
      kill() { dead = true; for (const id of own) base.clearTimeout(id); own.clear(); },
    };
  }
}

let seeded = null;
export function installDeterministicCrypto(seed) {
  seeded = rng(seed);
  if (webcrypto.__bench) return;
  Object.defineProperty(webcrypto, '__bench', { value: true });
  Object.defineProperty(webcrypto, 'getRandomValues', {
    configurable: true,
    value: array => {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(seeded() * 256);
      return array;
    },
  });
}
