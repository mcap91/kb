/**
 * The overseer's watch on the five-hour window, the running workers and the seats. It reports the
 * window, how fast it fills, when the launch stop arrives, each running worker with its heartbeat
 * age, and each seat transcript written in the last 30 minutes. Its last line says what to do next.
 *
 * Usage: npm run seat-watch -- [--wait <seconds>] [--until-reset] [--stop-at <pct>] [--dir <repo>]
 *   no flag        report now
 *   --wait         wait on the wall clock, then report; ends early when the window file reads
 *                  --stop-at or more (default 85)
 *   --until-reset  wait until the window resets, plus 120 s, then report
 * Run it from the kb checkout. Exit 0: reported. Exit 2: usage or read error.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { status } from '@kb/dispatch-core';

export interface Reading {
  /** Epoch seconds of the reading. */
  at: number;
  used: number;
  resetsAt: number | null;
}

export interface Outlook {
  ratePerMin: number | null;
  minsToStop: number | null;
  closeDown: boolean;
  why: string;
}

export const LAUNCH_STOP_PCT = 87;
export const CHECKPOINT_PCT = 90;
export const HEARTBEAT_SECONDS = 600;
const FRESH_SECONDS = 120;
const RESET_MARGIN_SECONDS = 120;
const SEAT_WINDOW_SECONDS = 1800;
const POLL_MS = 5000;

/** The newest earlier reading of the same window that is old enough to give a rate. */
export function earlier(log: Reading[], now: Reading): Reading | undefined {
  return [...log].reverse().find((r) => r.resetsAt !== null && now.resetsAt !== null
    && Math.abs(r.resetsAt - now.resetsAt) < 600 && now.at - r.at >= FRESH_SECONDS && now.used >= r.used);
}

/** Close down at the launch stop, or when the checkpoint arrives before the next wake. */
export function outlook(now: Reading, prev: Reading | undefined, nextWakeSeconds = HEARTBEAT_SECONDS): Outlook {
  const ratePerMin = prev ? (now.used - prev.used) / ((now.at - prev.at) / 60) : null;
  const minsToStop = ratePerMin ? Math.max(0, (LAUNCH_STOP_PCT - now.used) / ratePerMin) : null;
  if (now.used >= LAUNCH_STOP_PCT) return { ratePerMin, minsToStop, closeDown: true, why: `the window is at ${now.used} %` };
  if (ratePerMin !== null && now.used + ratePerMin * (nextWakeSeconds / 60) >= CHECKPOINT_PCT) {
    return { ratePerMin, minsToStop, closeDown: true, why: `at this rate ${CHECKPOINT_PCT} % arrives before the next wake` };
  }
  return { ratePerMin, minsToStop, closeDown: false, why: 'the window has room' };
}

type WindowRead = (Reading & { ageSeconds: number }) | { missing: string };

/** Parse the window file's text; a file with no five-hour figure is a gap, never an error. */
export function parseWindow(text: string, mtimeSeconds: number, nowSeconds: number): WindowRead {
  let five: { used_percentage?: unknown; resets_at?: unknown };
  try {
    five = JSON.parse(text)?.rate_limits?.five_hour ?? {};
  } catch {
    return { missing: 'the window file is not whole JSON (written at this moment?)' };
  }
  if (typeof five.used_percentage !== 'number') return { missing: 'the window file holds no rate_limits.five_hour.used_percentage' };
  return { at: mtimeSeconds, used: five.used_percentage, resetsAt: typeof five.resets_at === 'number' ? five.resets_at : null,
    ageSeconds: Math.max(0, nowSeconds - mtimeSeconds) };
}

function readWindow(file: string): WindowRead {
  if (!existsSync(file)) return { missing: `${file} does not exist` };
  return parseWindow(readFileSync(file, 'utf8'), Math.floor(statSync(file).mtimeMs / 1000), Math.floor(Date.now() / 1000));
}

function readLog(file: string): Reading[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Reading);
}

const clock = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const mins = (seconds: number): number => Math.round(seconds / 60);

/** Seat transcripts of sessions started in this repo, written in the last 30 minutes. */
function seatLines(repoRoot: string, nowSeconds: number): string[] {
  const sessions = join(homedir(), '.claude', 'projects', repoRoot.replace(/[^a-zA-Z0-9]/g, '-'));
  if (!existsSync(sessions)) return [];
  const lines: string[] = [];
  for (const session of readdirSync(sessions)) {
    const dir = join(sessions, session, 'subagents');
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
      const idle = nowSeconds - Math.floor(statSync(join(dir, name)).mtimeMs / 1000);
      if (idle > SEAT_WINDOW_SECONDS) continue;
      const meta = join(dir, name.replace(/\.jsonl$/, '.meta.json'));
      const type = existsSync(meta) ? (JSON.parse(readFileSync(meta, 'utf8')).agentType ?? 'agent') : 'agent';
      lines.push(`SEAT ${name.replace(/\.jsonl$/, '')} (${type}) last wrote ${mins(idle)} min ago`);
    }
  }
  return lines;
}

async function report(kbRoot: string, repoRoot: string, reason: string, nextWakeSeconds: number): Promise<void> {
  const windowFile = join(kbRoot, '.agent-runs', 'context', 'statusline-last.json');
  const logFile = join(kbRoot, '.agent-runs', 'context', 'seat-watch.jsonl');
  const nowSeconds = Math.floor(Date.now() / 1000);
  const read = readWindow(windowFile);
  console.log(`WAKE ${reason} ${clock(nowSeconds)}`);
  let next: string;
  if ('missing' in read) {
    console.log(`WINDOW unknown: ${read.missing}`);
    next = 'NEXT read again: no window figure; run `npm run seat-watch` after your next prompt renders';
  } else {
    const { ageSeconds, ...reading } = read;
    const fresh = ageSeconds <= FRESH_SECONDS;
    const log = readLog(logFile);
    const view = outlook(reading, earlier(log, reading), nextWakeSeconds);
    if (fresh && log.at(-1)?.at !== reading.at) {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${JSON.stringify(reading)}\n`);
    }
    const reset = reading.resetsAt === null ? 'reset time unknown'
      : `resets ${clock(reading.resetsAt)} (${mins(reading.resetsAt - nowSeconds)} min)`;
    console.log(`WINDOW ${reading.used} %, ${reset}, reading ${ageSeconds} s old`);
    console.log(view.ratePerMin === null ? 'RATE unknown: no earlier reading in this window'
      : `RATE ${view.ratePerMin.toFixed(2)} points/min; ${LAUNCH_STOP_PCT} % in about ${view.minsToStop === null ? 'n/a' : Math.round(view.minsToStop)} min`);
    if (!fresh) next = `NEXT read again: the reading is ${mins(ageSeconds)} min old; run \`npm run seat-watch\` for a fresh one`;
    else next = view.closeDown ? `NEXT close-down: ${view.why}` : `NEXT keep going: ${view.why}`;
  }

  const runs = await status(repoRoot);
  if (!runs.ok) console.log(`WORKERS unknown: ${runs.message}`);
  else {
    const active = runs.data.runs.filter((r) => r.status === 'running' || r.status === 'launching');
    if (active.length === 0) console.log('WORKERS none running');
    for (const r of active) {
      const beat = r.heartbeatAgeSeconds === null ? 'no heartbeat yet' : `heartbeat ${Math.round(r.heartbeatAgeSeconds)} s ago`;
      console.log(`WORKER ${r.handoffId} ${r.status} ${mins(r.runtimeSeconds ?? 0)} min, ${beat}${r.stale ? ' STALE' : ''}`);
    }
  }
  const seats = seatLines(repoRoot, nowSeconds);
  console.log(seats.length ? seats.join('\n') : 'SEATS none wrote in the last 30 min');

  console.log(next);
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function main(argv: string[]): Promise<number> {
  const kbRoot = resolve(process.cwd());
  const valueOf = (flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const repoRoot = resolve(valueOf('--dir') ?? kbRoot);
  const windowFile = join(kbRoot, '.agent-runs', 'context', 'statusline-last.json');
  const stopAt = Number(valueOf('--stop-at') ?? 85);
  const waitSeconds = argv.includes('--wait') ? Number(valueOf('--wait')) : null;
  if ((waitSeconds !== null && !(waitSeconds > 0)) || !(stopAt > 0)) {
    console.error('Usage: npm run seat-watch -- [--wait <seconds>] [--until-reset] [--stop-at <pct>] [--dir <repo>]');
    return 2;
  }

  let reason = 'now';
  if (argv.includes('--until-reset')) {
    const read = readWindow(windowFile);
    const resetsAt = 'missing' in read ? null : read.resetsAt;
    if (resetsAt === null) throw new Error('the window file holds no reset time; run this after a prompt has rendered');
    // Compare with the wall clock on every poll: one long timer drifts on this host.
    while (Date.now() / 1000 < resetsAt + RESET_MARGIN_SECONDS) await sleep(POLL_MS);
    reason = 'reset';
  } else if (waitSeconds !== null) {
    const deadline = Date.now() / 1000 + waitSeconds;
    reason = 'interval';
    while (Date.now() / 1000 < deadline) {
      await sleep(POLL_MS);
      const seen = readWindow(windowFile);
      // A gap in the window file (mid-write, or a render with no five-hour figure) skips one poll; it never ends the wait.
      if ('missing' in seen) continue;
      if (seen.used >= stopAt && (seen.resetsAt === null || seen.resetsAt > Date.now() / 1000)) {
        reason = 'threshold';
        break;
      }
    }
  }
  await report(kbRoot, repoRoot, reason, waitSeconds ?? HEARTBEAT_SECONDS);
  return 0;
}

if (process.argv[1]?.endsWith('seat-watch.ts')) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  });
}
