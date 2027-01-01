// PM2 per calib-telemetry in Rust (binario statico, niente interprete).
// Lo copia scripts/deploy-telemetry-server.sh; il nome resta `calib-telemetry`,
// cosi' `pm2 ls` e i log (~/.pm2/logs/calib-telemetry-*.log) non cambiano. Stesse variabili di ../calib-telemetry/server.js,
// piu' HOST (solo loopback: davanti c'e' nginx, come il listen di server.js).

const path = require('path');

module.exports = {
  apps: [{
    name: 'calib-telemetry',
    script: path.join(__dirname, 'calib-telemetry-rs'),
    cwd: __dirname,
    interpreter: 'none',
    exec_mode: 'fork',
    // A riposo sta sotto i 5 MiB, ma un JSON annidato da 512 KB fa un picco
    // di ~120 MiB: 150M come Node, cosi' un client non provoca riavvii
    // (che azzererebbero i rate limit in memoria).
    max_memory_restart: '150M',
    env: {
      NODE_ENV: 'production',
      PORT: '3040',
      HOST: '127.0.0.1',
      DATA_PATH: '/var/lib/calib-telemetry/sessions.jsonl',
      DATA_V2_PATH: '/var/lib/calib-telemetry/events-v2.jsonl',
      DIAG_DIR: '/var/lib/calib-telemetry/diagnostics',
      TRACES_DIR: '/var/lib/calib-telemetry/traces',
    },
    merge_logs: true,
    time: true,
  }],
};
