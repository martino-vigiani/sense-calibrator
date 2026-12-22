// Il grafo dei moduli della pagina, senza browser: js/app.js e js/app/* sono
// i "moduli di pagina" (toccano il DOM e hanno stato), tutto il resto di js/ è
// logica pura. Serve all'harness (li esegue in un contesto vm, da capo a ogni
// loadApp) e ai test che leggono il sorgente.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const ENTRY = 'js/app.js';
export const isPageModule = file => file === ENTRY || file.startsWith('js/app/');
export const readRepo = file => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

const IMPORT = /^import\s*\{([^}]*)\}\s*from\s*'([^']+)';/gm;
const DECLARATION = /^(export )?(?:async )?(function|const|let|class) ([\w$]+)/gm;

const splitNames = names => names.split(',').map(n => n.trim()).filter(Boolean).map(n => {
  const [imported, local = imported] = n.split(/\s+as\s+/);
  return { imported, local };
});

// { file, source, imports: [{ from, names }], declared: Map nome → 'let'|…, exported: Set }
export function parseModule(file) {
  const source = readRepo(file);
  const imports = [...source.matchAll(IMPORT)].map(m => ({
    from: path.posix.join(path.posix.dirname(file), m[2]), names: splitNames(m[1]),
  }));
  // Un import scritto in un'altra forma sfuggirebbe a questo lettore.
  const all = source.match(/^import\b/gm)?.length ?? 0;
  if (all !== imports.length) throw new Error(`${file}: only "import { … } from '…';" is supported`);
  const declared = new Map();
  const exported = new Set();
  for (const [, exp, kind, name] of source.matchAll(DECLARATION)) {
    declared.set(name, kind);
    if (exp) exported.add(name);
  }
  return { file, source, imports, declared, exported };
}

// Tutti i moduli raggiunti da js/app.js, nell'ordine in cui un browser li
// valuta (prima le dipendenze). Un ciclo è un errore: vedi docs/ARCHITECTURE.md.
export function moduleGraph(entry = ENTRY) {
  const modules = new Map();
  const visit = (file, trail) => {
    if (trail.includes(file)) throw new Error(`import cycle: ${[...trail.slice(trail.indexOf(file)), file].join(' → ')}`);
    if (modules.has(file)) return;
    const mod = parseModule(file);
    for (const { from } of mod.imports) visit(from, [...trail, file]);
    modules.set(file, mod);
  };
  visit(entry, []);
  return modules;
}

export const importHost = file => import(pathToFileURL(path.join(REPO_ROOT, file)).href);

// Il testo di tutti i moduli di pagina, per i test che cercano una regola nel
// sorgente senza dire in quale modulo sta.
export const pageSource = () => [...moduleGraph().values()].filter(m => isPageModule(m.file)).map(m => m.source).join('\n');

// Un modulo di pagina come funzione. Le esportazioni `let` sono binding vivi:
// arrivano da `__live` (soli getter), quindi chi le importa le legge aggiornate
// e, come in un browser, se prova ad assegnarle lancia. Il resto si destruttura.
export function compileSource(mod, graph) {
  const live = [];
  const body = mod.source
    .replace(IMPORT, (_, names, spec) => {
      const from = path.posix.join(path.posix.dirname(mod.file), spec);
      const target = graph.get(from);
      const fixed = [];
      for (const n of splitNames(names)) {
        if (isPageModule(from) && !target.exported.has(n.imported)) throw new Error(`${mod.file}: ${from} does not export ${n.imported}`);
        if (isPageModule(from) && target.declared.get(n.imported) === 'let') live.push({ from, ...n });
        else fixed.push(`${n.imported}: ${n.local}`);
      }
      // Stesse righe del sorgente: gli stack restano leggibili.
      return `const { ${fixed.join(', ')} } = __modules[${JSON.stringify(from)}];${'\n'.repeat(_.split('\n').length - 1)}`;
    })
    .replace(DECLARATION, line => line.replace(/^export /, ''));
  const getters = [...mod.exported].map(name => `get ${name}() { return ${name}; }`).join(', ');
  const code = `(function (__modules, __live) { with (__live) { return (function () { 'use strict'; ${body}
return { exports: { ${getters} }, peek: __code => eval(__code), poke: (__name, __value) => eval(__name + ' = __value') };
})(); } })`;
  return { code, live };
}
