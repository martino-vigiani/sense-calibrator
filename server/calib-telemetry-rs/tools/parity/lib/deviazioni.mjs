// Deviazioni volute del Rust da Node, documentate in ../../DEVIAZIONI.md.
// Con --rust i passi elencati qui NON vengono eseguiti (ne' su A ne' su B,
// cosi' lo stato del server resta lo stesso per i passi successivi) e
// compaiono nel riepilogo come "deviazioni note". Node contro Node li esegue
// tutti. Ogni voce: caso (regex sull'id), passo (regex sull'etichetta),
// motivo breve con il paragrafo di DEVIAZIONI.md.

export const DEVIAZIONI = [
  { caso: /^traces\/dimensione$/, passo: /^dichiarati 5 GB/, motivo: 'Node risponde subito, il Rust dopo aver scartato il corpo per al massimo 30 s (DEVIAZIONI.md, "Body scartato con un tetto")' },
  { caso: /^http\/[^/]+\/content-type-charset-esotici$/, passo: /^utf-7/, motivo: 'charset utf-7: 415 invece della decodifica (DEVIAZIONI.md, "Charset utf-7")' },
  { caso: /^http\/[^/]+\/content-encoding-esotici$/, passo: /^br /, motivo: 'Content-Encoding br: 415 invece della decompressione Brotli (DEVIAZIONI.md, "Brotli")' },
  {
    caso: /^http\/[^/]+\/framing-parser$/,
    passo: /^(Content-Length( piu' grande| piu' piccolo|: | con | enorme| doppio| "n, n"| e Transfer-Encoding)|chunk con dimensione non valida|chunked senza chunk finale|riga di richiesta con LF|100 header|2000 header)/,
    motivo: 'parser HTTP di hyper invece di llhttp (DEVIAZIONI.md, "Richieste malformate")',
  },
  {
    caso: /^general\/404-(api|html)$/,
    passo: /(<|>|"|\^|`|fragment|grezz|query ignorata|circonflesso|maggiore)/,
    motivo: 'request-target: hyper rifiuta < > " ^ ` e toglie #fragment; i 400 del parser hanno content-length: 0 (DEVIAZIONI.md, "Richieste malformate")',
  },
];

export function deviazione(caseId, label) {
  return DEVIAZIONI.find((d) => d.caso.test(caseId) && d.passo.test(label)) ?? null;
}
