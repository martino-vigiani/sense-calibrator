// I test che nominano i file toccati, invece di tutta la suite.
//
//   npm run test:touched              modifiche non committate
//   npm run test:touched -- main      tutto ciò che cambia rispetto a main
//
// Un file di test conta se è cambiato o se nomina un file cambiato. È una
// scelta per nome, non una prova di copertura: la suite intera resta alla CI.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr.trim());
  return run.stdout.split('\n').filter(Boolean);
};
const isTest = file => /\.test\.m?js$/.test(file) && !file.startsWith('server/');
const base = process.argv[2] ?? 'HEAD';
const changed = [...new Set([...git('diff', '--name-only', base), ...git('ls-files', '--others', '--exclude-standard')])];
const tests = [...git('ls-files'), ...changed].filter((f, i, all) => isTest(f) && all.indexOf(f) === i && fs.existsSync(path.join(root, f)));
const names = changed.filter(f => !isTest(f)).map(f => path.basename(f));
const picked = tests.filter(f => changed.includes(f)
  || names.some(name => fs.readFileSync(path.join(root, f), 'utf8').includes(name)));

console.log(`changed: ${changed.join(', ') || 'nothing'}`);
if (!picked.length) {
  console.log('no test names these files: run `npm test`, or push and let CI run it');
  process.exit(changed.length ? 1 : 0);
}
console.log(`${picked.length} of ${tests.length} test files: ${picked.join(', ')}`);
process.exit(spawnSync(process.execPath, ['--test', ...picked], { cwd: root, stdio: 'inherit' }).status ?? 1);
