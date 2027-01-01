#!/usr/bin/env node
// Tracce grezze, da riga di comando. Locale: legge le copie scaricate con
// scripts/pull-telemetry.sh (data/, gitignored) e stampa solo conteggi.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { VERDICTS, exportTraces, lossCheck, readEvents, readRange, summarize } from './traces-reader.mjs';

const DEFAULTS = { input: 'data/traces', events: 'data/telemetry/events-v2.jsonl', minimumCohort: 30 };

const USAGE = `Usage: node ops/calib-telemetry/traces-report-cli.mjs [options]

Reads the daily files of raw traces, skips damaged records, rejoins the parts,
removes repeated parts, and prints counts by kind and outcome. Then compares
v2 events with traces, to see whether failed runs lose more traces.

Options:
  --input DIR             folder with YYYY-MM-DD.sctp files (default: ${DEFAULTS.input})
  --events PATH           v2 events JSONL (default: ${DEFAULTS.events})
  --since, --until DAY    only traces started, and events received, on these days
                          (YYYY-MM-DD; the files next to them are read too)
  --minimum-cohort COUNT  smallest group of runs to compare (default: ${DEFAULTS.minimumCohort})
  --export DIR            also write the decoded traces to a new or empty folder
  --json                  print JSON
  --help                  show this help
`;

export function parseArgs(argv) {
  const options = { ...DEFAULTS };
  const names = { '--input': 'input', '--events': 'events', '--since': 'since', '--until': 'until', '--minimum-cohort': 'minimumCohort', '--export': 'export' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--json' || flag === '--help') { options[flag.slice(2)] = true; continue; }
    if (!names[flag]) throw new Error(`Unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    options[names[flag]] = value;
  }
  for (const k of ['since', 'until']) {
    if (options[k] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(options[k])) throw new Error(`--${k} must be YYYY-MM-DD`);
  }
  options.minimumCohort = Number(options.minimumCohort);
  if (!Number.isInteger(options.minimumCohort) || options.minimumCohort < 2) throw new Error('--minimum-cohort must be an integer of at least 2');
  return options;
}

const percent = x => (x === null ? '-' : `${(100 * x).toFixed(1)}%`);

export function format({ summary: { input, total, end, kinds }, loss }) {
  const lines = [
    `${input.days} file(s) read, ${input.records} records, ${(input.bytes / 1e6).toFixed(1)} MB`,
    `skipped: ${input.damaged} damaged stretches (${input.damagedBytes} bytes), ${input.invalid} invalid parts, ${input.repeatedParts} repeated parts, ${input.conflictingParts} conflicting parts`,
    `${total.traces} traces from ${total.visits} visits, ${total.reports} reports (${total.sharedReports} shared with an earlier trace)`,
    `incomplete traces: ${total.incompleteTraces} (${total.missingParts} parts missing); gaps in trace numbers: ${total.traceNumberGaps}; capped: ${total.capped}`,
    `ended: ${Object.entries(end).sort().map(([k, n]) => `${k} ${n}`).join(', ') || '-'}`,
    '',
    'kind    outcome                        traces  incomplete    reports     shared',
  ];
  for (const [kind, rows] of Object.entries(kinds).sort()) {
    for (const [outcome, r] of Object.entries(rows).sort((a, b) => b[1].traces - a[1].traces)) {
      lines.push(`${kind.padEnd(7)} ${outcome.padEnd(28)} ${String(r.traces).padStart(8)} ${String(r.incomplete).padStart(11)} ${String(r.reports).padStart(10)} ${String(r.sharedReports).padStart(10)}`);
    }
  }
  if (!loss) return [...lines, '', 'No events file: events were not compared with traces.'].join('\n');
  lines.push('', 'Events against traces', 'kind    outcome                          runs    complete incomplete    missing       lost    pending');
  for (const [kind, rows] of Object.entries(loss.byOutcome).sort()) {
    for (const [outcome, r] of Object.entries(rows).sort((a, b) => b[1].runs - a[1].runs)) {
      lines.push(`${kind.padEnd(7)} ${outcome.padEnd(28)} ${String(r.runs).padStart(8)} ${String(r.complete).padStart(11)} ${String(r.incomplete).padStart(10)} ${String(r.missing).padStart(10)} ${percent(r.runs ? (r.incomplete + r.missing) / r.runs : null).padStart(10)} ${String(r.pending).padStart(10)}`);
    }
  }
  lines.push(
    `runs from visits without any trace: ${loss.fromVisitsWithoutTraces} of ${loss.runs}; traces without an event: ${loss.tracesWithoutEvent}; traces whose event is not in the file: ${loss.tracesWhoseEventIsNotInTheFile}`,
    ...(loss.pending ? [`pending: ${loss.pending} runs of the last day downloaded; their traces may still be on the way, so they are left out of the comparison`] : []),
    `lost: successful ${percent(loss.success.lostShare)} of ${loss.success.runs}, failed ${percent(loss.failure.lostShare)} of ${loss.failure.runs}${loss.interval95 ? `; difference ${percent(loss.difference)} (95% ${percent(loss.interval95[0])} to ${percent(loss.interval95[1])})` : ''}`,
    VERDICTS[loss.verdict],
  );
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) { process.stdout.write(USAGE); return; }
  const index = readRange(options.input, options);
  const summary = summarize(index);
  let loss = null;
  if (existsSync(options.events)) {
    const events = readEvents(readFileSync(options.events, 'utf8'));
    loss = { ...lossCheck(index.all, events, { ...options, lastDay: index.lastDay }), invalidEvents: events.invalid };
  }
  if (options.export) exportTraces(index.traces, options.export);
  process.stdout.write(`${options.json ? JSON.stringify({ summary, loss }, null, 2) : format({ summary, loss })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { runCli(); } catch (error) {
    process.stderr.write(`traces report: ${error.message}\n`);
    process.exitCode = 1;
  }
}
