// X-Forwarded-For -> chiave del rate limit (Express trust proxy = loopback, piu' Cloudflare subito dopo nginx: proxy-addr + ipaddr.js 1.9.1).
// Per ogni variante si esaurisce il bucket v1 (10 richieste) con un valore e si prova con altri
// per capire quali condividono la chiave. Le chiavi fisse (127.0.0.1, ::1...) richiedono un riavvio.
import { def, V1 } from './util.mjs';
import { validSession } from '../lib/payloads.mjs';

const body = JSON.stringify(validSession());

export function cases() {
  const out = [];
  const variants = [];
  // v(id, desc, headerLines, probes, { fixed })  -- headerLines: array di valori (uno per riga di header)
  const v = (id, desc, lines, probes, opts = {}) => variants.push({ id, desc, lines, probes, ...opts });
  const U = (k) => ({ a: `10.77.${k}.1`, b: `10.77.${k}.2`, c: `10.77.${k}.3`, g: `garbage-${k}`, G: `Garbage-${k}` });
  let k = 0;
  const next = () => ++k;

  { const n = next(); const { a, b } = U(n); v('singolo', 'un solo IP', [a], [['stesso IP', [a]], ['IP diverso', [b]]]); }
  { const n = next(); const { a, b } = U(n); v('due-hop', 'a, b: vale l\'ultimo non fidato (b)', [`${a}, ${b}`], [['solo b', [b]], ['solo a', [a]], ['b, a (ordine inverso: vale a)', [`${b}, ${a}`]], ['x, b', [`10.99.${n}.9, ${b}`]]]); }
  { const n = next(); const { a, b } = U(n); v('tre-hop', 'a, b, c', [`${a}, ${b}, 10.77.${n}.3`], [['solo c', [`10.77.${n}.3`]], ['solo b', [b]], ['solo a', [a]]]); }
  { const n = next(); const { a, b } = U(n); v('spazi', 'spazi attorno e dentro', [`   ${a}  ,    ${b}   `], [['solo b', [b]], ['b con spazi', [`  ${b}  `]]]); }
  { const n = next(); const { a, b } = U(n); v('tab', 'tab fra gli elementi', [`${a},\t${b}\t`], [['solo b', [b]]]); }
  { const n = next(); const { a, b } = U(n); v('voce-vuota-in-mezzo', 'a,,b', [`${a},,${b}`], [['solo b', [b]], ['solo a', [a]]]); }
  { const n = next(); const { a, b } = U(n); v('voce-vuota-in-coda', 'a, (virgola finale)', [`${a},`], [['solo a', [a]], ['a, , (due vuote)', [`${a}, ,`]], ['chiave vuota', ['']]]); }
  { const n = next(); const { a } = U(n); v('voce-vuota-in-testa', ',a', [`,${a}`], [['solo a', [a]]]); }
  { const n = next(); const { a, b } = U(n); v('loopback-poi-ip', '127.0.0.1, a: l\'ultimo e\' a', [`127.0.0.1, ${a}`], [['solo a', [a]], ['127.0.0.1, 127.0.0.1, a', [`127.0.0.1, 127.0.0.1, ${a}`]]]); }
  { const n = next(); const { a } = U(n); v('ip-poi-loopback', 'a, 127.0.0.5: il loopback finale e\' fidato, vale a', [`${a}, 127.0.0.5`], [['solo a', [a]], ['a, ::1', [`${a}, ::1`]], ['a, ::ffff:127.0.0.1', [`${a}, ::ffff:127.0.0.1`]], ['a, 127.1', [`${a}, 127.1`]]]); }
  { const n = next(); const { a, b } = U(n); v('privato-non-fidato', 'a privato, b privato: solo il loopback e\' fidato', [`192.168.${n}.1, 172.16.${n}.2`], [['solo 172.16', [`172.16.${n}.2`]], ['solo 192.168', [`192.168.${n}.1`]]]); }
  { const n = next(); v('loopback-solo', '127.0.0.1: tutti fidati, chiave 127.0.0.1', ['127.0.0.1'], [['nessun X-Forwarded-For', null], ['127.0.0.5', ['127.0.0.5']], ['::1', ['::1']], ['::ffff:127.0.0.1', ['::ffff:127.0.0.1']], ['127.0.0.1 con spazi', ['  127.0.0.1  ']]], { fixed: true }); }
  { const n = next(); v('ipv6-loopback', '::1', ['::1'], [['127.0.0.1', ['127.0.0.1']], ['::1 di nuovo', ['::1']], ['0:0:0:0:0:0:0:1', ['0:0:0:0:0:0:0:1']], ['[::1]', ['[::1]']]], { fixed: true }); }
  { const n = next(); v('ipv4-mapped-loopback', '::ffff:127.0.0.1', ['::ffff:127.0.0.1'], [['127.0.0.1', ['127.0.0.1']], ['::ffff:7f00:1', ['::ffff:7f00:1']], ['::FFFF:127.0.0.1 maiuscolo', ['::FFFF:127.0.0.1']]], { fixed: true }); }
  { const n = next(); v('loopback-multiplo', '127.0.0.1, 127.0.0.2: tutti fidati, vale il primo', ['127.0.0.1, 127.0.0.2'], [['solo 127.0.0.2', ['127.0.0.2']], ['solo 127.0.0.1', ['127.0.0.1']], ['127.0.0.2, 127.0.0.1', ['127.0.0.2, 127.0.0.1']]], { fixed: true }); }
  { const n = next(); v('decimale-2130706433', '2130706433 (127.0.0.1 in forma decimale)', ['2130706433'], [['127.0.0.1', ['127.0.0.1']], ['nessun header', null]], { fixed: true }); }
  { const n = next(); v('esadecimale', '0x7f.0.0.1', ['0x7f.0.0.1'], [['127.0.0.1', ['127.0.0.1']], ['nessun header', null]], { fixed: true }); }
  { const n = next(); v('ottale', '0177.0.0.1', ['0177.0.0.1'], [['127.0.0.1', ['127.0.0.1']], ['nessun header', null]], { fixed: true }); }
  { const n = next(); v('abbreviato-127.1', '127.1', ['127.1'], [['127.0.0.1', ['127.0.0.1']], ['nessun header', null]], { fixed: true }); }
  { const n = next(); v('abbreviato-127.0.1', '127.0.1', ['127.0.1'], [['127.0.0.1', ['127.0.0.1']]], { fixed: true }); }
  { const n = next(); v('ipv4-zeri-iniziali', '127.000.000.001', ['127.000.000.001'], [['127.0.0.1', ['127.0.0.1']], ['nessun header', null]], { fixed: true }); }
  { const n = next(); const { g, G } = U(n); v('testo', 'testo che non e\' un IP: vale com\'e\'', [g], [['stesso testo', [g]], ['maiuscole', [G]]]); }
  { const n = next(); const { a, g } = U(n); v('testo-poi-ip', `testo, a: vale a`, [`${g}, ${a}`], [['solo a', [a]], ['solo testo', [g]]]); }
  { const n = next(); const { a, g } = U(n); v('ip-poi-testo', 'a, testo: vale il testo (non fidato)', [`${a}, ${g}`], [['solo testo', [g]], ['solo a', [a]]]); }
  { const n = next(); const { a } = U(n); v('ripetuto-due-volte', 'header ripetuto: a poi b su due righe', [`10.77.${n}.1`, `10.77.${n}.2`], [['b da solo', [`10.77.${n}.2`]], ['a da solo', [`10.77.${n}.1`]], ['"a, b" su una riga', [`10.77.${n}.1, 10.77.${n}.2`]]]); }
  { const n = next(); const { a } = U(n); v('ripetuto-loopback', 'header ripetuto: 127.0.0.1 poi a', ['127.0.0.1', `10.77.${n}.1`], [['a da solo', [`10.77.${n}.1`]]]); }
  { const n = next(); const { a } = U(n); v('ripetuto-tre', 'header ripetuto 3 volte', [`10.77.${n}.1`, `10.77.${n}.2`, `10.77.${n}.3`], [['solo 3', [`10.77.${n}.3`]], ['solo 2', [`10.77.${n}.2`]]]); }
  { const n = next(); v('ipv6-non-loopback', 'IPv6 globale', [`2001:db8::${n}`], [['maiuscole', [`2001:DB8::${n}`]], ['forma estesa', [`2001:0db8:0000:0000:0000:0000:0000:${n.toString(16).padStart(4, '0')}`]], ['stesso', [`2001:db8::${n}`]]]); }
  { const n = next(); v('ipv6-stessa-rete', 'un IPv6 vale per il suo /64', [`2001:db8:5:${n}::1`], [['stesso /64', [`2001:db8:5:${n}:ffff::2`]], ['altro /64', [`2001:db8:6:${n}::1`]]]); }
  { const n = next(); v('ipv4-mapped-pubblico', '::ffff:a.b.c.d', [`::ffff:10.77.${n}.1`], [['IPv4 semplice', [`10.77.${n}.1`]], ['stesso', [`::ffff:10.77.${n}.1`]]]); }
  { const n = next(); v('con-porta', 'a:porta (non e\' un IP)', [`10.77.${n}.1:5000`], [['senza porta', [`10.77.${n}.1`]], ['stesso', [`10.77.${n}.1:5000`]]]); }
  { const n = next(); v('ipv6-con-parentesi', '[ipv6]:porta', [`[2001:db8::${n}]:443`], [['senza parentesi', [`2001:db8::${n}`]]]); }
  { const n = next(); v('zone-ipv6', 'IPv6 con zone id', [`fe80::${n}%eth0`], [['senza zone', [`fe80::${n}`]]]); }
  { const n = next(); v('unknown', '"unknown" (RFC 7239)', ['unknown'], [['stesso', ['unknown']], ['Unknown', ['Unknown']]], { fixed: true }); }
  { const n = next(); v('lunghissimo', 'valore di 6000 caratteri', [`g${n}-${'x'.repeat(6000)}`], [['stesso', [`g${n}-${'x'.repeat(6000)}`]], ['uno diverso in coda', [`g${n}-${'x'.repeat(5999)}y`]]]); }
  { const n = next(); const { a } = U(n); v('molti-hop', '30 hop, l\'ultimo non fidato vince', [Array.from({ length: 30 }, (_, i) => `10.88.${n}.${i + 1}`).join(', ')], [['solo l\'ultimo', [`10.88.${n}.30`]], ['solo il primo', [`10.88.${n}.1`]]]); }
  { const n = next(); const { a } = U(n); v('loopback-in-fila', '30 loopback e poi a', [`${Array.from({ length: 30 }, () => '127.0.0.1').join(', ')}, ${a}`], [['solo a', [a]]]); }
  { const n = next(); const { a } = U(n); v('nome-header-minuscolo', 'x-forwarded-for in minuscolo', null, [['con nome canonico', [`10.77.${n}.1`]]], { lowercaseName: `10.77.${n}.1` }); }
  { const n = next(); v('non-ascii', 'valore con byte >= 0x80 (UTF-8 grezzo): Node lo legge come latin1', [Buffer.from(`caff\u00e8-${n}`, 'utf8')], [['stesso (UTF-8)', [Buffer.from(`caff\u00e8-${n}`, 'utf8')]], ['latin1 singolo byte E8', [Buffer.from([...Buffer.from(`caff`), 0xe8, ...Buffer.from(`-${n}`)])]], ['ASCII', [`caff-${n}`]]]); }
  { const n = next(); v('header-vuoto', 'X-Forwarded-For vuoto: come se non ci fosse', [''], [['nessun header', null], ['solo spazi', ['   ']]], { fixed: true }); }
  { const n = next(); v('nessun-xff', 'nessun X-Forwarded-For: chiave 127.0.0.1', null, [['127.0.0.1 esplicito', ['127.0.0.1']], ['Forwarded: for=1.2.3.4 ignorato', 'FORWARDED'], ['X-Real-IP ignorato', 'REALIP']], { fixed: true }); }
  { const n = next(); const { a, b } = U(n); v('dietro-cloudflare', 'a, nodo Cloudflare: vale a', [`${a}, 172.71.${n}.1`], [['solo a', [a]], ['a da un altro nodo', [`${a}, 162.158.${n}.1`]], ['a da un nodo IPv6', [`${a}, 2400:cb00:${n}::1`]], ['a da ::ffff:nodo', [`${a}, ::ffff:104.16.${n}.1`]], ['b dallo stesso nodo', [`${b}, 172.71.${n}.1`]], ['x scritto dal client, a, nodo', [`${b}, ${a}, 172.71.${n}.1`]]]); }
  { const n = next(); const { a } = U(n); v('cloudflare-solo-un-passo', 'a, nodo, nodo: vale il primo nodo da sinistra dopo a', [`${a}, 104.17.${n}.1, 172.71.${n}.1`], [['solo a', [a]], ['il nodo interno da solo', [`104.17.${n}.1`]], ['fuori dalle reti', [`${a}, 172.72.${n}.1`]]]); }
  { const n = next(); const { a, b } = U(n); v('altri-header-ignorati', 'X-Real-IP, Forwarded, X-Client-IP, CF-Connecting-IP non contano', [a], [['con X-Real-IP diverso', 'REALIP-A'], ['con CF-Connecting-IP diverso', 'CF-A'], ['con Forwarded diverso', 'FORWARDED-A']]); }

  for (const x of variants) {
    out.push(def(`xff/${x.id}`, 'xff', `${x.desc} -- esaurisce il bucket e prova valori affini`, async (c) => {
      if (x.fixed) await c.reboot({ label: 'riavvio (azzera i bucket)' });
      const H = [['Content-Type', 'application/json']];
      const spec = (lines) => {
        if (lines === 'FORWARDED') return { method: 'POST', target: V1, body, headers: [...H, ['Forwarded', 'for=1.2.3.4']], ip: null };
        if (lines === 'REALIP') return { method: 'POST', target: V1, body, headers: [...H, ['X-Real-IP', '9.9.9.9']], ip: null };
        if (lines === 'REALIP-A') return { method: 'POST', target: V1, body, headers: [...H, ['X-Real-IP', '9.9.9.9']], xff: x.lines };
        if (lines === 'CF-A') return { method: 'POST', target: V1, body, headers: [...H, ['CF-Connecting-IP', '9.9.9.9'], ['X-Client-IP', '8.8.8.8']], xff: x.lines };
        if (lines === 'FORWARDED-A') return { method: 'POST', target: V1, body, headers: [...H, ['Forwarded', 'for=7.7.7.7']], xff: x.lines };
        if (lines === null) return { method: 'POST', target: V1, body, headers: H, ip: null };
        return { method: 'POST', target: V1, body, headers: H, xff: lines };
      };
      let first;
      if (x.lowercaseName) first = { method: 'POST', target: V1, body, headers: [...H, ['x-forwarded-for', x.lowercaseName]], ip: null };
      else first = spec(x.lines);
      // 10 richieste con la variante, riassunte in un solo passo; l'undicesima e' un passo completo
      const rows = [];
      for (let i = 0; i < 10; i++) {
        const view = await c.probe(first);
        rows.push(`${view.status ?? view.noResponse} ${(view.headers?.ratelimit?.[0] ?? '-').replace(/;t=\d+/, ';t=#')}`);
      }
      c.note('10 richieste con la variante (status e RateLimit)', rows);
      await c.req('11a con la variante', first);
      for (const [label, lines] of x.probes) {
        await c.req(`sonda: ${label}`, spec(lines));
      }
    }, { severity: ['decimale-2130706433', 'esadecimale', 'ottale', 'abbreviato-127.1', 'abbreviato-127.0.1', 'ipv4-zeri-iniziali', 'non-ascii', 'zone-ipv6', 'lunghissimo', 'molti-hop', 'loopback-in-fila'].includes(x.id) ? 'bassa' : 'alta' }));
  }
  return out;
}
