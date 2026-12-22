// Orologio del banco: stesse regole di VClock, ma la coda dei microtask si
// svuota con process.nextTick invece di setImmediate. nextTick gira solo a
// microtask esauriti, quindi l'ordine è lo stesso e un evento costa molto meno
// (una visita intera sono decine di migliaia di report). Ogni `YIELD` eventi si
// passa comunque dal loop di Node.
//
// crypto.subtle.digest è asincrono sul serio (thread pool): risolveva dopo un
// numero di eventi virtuali che dipendeva dal carico del Mac. Qui diventa un
// hash sincrono con lo stesso risultato, e i byte casuali vengono da un seme:
// a parità di seme la visita è identica byte per byte.
import { createHash, webcrypto } from 'node:crypto';
import { VClock } from '../vclock.mjs';
import { rng } from '../fake-dualsense.mjs';

const YIELD = 4000;
const tick = () => new Promise(resolve => process.nextTick(resolve));
const loop = () => new Promise(resolve => setImmediate(resolve));

export class BenchClock extends VClock {
  async run(promise) {
    let done = false, val, err;
    promise.then(v => { done = true; val = v; }, e => { done = true; err = e ?? new Error('rejected'); });
    await tick();
    let n = 0;
    while (!done) {
      const ev = this.pop();
      if (!ev) throw new Error('deadlock: no timers and promise pending');
      if (!ev.live) continue;
      this.ids.delete(ev.id);
      this.t = ev.at;
      ev.fn();
      await (++n % YIELD ? tick() : loop());
    }
    if (err) throw err;
    return val;
  }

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
  if (webcrypto.subtle.__bench) return;
  Object.defineProperty(webcrypto.subtle, '__bench', { value: true });
  Object.defineProperty(webcrypto.subtle, 'digest', {
    configurable: true,
    value: async (algorithm, data) => {
      const name = String(algorithm?.name ?? algorithm).replace('-', '').toLowerCase();
      const bytes = ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
      const out = createHash(name).update(bytes).digest();
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    },
  });
  Object.defineProperty(webcrypto, 'getRandomValues', {
    configurable: true,
    value: array => {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(seeded() * 256);
      return array;
    },
  });
}
