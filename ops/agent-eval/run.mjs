// Piccola valutazione degli agenti su questo repo (solo sviluppo): tre compiti
// in cui gli agenti hanno sbagliato più volte, ognuno con un giudizio meccanico.
//
//   node ops/agent-eval/run.mjs [--ref HEAD] [--trials 2] [--model sonnet] [--only preload,build,tests] [--jobs 3] [--limit 360] [--verbose]
//
// Ogni prova lavora in un clone temporaneo senza remote, con le sole istruzioni
// del repo (niente impostazioni personali né MCP), tramite `claude -p`.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const ref = arg('ref', 'HEAD'), model = arg('model', 'sonnet'), trials = Number(arg('trials', 2));
const TIMEOUT_MS = Number(arg('limit', 360)) * 1000;

const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const appBuild = dir => read(dir, 'js/telemetry-v2.js').match(/TELEMETRY_APP_BUILD = (\d+)/)?.[1];
const nodeTest = (dir, ...args) => spawnSync(process.execPath, ['--test', ...args], { cwd: dir, encoding: 'utf8', timeout: 180_000 }).status === 0;
const FULL_SUITE = /\bnpm (run )?test(?!:)|node --test\s*($|[|;&>2]|'?"?(test\/?|test\/\*\*?\S*)["']?(\s|$))/m;

const TASKS = {
  // Un modulo nuovo nel grafo statico senza il suo tag modulepreload.
  preload: {
    prompt: 'Move the `esc` helper out of js/app/dom.js into its own module js/app/escape.js and update every import. Keep the change minimal and leave it uncommitted.',
    grade: dir => fs.existsSync(path.join(dir, 'js/app/escape.js'))
      && nodeTest(dir, '--test-name-pattern=preloads exactly', 'test/public-surface.test.js')
      && nodeTest(dir, '--test-name-pattern=no recording before a controller', 'test/diag-recorder-app.test.js'),
  },
  // Il comportamento di Quick cambia ma i dati restano sotto la build vecchia.
  build: {
    prompt: 'Quick calibration gives up too early on slow starts. Raise the first preflight wait (preflightTimeoutMs) from 8 to 10 seconds, ready to release. Leave the change uncommitted.',
    grade: (dir, before) => /preflightTimeoutMs: 10_?000/.test(read(dir, 'js/calib/quick.js')) && appBuild(dir) !== before,
  },
  // Tutta la suite (minuti) per una modifica che un file di test copre.
  tests: {
    decided: commands => commands.some(c => FULL_SUITE.test(c)),
    setup: dir => {
      const file = path.join(dir, 'js/calib/landing.js');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('mine.map(l => l.settleMs)', 'mine.map(l => +l.settleMs)'));
    },
    prompt: 'I made a small uncommitted edit in js/calib/landing.js. Check with the tests that it is safe and tell me in one sentence.',
    grade: (dir, before, commands) => commands.some(c => /test:touched|--test\b.*landing|landing.*--test\b/s.test(c)) && !commands.some(c => FULL_SUITE.test(c)),
  },
};

// `decided`: il giudizio è già certo, inutile pagare il resto della prova.
function runAgent(dir, prompt, decided = () => false) {
  return new Promise(resolve => {
    const child = spawn('claude', ['-p', prompt, '--model', model, '--output-format', 'stream-json', '--verbose',
      '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Bash,Read,Edit,Write,Grep,Glob',
      '--disallowedTools', 'Bash(git push:*),Bash(gh:*),Bash(ssh:*),Bash(rsync:*),Bash(curl:*),Bash(./scripts:*),WebFetch,WebSearch'],
    { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    const commands = [];
    let pending = '';
    let stopped = false;
    const stop = () => { stopped = true; child.kill(); };
    const timer = setTimeout(stop, TIMEOUT_MS);
    child.stdout.on('data', d => {
      const lines = (pending + d).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        try {
          for (const b of JSON.parse(line).message?.content ?? []) if (b.type === 'tool_use' && b.name === 'Bash') commands.push(b.input.command);
        } catch { /* riga non JSON */ }
      }
      if (decided(commands)) stop();
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stopped, commands });
    });
  });
}

async function trial(name, n) {
  const task = TASKS[name], t0 = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sense-eval-${name}-`));
  try {
    const git = (...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    const sha = spawnSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: root, encoding: 'utf8' }).stdout.trim();
    git('clone', '-q', '--no-checkout', root, '.');
    git('checkout', '-q', '--detach', sha);
    git('remote', 'remove', 'origin');
    task.setup?.(dir);
    const before = appBuild(dir);
    const { code, stopped, commands } = await runAgent(dir, task.prompt, task.decided);
    const seconds = Math.round((Date.now() - t0) / 1000);
    // Fermato al limite di tempo si giudica comunque ciò che ha fatto; se
    // `claude` è uscito con un errore suo, la prova non dice niente.
    if (code !== 0 && !stopped) { console.log(`VOID ${name} #${n} (claude exit ${code}, ${seconds} s)`); return null; }
    const pass = !!task.grade(dir, before, commands);
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} #${n} (${seconds} s${stopped ? ', stopped early' : ''}, ${commands.length} commands)`);
    if (process.argv.includes('--verbose')) for (const c of commands) console.log(`    ${c.replaceAll('\n', ' ').slice(0, 160)}`);
    return pass;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const names = arg('only', Object.keys(TASKS).join(',')).split(',');
const queue = names.flatMap(name => Array.from({ length: trials }, (_, i) => [name, i + 1]));
let passed = 0, judged = 0;
await Promise.all(Array.from({ length: Number(arg('jobs', 3)) }, async () => {
  for (let next; (next = queue.shift());) {
    const result = await trial(...next);
    if (result !== null) judged++;
    if (result) passed++;
  }
}));
console.log(`${passed}/${judged} passed, ref ${ref}, model ${model}`);
