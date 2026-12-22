// Il modello di controller del banco (ops/sim/bench/device.mjs) sotto runQuick
// da solo, senza pagina: per confrontare varianti dell'algoritmo in fretta e su
// molte sessioni con errore di cattura per scheda, punto di arresto variabile,
// rumore e tempi dei report del banco. La mano della sessione resta quella
// dello scenario `normal`. Usa solo r2 e generatori propri: a parità di seme
// due varianti vedono lo stesso controller.
//   node ops/sim/run.mjs --population synthetic --scenario bench --n 1000
// Chi riposa oltre il 15% non passa la preflight: si estrae di nuovo, così il
// confronto è tra sessioni in cui l'algoritmo lavora.
import { drawController, equipBench, PCT } from '../bench/device.mjs';
import { BENCH_PARAMS } from '../bench/params.mjs';
import { subSeed } from '../bench/rand.mjs';

export default {
  base: 'normal',
  setup({ dev, r2, i, seed }) {
    let profile;
    do profile = drawController(r2, BENCH_PARAMS);
    while (profile.refuses || profile.sticks.some(s => Math.hypot(...s.rest) >= 14 * PCT));
    dev.sticks.forEach((s, k) => { s.rest = [...profile.sticks[k].rest]; s.center = [0, 0]; s.bias = { axis: 0, B: 0 }; });
    dev.fw.sf = 0;
    equipBench(dev, profile, { seed: subSeed(seed, i, 'bench'), P: BENCH_PARAMS });
    return { report: () => ({ benchBoard: profile.board }) };
  },
};
