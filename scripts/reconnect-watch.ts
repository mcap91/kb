/**
 * The operator's reconnect watcher for an unattended Claude Code session in tmux. The operator
 * starts it in a second tmux window; no agent starts it, and it types only the two fixed lines
 * below. It hashes the source trees the named MCP server loads, with that server's own
 * function. When the hash changes, the running server is stale. The watcher then waits until the
 * trees are unchanged for the grace time and the session's pane is idle, types
 * `/mcp reconnect <server>` into that pane, checks that the pane shows the reconnect, and types
 * one wake line.
 *
 * Usage: npm run reconnect-watch -- [--pane <tmux target>] [--server <name>] [--grace <seconds>] [--now]
 *   --pane    the tmux target of the Claude Code session (default: the one pane that runs `claude`)
 *   --server  the MCP server to reconnect: kb-dispatch (default) or kb-wiki
 *   --grace   seconds the trees must stay unchanged before the reconnect (default: 90)
 *   --now     reconnect once at the start, for a server that is already stale
 * One watcher watches one server; a change under packages/wiki-core/src stales both servers.
 * Run it from the kb checkout, in its own tmux window. Stop it with Ctrl-c. Exit 2: usage error.
 * It types only into a pane whose foreground program is `claude`, and checks that before every line.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fingerprintSources as fingerprintDispatchSources } from '../packages/dispatch-mcp/src/code-freshness.js';
import { fingerprintSources as fingerprintWikiSources } from '@kb/wiki-mcp/src/code-freshness.js';

export interface Watch {
  /** The fingerprint the running server loaded. */
  baseline: string;
  /** The fingerprint of the last poll. */
  seen: string;
  /** Epoch seconds of the last change of `seen`, or null while the server is fresh. */
  changedAt: number | null;
}

/** One poll. `due` is true when the trees differ from the server's and stayed unchanged for the grace time. */
export function step(watch: Watch, fingerprint: string, nowSeconds: number, graceSeconds: number): { watch: Watch; due: boolean } {
  if (fingerprint === watch.baseline) return { watch: { baseline: watch.baseline, seen: fingerprint, changedAt: null }, due: false };
  if (fingerprint !== watch.seen || watch.changedAt === null) {
    return { watch: { baseline: watch.baseline, seen: fingerprint, changedAt: nowSeconds }, due: false };
  }
  return { watch, due: nowSeconds - watch.changedAt >= graceSeconds };
}

/** After a reconnect the server runs the code last seen. */
export const reconnected = (watch: Watch): Watch => ({ baseline: watch.seen, seen: watch.seen, changedAt: null });

export interface PaneRow {
  id: string;
  /** The pane's foreground program, as tmux names it. */
  command: string;
  /** session:window.pane, for messages. */
  where: string;
}

export const APP_COMMAND = 'claude';

/** The pane to type into: the one asked for, or the only pane that runs Claude Code. Never a pane that runs another program. */
export function pickPane(panes: PaneRow[], askedId: string | null): { id: string } | { error: string } {
  if (askedId !== null) {
    const asked = panes.find((p) => p.id === askedId);
    if (!asked) return { error: 'that tmux target does not exist' };
    return asked.command === APP_COMMAND ? { id: asked.id } : { error: `pane ${asked.where} runs \`${asked.command}\`, not Claude Code` };
  }
  const apps = panes.filter((p) => p.command === APP_COMMAND);
  if (apps.length === 1) return { id: apps[0].id };
  if (apps.length === 0) {
    return { error: 'no tmux pane runs Claude Code. The session must run inside tmux: `tmux new -A -s kb`, then `claude`. A session in a plain terminal window cannot be typed into' };
  }
  return { error: `${apps.length} panes run Claude Code (${apps.map((p) => p.where).join(', ')}); name one with --pane` };
}

export type SourceRead = { fingerprint: string } | { error: string };

export interface WatchedServer {
  /** Hashes the trees this server loads, with the server's own function and default trees. */
  read: () => SourceRead;
  /** The line typed after the reconnect. */
  wake: string;
}

export const SERVERS: Readonly<Record<string, WatchedServer>> = {
  'kb-dispatch': {
    read: (): SourceRead => {
      try {
        const result = fingerprintDispatchSources();
        return { fingerprint: result.fingerprint };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    wake: "Automated line from the operator's reconnect watcher: kb-dispatch was reconnected. Call its status tool, then continue.",
  },
  'kb-wiki': {
    read: (): SourceRead => {
      const r = fingerprintWikiSources();
      return r.ok ? { fingerprint: r.data.fingerprint } : { error: r.message };
    },
    wake: "Automated line from the operator's reconnect watcher: kb-wiki was reconnected. Retry any kb-wiki call it refused, then continue.",
  },
};

/** The watched server named, or null when no entry owns that name (an inherited key such as `constructor` is not a match). */
export function watchedServer(name: string): WatchedServer | null {
  return Object.hasOwn(SERVERS, name) ? SERVERS[name] : null;
}

const POLL_MS = 10_000;
const CONFIRM_SECONDS = 60;
const MAX_ATTEMPTS = 3;
// shortcut: a text match on the line Claude Code shows while it works; upgrade when a capture of a busy pane differs.
// 2.1.290 shows a spinner line, one glyph and one word that ends in "…", then a timer:
// "✶ Transmuting… (16s · ↓ 1.9k tokens)". The line "✻ Waiting for 1 background agent to finish" is an idle prompt.
const BUSY_LINE = /^\s*[^\w\s] \S+… ?(\(|$)/m;
const BUSY_MARK = 'esc to interrupt';
const BUSY_TAIL_LINES = 15;

/** True when the bottom of the pane shows a turn in progress. Older text in the pane does not count. */
export function looksBusy(paneText: string): boolean {
  const tail = paneText.trimEnd().split('\n').slice(-BUSY_TAIL_LINES).join('\n');
  return BUSY_LINE.test(tail) || tail.includes(BUSY_MARK);
}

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

function listPanes(): PaneRow[] {
  const r = tmux('list-panes', '-a', '-F', '#{pane_id}\t#{pane_current_command}\t#{session_name}:#{window_index}.#{pane_index}');
  if (!r.ok) return [];
  return r.out.split('\n').filter(Boolean).map((line) => {
    const [id, command, where] = line.split('\t');
    return { id, command, where };
  });
}

const runsApp = (pane: string): boolean => listPanes().some((p) => p.id === pane && p.command === APP_COMMAND);

function typeLine(pane: string, line: string): void {
  tmux('send-keys', '-t', pane, '-l', line);
  tmux('send-keys', '-t', pane, 'Enter');
}

async function reconnect(pane: string, server: string, watched: WatchedServer, say: (line: string) => void): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    for (let text = paneText(pane); text === null || looksBusy(text); text = paneText(pane)) {
      if (text === null) {
        say(`the tmux target ${pane} is gone`);
        return false;
      }
      say(`the session is in a turn; waiting`);
      await sleep(POLL_MS * 3);
    }
    if (!runsApp(pane)) {
      say(`pane ${pane} no longer runs Claude Code; nothing typed`);
      return false;
    }
    say(`typing /mcp reconnect ${server} (attempt ${attempt})`);
    typeLine(pane, `/mcp reconnect ${server}`);
    const deadline = Date.now() / 1000 + CONFIRM_SECONDS;
    while (Date.now() / 1000 < deadline) {
      await sleep(2000);
      if ((paneText(pane) ?? '').toLowerCase().includes(`reconnected to ${server}`.toLowerCase())) {
        say(`the pane shows the reconnect`);
        await sleep(3000);
        if (runsApp(pane)) typeLine(pane, watched.wake);
        return true;
      }
    }
    say(`no reconnect line in the pane after ${CONFIRM_SECONDS} s`);
  }
  return false;
}

export async function main(argv: string[]): Promise<number> {
  const valueOf = (flag: string, fallback: string): string => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] ?? '' : fallback);
  const asked = argv.includes('--pane') ? valueOf('--pane', '') : null;
  const server = valueOf('--server', 'kb-dispatch');
  const graceSeconds = Number(valueOf('--grace', '90'));
  const watched = watchedServer(server);
  if (watched === null) {
    console.error('Usage: npm run reconnect-watch -- [--pane <tmux target>] [--server <name>] [--grace <seconds>] [--now]');
    console.error(`Not armed: unknown server \`${server}\`; known: ${Object.keys(SERVERS).join(', ')}.`);
    return 2;
  }
  // `capture-pane` rejects a missing target; `display-message` falls back to another pane.
  const askedId = asked === null ? null : paneText(asked) === null ? '' : tmux('display-message', '-p', '-t', asked, '#{pane_id}').out.trim();
  const picked = pickPane(listPanes(), askedId);
  if ('error' in picked || !(graceSeconds >= 0)) {
    console.error('Usage: npm run reconnect-watch -- [--pane <tmux target>] [--server <name>] [--grace <seconds>] [--now]');
    if ('error' in picked) console.error(`Not armed: ${picked.error}.`);
    return 2;
  }
  const pane = picked.id;
  const logFile = join(resolve(process.cwd()), '.agent-runs', 'context', 'reconnect-watch.log');
  mkdirSync(dirname(logFile), { recursive: true });
  const say = (line: string): void => {
    const stamped = `${new Date().toISOString()} ${line}`;
    console.log(stamped);
    appendFileSync(logFile, `${stamped}\n`);
  };

  const firstRead = watched.read();
  if ('error' in firstRead) {
    console.error(`Not armed: cannot read the ${server} source trees: ${firstRead.error}.`);
    return 2;
  }
  const first = firstRead.fingerprint;
  let watch: Watch = { baseline: first, seen: first, changedAt: null };
  say(`armed: pane ${pane}, server ${server}, grace ${graceSeconds} s, sources ${first.slice(0, 12)}`);
  let due = argv.includes('--now');
  for (;;) {
    if (due) {
      const done = await reconnect(pane, server, watched, say);
      say(done ? `reconnected at sources ${watch.seen.slice(0, 12)}` : `FAILED after ${MAX_ATTEMPTS} attempts: reconnect by hand`);
      watch = reconnected(watch);
    }
    await sleep(POLL_MS);
    const read = watched.read();
    if ('error' in read) {
      due = false;
      continue;
    }
    const wasFresh = watch.changedAt === null;
    ({ watch, due } = step(watch, read.fingerprint, Date.now() / 1000, graceSeconds));
    if (wasFresh && watch.changedAt !== null) say(`the server is stale: sources changed to ${read.fingerprint.slice(0, 12)}`);
  }
}

if (process.argv[1]?.endsWith('reconnect-watch.ts')) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  });
}
