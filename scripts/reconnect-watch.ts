/**
 * The operator's reconnect watcher for an unattended Claude Code session in tmux. The operator
 * starts it in a second tmux window; no agent starts it, and it types only the two fixed lines
 * below. It hashes the source trees the kb-dispatch MCP server loads, with the server's own
 * function. When the hash changes, the running server is stale. The watcher then waits until the
 * trees are unchanged for the grace time and the session's pane is idle, types
 * `/mcp reconnect <server>` into that pane, checks that the pane shows the reconnect, and types
 * one wake line.
 *
 * Usage: npm run reconnect-watch -- [--pane <tmux target>] [--server <name>] [--grace <secs>] [--now]
 *   --pane    the tmux target of the Claude Code session (default: kb)
 *   --server  the MCP server to reconnect (default: kb-dispatch)
 *   --grace   seconds the trees must stay unchanged before the reconnect (default: 90)
 *   --now     reconnect once at the start, for a server that is already stale
 * Run it from the kb checkout, in its own tmux window. Stop it with Ctrl-c. Exit 2: usage error.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fingerprintSources } from '../packages/dispatch-mcp/src/code-freshness.js';

export interface Watch {
  /** The fingerprint the running server loaded. */
  baseline: string;
  /** The fingerprint of the last poll. */
  seen: string;
  /** Epoch seconds of the last change of `seen`, or null while the server is fresh. */
  changedAt: number | null;
}

/** One poll. `due` is true when the trees differ from the server's and stayed unchanged for the grace time. */
export function step(watch: Watch, fingerprint: string, nowSecs: number, graceSecs: number): { watch: Watch; due: boolean } {
  if (fingerprint === watch.baseline) return { watch: { baseline: watch.baseline, seen: fingerprint, changedAt: null }, due: false };
  if (fingerprint !== watch.seen || watch.changedAt === null) {
    return { watch: { baseline: watch.baseline, seen: fingerprint, changedAt: nowSecs }, due: false };
  }
  return { watch, due: nowSecs - watch.changedAt >= graceSecs };
}

/** After a reconnect the server runs the code last seen. */
export const reconnected = (watch: Watch): Watch => ({ baseline: watch.seen, seen: watch.seen, changedAt: null });

const POLL_MS = 10_000;
const CONFIRM_SECS = 60;
const MAX_ATTEMPTS = 3;
// shortcut: a text match on the line Claude Code shows while it works; upgrade when a capture of a busy pane differs.
const BUSY_MARK = 'esc to interrupt';

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const tmux = (...args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync('tmux', args, { encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout ?? '' };
};
/** The last lines of the pane, or null when the target does not exist. `capture-pane` rejects a missing target. */
function paneText(pane: string): string | null {
  const r = tmux('capture-pane', '-p', '-t', pane, '-S', '-40');
  return r.ok ? r.out : null;
}

function typeLine(pane: string, line: string): void {
  tmux('send-keys', '-t', pane, '-l', line);
  tmux('send-keys', '-t', pane, 'Enter');
}

/** The fingerprint, or null when a tree cannot be read right now (a merge is writing it). */
function fingerprintNow(): string | null {
  try {
    return fingerprintSources().fingerprint;
  } catch {
    return null;
  }
}

async function reconnect(pane: string, server: string, say: (line: string) => void): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    for (let text = paneText(pane); text === null || text.includes(BUSY_MARK); text = paneText(pane)) {
      if (text === null) {
        say(`the tmux target ${pane} is gone`);
        return false;
      }
      say(`the session is in a turn; waiting`);
      await sleep(POLL_MS * 3);
    }
    say(`typing /mcp reconnect ${server} (attempt ${attempt})`);
    typeLine(pane, `/mcp reconnect ${server}`);
    const deadline = Date.now() / 1000 + CONFIRM_SECS;
    while (Date.now() / 1000 < deadline) {
      await sleep(2000);
      if ((paneText(pane) ?? '').toLowerCase().includes(`reconnected to ${server}`.toLowerCase())) {
        say(`the pane shows the reconnect`);
        await sleep(3000);
        typeLine(pane, `Automated line from the operator's reconnect watcher: ${server} was reconnected. Call its status tool, then continue.`);
        return true;
      }
    }
    say(`no reconnect line in the pane after ${CONFIRM_SECS} s`);
  }
  return false;
}

async function main(argv: string[]): Promise<number> {
  const valueOf = (flag: string, fallback: string): string => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] ?? '' : fallback);
  const pane = valueOf('--pane', 'kb');
  const server = valueOf('--server', 'kb-dispatch');
  const graceSecs = Number(valueOf('--grace', '90'));
  if (!pane || !/^[\w-]+$/.test(server) || !(graceSecs >= 0) || paneText(pane) === null) {
    console.error('Usage: npm run reconnect-watch -- [--pane <tmux target>] [--server <name>] [--grace <secs>] [--now]');
    console.error(`The tmux target "${pane}" must exist: start the session with \`tmux new -A -s kb\`.`);
    return 2;
  }
  const logFile = join(resolve(process.cwd()), '.agent-runs', 'context', 'reconnect-watch.log');
  mkdirSync(dirname(logFile), { recursive: true });
  const say = (line: string): void => {
    const stamped = `${new Date().toISOString()} ${line}`;
    console.log(stamped);
    appendFileSync(logFile, `${stamped}\n`);
  };

  const first = fingerprintSources().fingerprint;
  let watch: Watch = { baseline: first, seen: first, changedAt: null };
  say(`armed: pane ${pane}, server ${server}, grace ${graceSecs} s, sources ${first.slice(0, 12)}`);
  let due = argv.includes('--now');
  for (;;) {
    if (due) {
      const done = await reconnect(pane, server, say);
      say(done ? `reconnected at sources ${watch.seen.slice(0, 12)}` : `FAILED after ${MAX_ATTEMPTS} attempts: reconnect by hand`);
      watch = reconnected(watch);
    }
    await sleep(POLL_MS);
    const fingerprint = fingerprintNow();
    if (fingerprint === null) {
      due = false;
      continue;
    }
    const wasFresh = watch.changedAt === null;
    ({ watch, due } = step(watch, fingerprint, Date.now() / 1000, graceSecs));
    if (wasFresh && watch.changedAt !== null) say(`the server is stale: sources changed to ${fingerprint.slice(0, 12)}`);
  }
}

if (process.argv[1]?.endsWith('reconnect-watch.ts')) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  });
}
