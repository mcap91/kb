/**
 * WK-0294 — host-run validation (host-validation.ts) against a REAL bwrap
 * jail and a REAL delivery clone. Proves the DEC-0047 A2 R5 / A4 confinement
 * claims with planted violations: a delivery script that tries the network,
 * reads a host path outside the clone, and prints a secret in a name the
 * deny-list does not recognize gets none of the three, while its own result
 * is captured; only setup has network and npm lifecycle scripts stay off; a
 * timed-out command's surviving descendant is reaped; evidence lands in the
 * implement run dir keyed to the delivery sha, run id, and registry
 * fingerprint. Temp dirs only (WK-0043); skips loudly without a working bwrap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';

import { CANONICAL_CLONE_ROOT } from '../packages/dispatch-core/src/clone.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { SLICE_ID, writeSliceWorkItem } from './helpers/slice-fixture.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { mergeDelivery } from '../packages/dispatch-core/src/merge-delivery.js';
import {
  JAIL_HERMETICITY_TEACHING_SENTENCE,
  MERGE_VALIDATION_EVIDENCE_FILE,
  VALIDATION_EVIDENCE_FILE,
  codePathsBetween,
  evidenceForDelivery,
  evidenceForMergeResult,
  mergeResultGateRefusal,
  readMergeValidationEvidence,
  readValidationEvidence,
  renderValidationEvidence,
  runHostValidation,
  summarizeValidation,
  validationGateRefusal,
  type ValidationEvidence,
  type ValidationStepResult,
} from '../packages/dispatch-core/src/host-validation.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import {
  loadValidationRegistry,
  validationRegistryFingerprint,
  type ValidationRegistry,
} from '../packages/dispatch-core/src/repo-config.js';

function probeBwrapFunctional(): boolean {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const BWRAP_FUNCTIONAL = probeBwrapFunctional();
if (!BWRAP_FUNCTIONAL) {
  console.warn('SKIPPED: "host validation (WK-0294)" requires a working bwrap (`bwrap --ro-bind / / true` failed).');
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

const HANDOFF_ID = 'HO-9294';
const RUN_ID = 'RUN-00000000-0000-4000-8000-000000000001';

function registry(overrides: Partial<ValidationRegistry> = {}): ValidationRegistry {
  return { setup: null, commands: [], env: {}, runtime_paths: [], data_mounts: [], ...overrides };
}

describe.skipIf(!BWRAP_FUNCTIONAL)('runHostValidation (WK-0294) — real bwrap', () => {
  let repo: string;
  let outside: string;
  let deliverySha: string;
  let server: Server;
  let port: number;
  let connections: number;

  /** Hand-writes and commits `wiki/handoffs/<HANDOFF_ID>.md` (mode: implement) on the current branch, as a
   * real delivery's own handoff is authored before the dispatch commit that names it. */
  async function authorHandoff(): Promise<void> {
    const path = join(repo, 'wiki', 'handoffs', `${HANDOFF_ID}.md`);
    await mkdir(join(repo, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(
      path,
      [
        '---',
        `id: ${HANDOFF_ID}`,
        'title: "Host validation fixture"',
        'mode: implement',
        'write_scope: []',
        'base_ref: null',
        'web: false',
        'credentials: []',
        'read_first: []',
        'acceptance: ["The fixture delivers."]',
        'validation: ["true"]',
        'status: draft',
        '---',
        '',
        `# ${HANDOFF_ID}`,
        '',
      ].join('\n'),
      'utf8',
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `author ${HANDOFF_ID}`);
  }

  /** Commit `files` on dispatch/HO-9294 off the current HEAD; returns the delivery sha. */
  async function deliver(files: Record<string, string>): Promise<string> {
    const base = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', `dispatch/${HANDOFF_ID}`);
    for (const [path, content] of Object.entries(files)) await writeFile(join(repo, path), content);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `dispatch: ${HANDOFF_ID}`);
    const sha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', base);
    return sha;
  }

  function run(reg: ValidationRegistry | null) {
    return runHostValidation({
      dir: repo,
      handoffId: HANDOFF_ID,
      runId: RUN_ID,
      deliveryBranch: `dispatch/${HANDOFF_ID}`,
      deliverySha,
      registry: reg,
    });
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-host-validation-'));
    outside = await mkdtemp(join(tmpdir(), 'kb-host-validation-outside-'));
    await writeFile(join(outside, 'host-secret.txt'), 'host-only content\n');
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    await writeFile(join(repo, 'README.md'), '# fixture\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    await authorHandoff();
    connections = 0;
    server = createServer((socket) => {
      connections += 1;
      // WK-0316: the bash /dev/tcp probe (and this file's own reset test below) can close or
      // reset the connection before reading `hello\n`. The kernel then sends RST, and Node
      // surfaces that as ECONNRESET here — an expected early close, not a production fault.
      // Any other code is unexpected and must still fail the run (AGENTS.md rule 24).
      socket.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ECONNRESET') return;
        throw err;
      });
      socket.end('hello\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    delete process.env.DATABASE_URL;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  // Why: A4.3 + A2 R5 — the three escape routes a malicious delivery would try must all be closed,
  // while the command's own result is still recorded.
  it('denies network, host paths outside the clone, and unrecognized-name secrets to a registered command', async () => {
    process.env.DATABASE_URL = 'postgres://user:hunter2@db.internal/prod';
    const probe = [
      `if (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null; then echo net=open; else echo net=denied; fi`,
      `if [ -e "${join(outside, 'host-secret.txt')}" ]; then echo file=visible; else echo file=absent; fi`,
      'echo "db=${DATABASE_URL:-}"',
      'echo "declared=${DECLARED:-}"',
      'echo "home=$HOME tmpdir=$TMPDIR"',
      'exit 3',
    ].join('\n');
    deliverySha = await deliver({ 'probe.sh': `${probe}\n` });

    const result = await run(
      registry({ env: { DECLARED: 'from-registry' }, commands: [{ name: 'probe', argv: ['bash', 'probe.sh'], timeout_ms: 30_000 }] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [probeResult] = result.data.commands;
    expect(probeResult).toMatchObject({ name: 'probe', exit_code: 3, result: 'fail', network: false });
    const out = probeResult?.stdout_tail ?? '';
    expect(out).toContain('net=denied');
    expect(out).toContain('file=absent');
    expect(out).toContain('db=\n');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('declared=from-registry');
    expect(out).toContain('home=/tmp tmpdir=/tmp');
    expect(connections).toBe(0);
    expect(result.data.outcome).toBe('fail');
  });

  // Why: A4.2 — setup is the only networked step, and npm lifecycle scripts from the delivery never run.
  it('gives network to setup only and forces npm lifecycle scripts off', async () => {
    const pkg = { name: 'fixture', version: '1.0.0', scripts: { preinstall: 'touch preinstall-ran' } };
    const lock = { name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'fixture', version: '1.0.0' } } };
    const netProbe = `if (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null; then echo net=open; else echo net=denied; fi\n`;
    deliverySha = await deliver({
      'package.json': JSON.stringify(pkg),
      'package-lock.json': JSON.stringify(lock),
      'net.sh': netProbe,
      'check.sh': 'bash net.sh\nif [ -e preinstall-ran ]; then echo preinstall=ran; else echo preinstall=skipped; fi\n',
    });

    const result = await run(
      registry({
        setup: { argv: ['bash', '-c', 'bash net.sh && npm ci --no-audit --no-fund'], timeout_ms: 120_000 },
        commands: [{ name: 'check', argv: ['bash', 'check.sh'], timeout_ms: 30_000 }],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.setup).toMatchObject({ name: 'setup', network: true, result: 'pass' });
    expect(result.data.setup?.stdout_tail).toContain('net=open');
    const check = result.data.commands[0]?.stdout_tail ?? '';
    expect(check).toContain('net=denied');
    expect(check).toContain('preinstall=skipped');
    expect(result.data.outcome).toBe('pass');
  });

  // Why: A4.6 — a timeout must reap the whole jail, including a descendant that ignores SIGTERM in its own session.
  it('kills the process group on timeout and leaves no surviving descendant', async () => {
    const marker = `kb-planted-${randomUUID()}`;
    deliverySha = await deliver({
      'hang.sh': `setsid bash -c 'trap "" TERM; while :; do sleep 0.1; done' ${marker} &\ntrap "" TERM\nwhile :; do sleep 0.1; done\n`,
    });
    const result = await run(registry({ commands: [{ name: 'hang', argv: ['bash', 'hang.sh'], timeout_ms: 1_000 }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.commands[0]).toMatchObject({ timed_out: true, result: 'fail', timeout_ms: 1_000 });
    // The host's own figures, read from the real OS when the step ended.
    expect(result.data.commands[0]?.load_avg_1m).toEqual(expect.any(Number));
    expect(result.data.commands[0]?.cpu_count).toEqual(expect.any(Number));
    expect(result.data.commands[0]?.cpu_count).toBeGreaterThan(0);
    let survivors = '';
    try {
      survivors = execFileSync('pgrep', ['-f', marker]).toString().trim();
    } catch {
      survivors = '';
    }
    expect(survivors).toBe('');
  }, 30_000);

  // Why: A4.1 + A2 R2 — evidence is the host original in the implement run dir, keyed to sha, run id, fingerprint.
  it('writes the evidence JSON into the implement run dir, keyed to the delivery', async () => {
    deliverySha = await deliver({ 'ok.sh': 'echo all good\n' });
    const reg = registry({ commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 30_000 }] });
    const result = await run(reg);
    expect(result.ok).toBe(true);
    const path = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE);
    const read = await readValidationEvidence(path);
    expect(read.ok).toBe(true);
    if (!read.ok || read.data === null) return;
    expect(read.data).toMatchObject({
      handoff_id: HANDOFF_ID,
      run_id: RUN_ID,
      delivery_sha: deliverySha,
      delivery_branch: `dispatch/${HANDOFF_ID}`,
      registry_fingerprint: validationRegistryFingerprint(reg),
      outcome: 'pass',
    });
    expect(read.data.commands[0]?.stdout_tail).toBe('all good\n');
    expect(renderValidationEvidence(read.data)).toContain('all good');
  });

  // Why: D2 ruling 2 item 5 — a committed .env never reaches the validation jail either.
  it('masks a committed .env in the validation clone', async () => {
    deliverySha = await deliver({ '.env': 'API_TOKEN=leaked\n', 'env.sh': 'cat .env; echo "[end]"\n' });
    const result = await run(registry({ commands: [{ name: 'env', argv: ['bash', 'env.sh'], timeout_ms: 30_000 }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.commands[0]?.stdout_tail).toBe('[end]\n');
  });

  // Why: a validation run clones the delivery too
  // (`runHostValidation` -> `createClone`, no admission pass); a tracked
  // mask-path symlink in the delivered tree must refuse there as well,
  // writing no evidence (the merge gate must see evidence as missing, not
  // a misleadingly-empty pass).
  it('refuses a delivery whose .claude is a tracked symlink, writing no evidence', async () => {
    const base = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', `dispatch/${HANDOFF_ID}`);
    await symlink('.git', join(repo, '.claude'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `dispatch: ${HANDOFF_ID}`);
    deliverySha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', base);

    const result = await run(registry({ commands: [{ name: 'should-not-run', argv: ['bash', '-c', 'echo should-not-run'], timeout_ms: 5_000 }] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('.claude');

    const evidencePath = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE);
    const read = await readValidationEvidence(evidencePath);
    expect(read).toEqual({ ok: true, data: null });
  });

  // Why: a registered command reads operator-registered test/fixture
  // data through a read-only bind, but any attempt to write into it fails;
  // the data lives at the declared path, never canonicalized.
  it('binds a data_mounts entry read-only: a registered command reads it but cannot write into it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'kb-host-validation-data-'));
    await writeFile(join(dataDir, 'fixture.txt'), 'fixture content\n');
    deliverySha = await deliver({
      'read.sh': [
        `cat "${join(dataDir, 'fixture.txt')}"`,
        `if touch "${join(dataDir, 'nope')}" 2>/dev/null; then echo write=ok; else echo write=denied; fi`,
        '',
      ].join('\n'),
    });
    try {
      const result = await run(
        registry({ data_mounts: [dataDir], commands: [{ name: 'read', argv: ['bash', 'read.sh'], timeout_ms: 30_000 }] }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const out = result.data.commands[0]?.stdout_tail ?? '';
      expect(out).toContain('fixture content');
      expect(out).toContain('write=denied');
      expect(result.data.outcome).toBe('pass');
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  // Why: data_mounts has no $HOME/system-root requirement (unlike
  // runtime_paths): a symlinked data folder (the field report's actual shape,
  // a link from $HOME to a separate mounted volume) is bound at its declared
  // link path, not canonicalized to its realpath target.
  it('accepts a data_mounts entry that is a symlink outside $HOME and every system root, bound at the declared link path', async () => {
    const volDir = await mkdtemp(join(tmpdir(), 'kb-host-validation-vol-'));
    await writeFile(join(volDir, 'f.txt'), 'linked content\n');
    const linkParent = await mkdtemp(join(tmpdir(), 'kb-host-validation-link-'));
    const linkDir = join(linkParent, 'datalink');
    await symlink(volDir, linkDir);
    deliverySha = await deliver({ 'read.sh': `cat "${join(linkDir, 'f.txt')}"\n` });
    try {
      const result = await run(
        registry({ data_mounts: [linkDir], commands: [{ name: 'read', argv: ['bash', 'read.sh'], timeout_ms: 30_000 }] }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.commands[0]?.stdout_tail).toBe('linked content\n');
      expect(result.data.outcome).toBe('pass');
    } finally {
      await rm(volDir, { recursive: true, force: true });
      await rm(linkParent, { recursive: true, force: true });
    }
  });

  // Why: the validation registry's data_mounts entry rule (shape at
  // load, existence/location at step-run time, before any clone is made) and
  // its clone-root cover refusal; none of these writes an evidence file.
  describe('data_mounts entry refusals', () => {
    it('refuses an entry that does not exist, naming the entry and writing no evidence', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const missing = join(tmpdir(), `kb-missing-data-mount-${randomUUID()}`);
      const result = await run(
        registry({ data_mounts: [missing], commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 5_000 }] }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain(missing);

      const evidencePath = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE);
      expect(await readValidationEvidence(evidencePath)).toEqual({ ok: true, data: null });
    });

    it('refuses an entry that resolves inside the repo root', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const result = await run(
        registry({ data_mounts: [repo], commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 5_000 }] }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain(repo);
    });

    it('refuses an entry equal to $HOME itself, an ancestor of the dispatch clone root', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const result = await run(
        registry({ data_mounts: [homedir()], commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 5_000 }] }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain(homedir());
    });

    // Why: clone.ts owns the one definition of the resolved default clone
    // root (CANONICAL_CLONE_ROOT); this registry entry rule must refuse the
    // exact value clone.ts exports, not a value pinned separately in
    // host-validation.ts that could drift from it.
    it('refuses an entry equal to the clone root value exported by clone.ts, naming the entry', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      await mkdir(CANONICAL_CLONE_ROOT, { recursive: true });
      const result = await run(
        registry({ data_mounts: [CANONICAL_CLONE_ROOT], commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 5_000 }] }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain(CANONICAL_CLONE_ROOT);
    });

    it('refuses a symlink entry whose realpath target is an ancestor of the dispatch clone root', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const linkParent = await mkdtemp(join(tmpdir(), 'kb-host-validation-coverlink-'));
      const linkDir = join(linkParent, 'home-alias');
      await symlink(homedir(), linkDir);
      try {
        const result = await run(
          registry({ data_mounts: [linkDir], commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 5_000 }] }),
        );
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toBe('BAD_RECORD');
        expect(result.message).toContain(linkDir);
      } finally {
        await rm(linkParent, { recursive: true, force: true });
      }
    });
  });

  // Why: one suite run per (delivery sha, registry) pair — the delivery step and derive-review share this function.
  describe('evidenceForDelivery', () => {
    const reg = () => registry({ commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 30_000 }] });
    const opts = (sha: string, r: ValidationRegistry | null) => ({
      dir: repo,
      handoffId: HANDOFF_ID,
      runId: RUN_ID,
      deliveryBranch: `dispatch/${HANDOFF_ID}`,
      deliverySha: sha,
      registry: r,
    });

    it('reuses evidence for the same sha and registry fingerprint without running the suite again', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const first = await evidenceForDelivery(opts(deliverySha, reg()));
      const second = await evidenceForDelivery(opts(deliverySha, reg()));
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(second.data.started_at).toBe(first.data.started_at);
      expect(second.data).toEqual(first.data);
    });

    it('runs again when the registry fingerprint changed', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const first = await evidenceForDelivery(opts(deliverySha, reg()));
      const changed = registry({ commands: [{ name: 'ok', argv: ['bash', 'ok.sh', 'again'], timeout_ms: 30_000 }] });
      const second = await evidenceForDelivery(opts(deliverySha, changed));
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(second.data.started_at).not.toBe(first.data.started_at);
      expect(second.data.registry_fingerprint).toBe(validationRegistryFingerprint(changed));
    });

    it('runs again when the delivery sha differs', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const first = await evidenceForDelivery(opts(deliverySha, reg()));
      git(repo, 'checkout', '-q', `dispatch/${HANDOFF_ID}`);
      await writeFile(join(repo, 'more.txt'), 'more\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', `dispatch: ${HANDOFF_ID}`);
      const newSha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', '-');
      const second = await evidenceForDelivery(opts(newSha, reg()));
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(second.data.delivery_sha).toBe(newSha);
      expect(second.data.started_at).not.toBe(first.data.started_at);
    });

    // Why: the host can always produce the evidence again, so a damaged file must not block the gate for ever.
    it.each([
      ['not JSON', '{ not json'],
      ['JSON of the wrong shape', '{"schema_version": 2}'],
    ])('treats an evidence file that is %s as stale: runs again and rewrites it', async (_name, damaged) => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const path = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE);
      await mkdir(join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID), { recursive: true });
      await writeFile(path, damaged);
      const result = await evidenceForDelivery(opts(deliverySha, reg()));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toMatchObject({ delivery_sha: deliverySha, outcome: 'pass' });
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(result.data);
    });
  });

  // Why: the merge-result gate runs the registry against an unreferenced merge commit,
  // keyed by its tree for reuse, through the same stale-handling helper evidenceForDelivery uses.
  describe('evidenceForMergeResult / codePathsBetween', () => {
    /** A real merge of `theirsFiles` (committed on a side branch cut from the current HEAD) with
     * `oursFiles` (committed on the current branch): the facts a merge-result run needs. */
    async function buildMergeResult(
      oursFiles: Record<string, string>,
      theirsFiles: Record<string, string>,
    ): Promise<{ targetSha: string; deliverySha: string; mergeSha: string; tree: string }> {
      const initial = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', '-b', `side-${randomUUID()}`, initial);
      for (const [path, content] of Object.entries(theirsFiles)) await writeFile(join(repo, path), content);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'side delivery');
      const deliverySha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', '-');
      for (const [path, content] of Object.entries(oursFiles)) await writeFile(join(repo, path), content);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'main change');
      const targetSha = git(repo, 'rev-parse', 'HEAD');
      const tree = git(repo, 'merge-tree', '--write-tree', targetSha, deliverySha).split('\n')[0]!.trim();
      const mergeSha = git(repo, 'commit-tree', tree, '-p', targetSha, '-p', deliverySha, '-m', `Merge commit '${deliverySha}'`);
      return { targetSha, deliverySha, mergeSha, tree };
    }

    const mergeOpts = (facts: { targetSha: string; deliverySha: string; mergeSha: string; tree: string }, reg: ValidationRegistry) => ({
      dir: repo,
      handoffId: HANDOFF_ID,
      runId: RUN_ID,
      ...facts,
      registry: reg,
    });

    it('runs the registry against the merge commit and writes merge-validation-evidence.json', async () => {
      const facts = await buildMergeResult({ 'ours.txt': 'ours\n' }, { 'theirs.txt': 'theirs\n' });
      const reg = registry({ commands: [{ name: 'both', argv: ['bash', '-c', 'test -f ours.txt && test -f theirs.txt'], timeout_ms: 30_000 }] });
      const result = await evidenceForMergeResult(mergeOpts(facts, reg));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toMatchObject({
        schema_version: 1,
        handoff_id: HANDOFF_ID,
        run_id: RUN_ID,
        target_sha: facts.targetSha,
        delivery_sha: facts.deliverySha,
        merge_sha: facts.mergeSha,
        tree: facts.tree,
        outcome: 'pass',
      });
      const path = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, MERGE_VALIDATION_EVIDENCE_FILE);
      const read = await readMergeValidationEvidence(path);
      expect(read).toEqual({ ok: true, data: result.data });
    });

    it('records a baseline on target_sha (never a merge-base) when the merge result is red', async () => {
      const facts = await buildMergeResult({ 'ours.txt': 'ours\n' }, { 'theirs.txt': 'theirs\n' });
      const reg = registry({ commands: [{ name: 'fails', argv: ['bash', '-c', 'exit 1'], timeout_ms: 30_000 }] });
      const result = await evidenceForMergeResult(mergeOpts(facts, reg));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.baseline).toMatchObject({ status: 'ran', base_sha: facts.targetSha });
    });

    // A timeout says nothing about the code, so main's head never runs for it —
    // one rule for both second runs (the delivery's own baseline, and this one).
    it('does not run on main\'s head when every failed step of the merge result timed out, and the refusal names the timeout', async () => {
      const facts = await buildMergeResult({ 'ours.txt': 'ours\n' }, { 'theirs.txt': 'theirs\n' });
      const reg = registry({ commands: [{ name: 'hang', argv: ['bash', '-c', 'sleep 5'], timeout_ms: 1_000 }] });
      const result = await evidenceForMergeResult(mergeOpts(facts, reg));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.commands[0]).toMatchObject({ timed_out: true, timeout_ms: 1_000 });
      expect('baseline' in result.data).toBe(false);
      const text = mergeResultGateRefusal({
        branch: 'dispatch/HO-0001',
        targetSha: facts.targetSha,
        tree: facts.tree,
        mergeBaseSha: facts.targetSha,
        evidence: result.data,
        cause: null,
      });
      expect(text).toContain('timed out (hang)');
      expect(text).toContain('hang timed out at its 1 s limit');
      expect(text).toContain('A timeout is not a test failure.');
      expect(text).toContain('Next step: call merge-delivery again; it runs the validation again.');
      expect(text).not.toContain('introduced the failure');
      expect(text).not.toContain('fix-up');
      expect(text).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
      expect(text.endsWith('An override needs an explicit operator instruction.')).toBe(true);
    }, 30_000);

    it('reuses a stored passing record for a record-equal tree without spawning the jail again', async () => {
      const facts = await buildMergeResult({ 'ours.txt': 'ours\n' }, { 'theirs.txt': 'theirs\n' });
      const reg = registry({ commands: [{ name: 'ok', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30_000 }] });
      const first = await evidenceForMergeResult(mergeOpts(facts, reg));
      expect(first.ok).toBe(true);
      const spy = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');
      try {
        const second = await evidenceForMergeResult(mergeOpts(facts, reg));
        expect(second.ok).toBe(true);
        if (!first.ok || !second.ok) return;
        expect(second.data.started_at).toBe(first.data.started_at);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('runs again when the stored record is red, and when the registry fingerprint differs', async () => {
      const facts = await buildMergeResult({ 'ours.txt': 'ours\n' }, { 'theirs.txt': 'theirs\n' });
      const red = registry({ commands: [{ name: 'fails', argv: ['bash', '-c', 'exit 1'], timeout_ms: 30_000 }] });
      const first = await evidenceForMergeResult(mergeOpts(facts, red));
      expect(first.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await evidenceForMergeResult(mergeOpts(facts, red));
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(second.data.started_at).not.toBe(first.data.started_at);

      const changed = registry({ commands: [{ name: 'fails', argv: ['bash', '-c', 'exit 1 # changed'], timeout_ms: 30_000 }] });
      const third = await evidenceForMergeResult(mergeOpts(facts, changed));
      expect(third.ok).toBe(true);
      if (!third.ok) return;
      expect(third.data.registry_fingerprint).toBe(validationRegistryFingerprint(changed));
    });

    it('drops record paths except wiki/.dispatch/, and fails on a bad ref', async () => {
      await mkdir(join(repo, 'wiki', 'handoffs'), { recursive: true });
      await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
      await writeFile(join(repo, 'wiki', 'handoffs', 'note.md'), 'note\n');
      await writeFile(join(repo, 'wiki', '.dispatch', 'other.json'), '{}\n');
      await writeFile(join(repo, 'code.ts'), 'export const x = 1;\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'mixed paths');
      const after = git(repo, 'rev-parse', 'HEAD');
      const before = git(repo, 'rev-parse', 'HEAD~1');

      const diff = await codePathsBetween(repo, before, after);
      expect(diff.ok).toBe(true);
      if (!diff.ok) return;
      expect(diff.data.sort()).toEqual(['code.ts', 'wiki/.dispatch/other.json']);

      const bad = await codePathsBetween(repo, before, 'not-a-ref');
      expect(bad.ok).toBe(false);
    });

    // Why: evidenceForDelivery and evidenceForMergeResult share one stale-
    // handling helper, written once; pinned by the identical warning shape both emit for a stored
    // record that fails to parse.
    it('evidenceForDelivery and evidenceForMergeResult share the same stale-record warning shape', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const deliveryPath = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE);
      await mkdir(join(deliveryPath, '..'), { recursive: true });
      await writeFile(deliveryPath, '{ not json');
      const warnings: string[] = [];
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
        warnings.push(String(chunk));
        return true;
      });
      try {
        const reg = registry({ commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 30_000 }] });
        await evidenceForDelivery({ dir: repo, handoffId: HANDOFF_ID, runId: RUN_ID, deliveryBranch: `dispatch/${HANDOFF_ID}`, deliverySha, registry: reg });
        const afterDelivery = [...warnings];
        warnings.length = 0;

        const facts = await buildMergeResult({ 'ours.txt': 'ours\n' }, { 'theirs.txt': 'theirs\n' });
        const mergePath = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, MERGE_VALIDATION_EVIDENCE_FILE);
        await mkdir(join(mergePath, '..'), { recursive: true });
        await writeFile(mergePath, '{ not json');
        await evidenceForMergeResult(mergeOpts(facts, reg));
        const afterMerge = [...warnings];

        const prefix = 'warning: stored evidence is stale, running the validation again: ';
        const deliveryStale = afterDelivery.filter((w) => w.includes(prefix));
        const mergeStale = afterMerge.filter((w) => w.includes(prefix));
        expect(deliveryStale).toHaveLength(1);
        expect(mergeStale).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // Why: a stored green is reused (no second run) but a stored red is re-checked, so a flaky failure
  // never sticks to a delivery and a green never costs a second run.
  describe('stored evidence reuse by outcome', () => {
    const opts = (r: ValidationRegistry) => ({
      dir: repo,
      handoffId: HANDOFF_ID,
      runId: RUN_ID,
      deliveryBranch: `dispatch/${HANDOFF_ID}`,
      deliverySha,
      registry: r,
    });

    it('runs a stored red delivery again and rewrites the evidence', async () => {
      deliverySha = await deliver({ 'bad.sh': 'exit 1\n' });
      const reg = registry({ commands: [{ name: 'bad', argv: ['bash', 'bad.sh'], timeout_ms: 30_000 }] });
      const first = await evidenceForDelivery(opts(reg));
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await evidenceForDelivery(opts(reg));
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(first.data.outcome).toBe('fail');
      expect(second.data.started_at).not.toBe(first.data.started_at);
      const onDisk = await readValidationEvidence(join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE));
      expect(onDisk.ok && onDisk.data?.started_at).toBe(second.data.started_at);
    });

    it('does not run a stored green delivery again', async () => {
      deliverySha = await deliver({ 'ok.sh': 'echo hi\n' });
      const reg = registry({ commands: [{ name: 'ok', argv: ['bash', 'ok.sh'], timeout_ms: 30_000 }] });
      const spy = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');
      try {
        await evidenceForDelivery(opts(reg));
        await evidenceForDelivery(opts(reg));
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // Why: a red delivery also runs the same steps on the base commit so a reviewer sees both facts;
  // the baseline never changes the outcome and never runs for a green delivery.
  describe('baseline on the base commit when the delivery is red', () => {
    const cmd = registry({ commands: [{ name: 'test', argv: ['bash', 't.sh'], timeout_ms: 30_000 }] });

    /** Commit `files` on the current branch (the merge target); returns the new HEAD. */
    async function commitOnBase(files: Record<string, string>): Promise<string> {
      for (const [path, content] of Object.entries(files)) await writeFile(join(repo, path), content);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'base change');
      return git(repo, 'rev-parse', 'HEAD');
    }

    it('records a failing baseline for the same command and still reports fail', async () => {
      const baseSha = await commitOnBase({ 't.sh': 'exit 1\n' });
      deliverySha = await deliver({ 'extra.txt': 'x\n' });
      const result = await run(cmd);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.baseline).toMatchObject({ status: 'ran', base_sha: baseSha });
      const rendered = renderValidationEvidence(result.data);
      expect(rendered).toContain(`failed on the delivery; failed on the base commit \`${baseSha.slice(0, 12)}\``);
      expect(summarizeValidation(result.data)).toEqual({
        status: 'fail',
        failedCommands: ['test'],
        baseline: { status: 'ran', alsoFailing: ['test'] },
      });
    });

    it('records a passing baseline when the base commit is green, and still reports fail', async () => {
      const baseSha = await commitOnBase({ 't.sh': 'exit 0\n' });
      deliverySha = await deliver({ 't.sh': 'exit 1\n' });
      const result = await run(cmd);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.baseline).toMatchObject({ status: 'ran', base_sha: baseSha, commands: [{ name: 'test', result: 'pass' }] });
      expect(renderValidationEvidence(result.data)).toContain(`failed on the delivery; passed on the base commit \`${baseSha.slice(0, 12)}\``);
      expect(summarizeValidation(result.data)).toMatchObject({ baseline: { status: 'ran', alsoFailing: [] } });
    });

    it('runs no baseline for a green delivery', async () => {
      await commitOnBase({ 't.sh': 'exit 1\n' });
      deliverySha = await deliver({ 't.sh': 'exit 0\n' });
      const spy = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');
      try {
        const result = await run(cmd);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.outcome).toBe('pass');
        expect('baseline' in result.data).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    // A delivery and a merge target with no common ancestor at all can no longer reach
    // runBaseline's own no-merge-base branch: the chain walk refuses any such delivery first,
    // because the delivery's own root commit then falls inside HEAD..deliverySha with zero
    // parents, which the chain walk already refuses as not a linear chain. Pins that this
    // refusal, not runBaseline's merge-base check, is what a reviewer now sees for this case.
    it('refuses before any baseline runs when the delivery shares no history with the merge target', async () => {
      const base = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
      const orphanBranch = `orphan-${randomUUID()}`;
      git(repo, 'checkout', '-q', '--orphan', orphanBranch);
      git(repo, 'rm', '-rfq', '.');
      await writeFile(join(repo, 't.sh'), 'exit 1\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', `dispatch: ${HANDOFF_ID}`);
      deliverySha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', base);
      const result = await run(cmd);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('0 parents');
      const evidencePath = join(repo, '.agent-runs', 'runs', HANDOFF_ID, RUN_ID, VALIDATION_EVIDENCE_FILE);
      const read = await readValidationEvidence(evidencePath);
      expect(read).toEqual({ ok: true, data: null });
    });

    // A timeout claims nothing about the code, so a baseline
    // that would only double the load never starts for it.
    it('does not run a baseline when every failed step timed out', async () => {
      await commitOnBase({ 't.sh': 'exit 1\n' });
      deliverySha = await deliver({ 't.sh': 'sleep 5\n' });
      const timeoutCmd = registry({ commands: [{ name: 'test', argv: ['bash', 't.sh'], timeout_ms: 1_000 }] });
      const spy = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');
      try {
        const result = await run(timeoutCmd);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.outcome).toBe('fail');
        expect(result.data.commands[0]).toMatchObject({ timed_out: true });
        expect('baseline' in result.data).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    }, 30_000);

    // A genuine failure still earns its baseline run, which covers the whole
    // registry; the timed-out step alongside it carries no baseline note of its own.
    it('runs the baseline for a mixed delivery (one failed, one timed out), whose note covers only the failed step', async () => {
      const baseSha = await commitOnBase({ 't.sh': 'exit 1\n', 'hang.sh': 'exit 0\n' });
      deliverySha = await deliver({ 't.sh': 'exit 1\n', 'hang.sh': 'sleep 5\n' });
      const mixed = registry({
        commands: [
          { name: 'test', argv: ['bash', 't.sh'], timeout_ms: 30_000 },
          { name: 'hang', argv: ['bash', 'hang.sh'], timeout_ms: 1_000 },
        ],
      });
      const result = await run(mixed);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.commands).toMatchObject([{ name: 'test', result: 'fail', timed_out: false }, { name: 'hang', result: 'fail', timed_out: true }]);
      expect(result.data.baseline).toMatchObject({ status: 'ran', base_sha: baseSha });
      const rendered = renderValidationEvidence(result.data);
      expect(rendered.match(/Result: failed on the delivery/g)).toHaveLength(1);
      expect(rendered).toContain(`failed on the delivery; failed on the base commit \`${baseSha.slice(0, 12)}\``);
      expect(summarizeValidation(result.data)).toMatchObject({
        status: 'fail',
        failedCommands: ['test'],
        timedOutCommands: [{ name: 'hang' }],
        baseline: { status: 'ran', alsoFailing: ['test'] },
      });
    }, 30_000);

    // A timed-out setup reads like a timed-out command, no registered command runs,
    // and no baseline runs either, since its one failed step timed out.
    it('a timed-out setup step runs no registered command and no baseline', async () => {
      deliverySha = await deliver({ 'noop.txt': 'noop\n' });
      const setupTimeout = registry({
        setup: { argv: ['bash', '-c', 'sleep 5'], timeout_ms: 1_000 },
        commands: [{ name: 'unit', argv: ['bash', '-c', 'echo should-not-run'], timeout_ms: 30_000 }],
      });
      const result = await run(setupTimeout);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.setup).toMatchObject({ timed_out: true, result: 'fail', timeout_ms: 1_000 });
      expect(result.data.commands).toEqual([]);
      expect('baseline' in result.data).toBe(false);
      const rendered = renderValidationEvidence(result.data);
      expect(rendered).toContain('Setup timed out, so no registered command ran.');
      expect(rendered).not.toContain('Setup failed, so no registered command ran.');
      expect(rendered).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
    }, 30_000);

    // A registered command can itself be named "setup"; only the real setup
    // step (evidence.setup) is marked, never a step found by its name.
    it('does not mark a registered command named "setup" as the setup step', async () => {
      deliverySha = await deliver({ 'noop.txt': 'noop\n' });
      const namedSetup = registry({ commands: [{ name: 'setup', argv: ['bash', '-c', 'sleep 5'], timeout_ms: 1_000 }] });
      const result = await run(namedSetup);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.outcome).toBe('fail');
      expect(result.data.setup).toBeNull();
      expect(summarizeValidation(result.data)).toMatchObject({
        status: 'fail',
        timedOutCommands: [{ name: 'setup', isSetup: false }],
      });
    }, 30_000);
  });

  // Why: HO validation text is never executed — with no registry the host runs nothing and clones nothing.
  it('runs nothing without a registry and still records evidence', async () => {
    deliverySha = await deliver({ 'x.txt': 'x\n' });
    const result = await run(null);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ setup: null, commands: [], outcome: 'pass', registry_fingerprint: validationRegistryFingerprint(null) });
  });

  // Why: a profile value that reaches validation stdout must be scrubbed at
  // capture (the validation jail never receives profile values;
  // the command echoes the literal from its own submitted script).
  it('scrubs a planted profile value out of registered-command evidence stdout_tail', async () => {
    const value = 'validation-planted-value-0123456789-abc';
    const secretsDir = await mkdtemp(join(tmpdir(), 'kb-host-validation-secret-'));
    const secretsFile = join(secretsDir, 'hf.env');
    await writeFile(secretsFile, `HF_TOKEN=${value}\n`, 'utf8');
    try {
      deliverySha = await deliver({ 'secret.sh': `echo '${value}'\n` });
      await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
      await writeFile(
        join(repo, 'wiki', '.dispatch', 'profiles.json'),
        JSON.stringify({ schema_version: 1, hf: { inject: ['HF_TOKEN'] } }),
        'utf8',
      );
      await writeHostConfig({ profiles: { hf: { HF_TOKEN: secretsFile } } });
      const result = await run(
        registry({ commands: [{ name: 'echo-secret', argv: ['bash', 'secret.sh'], timeout_ms: 30_000 }] }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const stdoutTail = result.data.commands[0]?.stdout_tail ?? '';
      expect(stdoutTail).toContain('[REDACTED:HF_TOKEN]');
      expect(stdoutTail).not.toContain(value);
    } finally {
      await rm(secretsDir, { recursive: true, force: true });
    }
  });

  it('shows the plaintext when no profile is configured (the check bites)', async () => {
    const value = 'validation-planted-value-0123456789-abc';
    deliverySha = await deliver({ 'secret.sh': `echo '${value}'\n` });
    const result = await run(
      registry({ commands: [{ name: 'echo-secret', argv: ['bash', 'secret.sh'], timeout_ms: 30_000 }] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const stdoutTail = result.data.commands[0]?.stdout_tail ?? '';
    expect(stdoutTail).toContain(value);
    expect(stdoutTail).not.toContain('[REDACTED:HF_TOKEN]');
  });

  // Why: WK-0316 AC2 — a deterministic reset of the probe connection (unlike the timing-dependent
  // bash /dev/tcp early close) must raise ECONNRESET on the server socket every time; with the
  // listener in place that is expected and must not crash the run.
  it('survives a client resetting the probe connection (WK-0316)', async () => {
    await new Promise<void>((resolve, reject) => {
      const client = connect(port, '127.0.0.1', () => {
        client.resetAndDestroy();
        resolve();
      });
      client.on('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connections).toBe(1);
  });
});

describe('readValidationEvidence (WK-0294)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-evidence-read-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Why: a missing file is "no evidence", but a corrupt one must never pass as absent or valid.
  it('returns null for a missing file and refuses a malformed one', async () => {
    const missing = await readValidationEvidence(join(dir, 'none.json'));
    expect(missing).toEqual({ ok: true, data: null });
    await mkdir(join(dir, 'x'), { recursive: true });
    await writeFile(join(dir, 'x', 'bad.json'), JSON.stringify({ schema_version: 1, outcome: 'maybe' }));
    const bad = await readValidationEvidence(join(dir, 'x', 'bad.json'));
    expect(bad.ok).toBe(false);
    expect(await readFile(join(dir, 'x', 'bad.json'), 'utf8')).toContain('maybe');
  });
});

describe('readValidationEvidence baseline field', () => {
  let dir: string;
  const base = { schema_version: 1, run_id: RUN_ID, delivery_sha: 'abc', registry_fingerprint: 'fp', outcome: 'fail', commands: [] };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-evidence-baseline-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function read(value: unknown) {
    const path = join(dir, 'e.json');
    await writeFile(path, JSON.stringify(value));
    return readValidationEvidence(path);
  }

  it('accepts evidence with and without a baseline', async () => {
    expect((await read(base)).ok).toBe(true);
    expect((await read({ ...base, baseline: { status: 'not_run', reason: 'no merge-base' } })).ok).toBe(true);
    expect((await read({ ...base, baseline: { status: 'ran', base_sha: 'def', setup: null, commands: [] } })).ok).toBe(true);
  });

  it('rejects a malformed baseline', async () => {
    expect((await read({ ...base, baseline: 'nope' })).ok).toBe(false);
    expect((await read({ ...base, baseline: { status: 'ran', base_sha: 'def' } })).ok).toBe(false);
    expect((await read({ ...base, baseline: { status: 'not_run' } })).ok).toBe(false);
    expect((await read({ ...base, baseline: { status: 'maybe', reason: 'x' } })).ok).toBe(false);
  });
});

describe('renderValidationEvidence teaching sentence (WK-0306, Resolution 1)', () => {
  function step(overrides: Partial<ValidationStepResult>): ValidationStepResult {
    return {
      name: 'x',
      argv: ['x'],
      network: false,
      exit_code: 0,
      signal: null,
      timed_out: false,
      duration_ms: 1,
      stdout_tail: '',
      stderr_tail: '',
      output_truncated: false,
      result: 'pass',
      ...overrides,
    };
  }

  function evidence(overrides: Partial<ValidationEvidence>): ValidationEvidence {
    return {
      schema_version: 1,
      handoff_id: 'HO-9306',
      run_id: RUN_ID,
      delivery_branch: 'dispatch/HO-9306',
      delivery_sha: 'abc123',
      registry_fingerprint: 'fp',
      started_at: '2026-11-10T00:00:00.000Z',
      completed_at: '2026-11-10T00:00:01.000Z',
      setup: null,
      commands: [],
      outcome: 'pass',
      ...overrides,
    };
  }

  // Why: Resolution 1 — the sentence rides a registered command failure only.
  it('is present when a command fails', () => {
    const rendered = renderValidationEvidence(
      evidence({ commands: [step({ name: 'test', exit_code: 1, result: 'fail' })], outcome: 'fail' }),
    );
    expect(rendered).toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  it('is absent when every command passes', () => {
    const rendered = renderValidationEvidence(evidence({ commands: [step({ name: 'test' })], outcome: 'pass' }));
    expect(rendered).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  // Why: Resolution 1 — a setup-only failure means no command ran, so the hermeticity remedy does not apply.
  it('is absent on a setup-only failure (no command ran)', () => {
    const rendered = renderValidationEvidence(
      evidence({ setup: step({ name: 'setup', network: true, exit_code: 1, result: 'fail' }), commands: [], outcome: 'fail' }),
    );
    expect(rendered).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  // A timed-out step's render shows its limit and the host's own figures, and
  // carries none of the hermeticity remedy (a timeout is not a test failure).
  it('shows the limit and the host figures for a timed-out command, with no jail hermeticity sentence', () => {
    const rendered = renderValidationEvidence(
      evidence({
        commands: [step({ name: 'pytest', timed_out: true, timeout_ms: 900_000, load_avg_1m: 3.42, cpu_count: 8, exit_code: null, result: 'fail' })],
        outcome: 'fail',
      }),
    );
    expect(rendered).toContain('pytest timed out at its 900 s limit');
    expect(rendered).toContain('host load average (1 min) 3.42, 8 CPUs');
    expect(rendered).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  // A timed-out setup reads like a timed-out command, and the "no command ran"
  // sentence names the timeout, not a failure.
  it('says setup timed out, not failed, when setup is the one that timed out', () => {
    const rendered = renderValidationEvidence(
      evidence({
        setup: step({ name: 'setup', network: true, timed_out: true, timeout_ms: 5_000, load_avg_1m: 1.1, cpu_count: 4, exit_code: null, result: 'fail' }),
        commands: [],
        outcome: 'fail',
      }),
    );
    expect(rendered).toContain('Setup timed out, so no registered command ran.');
    expect(rendered).not.toContain('Setup failed, so no registered command ran.');
    expect(rendered).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  // A timeout claims nothing about the code, so its step never carries a
  // base-commit comparison, even when a genuine failure alongside it does.
  it('writes no baseline note under a timed-out step, even when a genuine failure alongside it has one', () => {
    const rendered = renderValidationEvidence(
      evidence({
        commands: [
          step({ name: 'lint', exit_code: 1, result: 'fail' }),
          step({ name: 'pytest', timed_out: true, timeout_ms: 900_000, load_avg_1m: 2, cpu_count: 4, exit_code: null, result: 'fail' }),
        ],
        outcome: 'fail',
        baseline: {
          status: 'ran',
          base_sha: 'b'.repeat(40),
          setup: null,
          commands: [step({ name: 'lint' }), step({ name: 'pytest', timed_out: true, timeout_ms: 900_000, exit_code: null, result: 'fail' })],
        },
      }),
    );
    expect(rendered.match(/Result: failed on the delivery/g)).toHaveLength(1);
    expect(rendered).toContain('failed on the delivery; passed on the base commit');
  });

  describe('merge refusal text (validationGateRefusal)', () => {
    const OVERRIDE_SENTENCE = 'An override needs an explicit operator instruction.';
    const red = (baseline?: ValidationEvidence['baseline']) =>
      evidence({ commands: [step({ name: 'test', exit_code: 1, result: 'fail' })], outcome: 'fail', ...(baseline === undefined ? {} : { baseline }) });
    const refusal = (e: ValidationEvidence | null, problems = ['host validation failed (test)']) =>
      validationGateRefusal('dispatch/HO-0001', problems, e);

    it('red and passing on the base commit: the delivery introduced it; next step is a fix-up handoff; no jail-only sentence', () => {
      const text = refusal(red({ status: 'ran', base_sha: 'b'.repeat(40), setup: null, commands: [step({ name: 'test' })] }));
      expect(text).toContain('Host validation gate refused merge of dispatch/HO-0001: host validation failed (test).');
      expect(text).toContain('The base commit passes the same commands, so this delivery introduced the failure.');
      expect(text).toContain('dispatch with work_item, slice and fixup_context, then call merge-delivery with work_item');
      expect(text).toContain(OVERRIDE_SENTENCE);
      expect(text).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
      expect(text).not.toContain('Fix the cause and call merge-delivery again');
    });

    it('red and also failing on the base commit: not specific to this delivery; host fix; jail-only sentence kept', () => {
      const text = refusal(red({ status: 'ran', base_sha: 'b'.repeat(40), setup: null, commands: [step({ name: 'test', exit_code: 1, result: 'fail' })] }));
      expect(text).toContain('The same commands also fail on the base commit (test), so the failure is not specific to this delivery.');
      expect(text).toContain('fix the failing command\'s host dependency or the base commit, then call merge-delivery again');
      expect(text).toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
      expect(text).toContain(OVERRIDE_SENTENCE);
      expect(text).not.toContain('fix-up handoff');
    });

    it('red and the baseline did not run: not specific to this delivery; host fix; jail-only sentence kept', () => {
      const text = refusal(red({ status: 'not_run', reason: 'no merge-base' }));
      expect(text).toContain('The same commands did not run on the base commit (no merge-base), so the failure is not known to be specific to this delivery.');
      expect(text).toContain('then call merge-delivery again');
      expect(text).toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
      expect(text).toContain(OVERRIDE_SENTENCE);
      expect(text).not.toContain('fix-up handoff');
    });

    it('a problem that is not a red result keeps "fix the cause and call merge-delivery again"', () => {
      const text = refusal(null, ['review HO-0002 carries no reviewed_sha stamp']);
      expect(text).toContain('Fix the cause and call merge-delivery again');
      expect(text).toContain(OVERRIDE_SENTENCE);
      expect(text).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
      expect(text).not.toContain('fix-up handoff');
    });

    // A result whose failed steps all timed out never says the delivery introduced
    // the failure and never names a fix-up — the next step is to call merge-delivery again.
    it('every failed step timed out: names the timeout, the limit, the load and CPU count; no "introduced the failure", no fix-up, no hermeticity sentence', () => {
      const timedOut = step({ name: 'pytest', timed_out: true, timeout_ms: 900_000, load_avg_1m: 3.42, cpu_count: 8, exit_code: null, result: 'fail' });
      const text = refusal(evidence({ commands: [timedOut], outcome: 'fail' }), ['host validation timed out (pytest)']);
      expect(text).toContain('host validation timed out (pytest)');
      expect(text).toContain('pytest timed out at its 900 s limit');
      expect(text).toContain('host load average (1 min) 3.42, 8 CPUs');
      expect(text).toContain('A timeout is not a test failure.');
      expect(text).toContain('Next step: call merge-delivery again; it runs the validation again.');
      expect(text).toContain('raise timeout_ms in wiki/.dispatch/validation.json');
      expect(text).not.toContain('introduced the failure');
      expect(text).not.toContain('fix-up');
      expect(text).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
      expect(text.endsWith(OVERRIDE_SENTENCE)).toBe(true);
    });

    // A failed step keeps its own text; the timed-out step alongside it is named apart.
    it('one failed and one timed out: the failed step keeps its fix-up text, and the timed-out one is named apart', () => {
      const failed = step({ name: 'lint', exit_code: 1, result: 'fail' });
      const timedOut = step({ name: 'pytest', timed_out: true, timeout_ms: 900_000, load_avg_1m: 1, cpu_count: 4, exit_code: null, result: 'fail' });
      const text = refusal(
        evidence({
          commands: [failed, timedOut],
          outcome: 'fail',
          baseline: { status: 'ran', base_sha: 'b'.repeat(40), setup: null, commands: [step({ name: 'lint' })] },
        }),
        ['host validation failed (lint); host validation timed out (pytest)'],
      );
      expect(text).toContain('The base commit passes the same commands, so this delivery introduced the failure.');
      expect(text).toContain('dispatch with work_item, slice and fixup_context, then call merge-delivery with work_item');
      expect(text).toContain('pytest timed out at its 900 s limit');
      expect(text).toContain('A timeout is not a test failure.');
    });
  });
});

describe('mergeResultGateRefusal timeout text', () => {
  // The branch head's own run already proved its own commands pass, so when
  // the merge result's failed steps all timed out, the refusal reads the way validationGateRefusal
  // does for the same case: no "introduced the failure", no fix-up, no hermeticity sentence.
  it('every failed step of the merge result timed out: names the timeout, the limit, the load and CPU count; no fix-up, no hermeticity sentence', () => {
    const step = (overrides: Partial<ValidationStepResult>): ValidationStepResult => ({
      name: 'x',
      argv: ['x'],
      network: false,
      exit_code: 0,
      signal: null,
      timed_out: false,
      duration_ms: 1,
      stdout_tail: '',
      stderr_tail: '',
      output_truncated: false,
      result: 'pass',
      ...overrides,
    });
    const timedOut = step({ name: 'pytest', timed_out: true, timeout_ms: 900_000, load_avg_1m: 2.5, cpu_count: 8, exit_code: null, result: 'fail' });
    const text = mergeResultGateRefusal({
      branch: 'dispatch/HO-0001',
      targetSha: 'a'.repeat(40),
      tree: 'c'.repeat(40),
      mergeBaseSha: 'a'.repeat(40),
      evidence: {
        schema_version: 1,
        handoff_id: 'HO-0001',
        run_id: RUN_ID,
        target_sha: 'a'.repeat(40),
        delivery_sha: 'd'.repeat(40),
        merge_sha: 'e'.repeat(40),
        tree: 'c'.repeat(40),
        registry_fingerprint: 'fp',
        started_at: '2026-11-10T00:00:00.000Z',
        completed_at: '2026-11-10T00:00:01.000Z',
        setup: null,
        commands: [timedOut],
        outcome: 'fail',
      },
      cause: null,
    });
    expect(text).toContain('timed out (pytest)');
    expect(text).toContain('pytest timed out at its 900 s limit');
    expect(text).toContain('host load average (1 min) 2.5, 8 CPUs');
    expect(text).toContain('A timeout is not a test failure.');
    expect(text).toContain('Next step: call merge-delivery again; it runs the validation again.');
    expect(text).toContain('raise timeout_ms in wiki/.dispatch/validation.json');
    expect(text).not.toContain('introduced the failure');
    expect(text).not.toContain('fix-up');
    expect(text).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
    expect(text.endsWith('An override needs an explicit operator instruction.')).toBe(true);
  });
});

describe('loadValidationRegistry (WK-0294)', () => {
  let dir: string;

  async function writeRegistry(value: unknown): Promise<void> {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(join(dir, 'wiki', '.dispatch', 'validation.json'), typeof value === 'string' ? value : JSON.stringify(value));
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-validation-registry-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Why: a repo that registers nothing is valid — the host then runs nothing.
  it('returns null when validation.json is absent', async () => {
    expect(await loadValidationRegistry(dir)).toEqual({ ok: true, data: null });
  });

  it('loads a full registry', async () => {
    await writeRegistry({
      schema_version: 1,
      setup: { argv: ['npm', 'ci', '--ignore-scripts'], timeout_ms: 600000 },
      commands: [{ name: 'test', argv: ['npm', 'test'], timeout_ms: 600000 }],
      env: { CI_LIKE: '1' },
      runtime_paths: ['/opt/runtime'],
      data_mounts: ['/srv/fixtures'],
    });
    const result = await loadValidationRegistry(dir);
    expect(result).toEqual({
      ok: true,
      data: {
        setup: { argv: ['npm', 'ci', '--ignore-scripts'], timeout_ms: 600000 },
        commands: [{ name: 'test', argv: ['npm', 'test'], timeout_ms: 600000 }],
        env: { CI_LIKE: '1' },
        runtime_paths: ['/opt/runtime'],
        data_mounts: ['/srv/fixtures'],
      },
    });
  });

  // Why: absent key = no data mounts — kb's own validation.json, which never declares it, stays valid.
  it('defaults data_mounts to an empty array when absent', async () => {
    await writeRegistry({ schema_version: 1, commands: [] });
    const result = await loadValidationRegistry(dir);
    expect(result).toEqual({ ok: true, data: registry() });
  });

  // Why: this file decides what the host executes — anything unexpected refuses (strict, like profiles.json).
  it.each([
    ['an unknown top-level key', { schema_version: 1, commands: [], shell: true }],
    ['a shell string instead of argv', { schema_version: 1, commands: [{ name: 't', argv: 'npm test', timeout_ms: 1 }] }],
    ['a missing timeout', { schema_version: 1, commands: [{ name: 't', argv: ['npm', 'test'] }] }],
    ['a duplicate name', { schema_version: 1, commands: [{ name: 't', argv: ['a'], timeout_ms: 1 }, { name: 't', argv: ['b'], timeout_ms: 1 }] }],
    ['a reserved env var', { schema_version: 1, commands: [], env: { PATH: '/evil' } }],
    ['a relative runtime path', { schema_version: 1, commands: [], runtime_paths: ['node/bin'] }],
    ['a relative data mount path', { schema_version: 1, commands: [], data_mounts: ['fixtures/data'] }],
    ['a wrong schema_version', { schema_version: 2, commands: [] }],
    ['malformed JSON', '{ "schema_version": 1,'],
  ])('refuses %s', async (_label, value) => {
    await writeRegistry(value);
    const result = await loadValidationRegistry(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
  });

  // Why: the merge gate compares fingerprints (A4.5) — formatting must not matter, a change in what runs must.
  it('fingerprints content, not formatting', async () => {
    const a = registry({ commands: [{ name: 't', argv: ['npm', 'test'], timeout_ms: 1 }], env: { B: '2', A: '1' } });
    const b = registry({ env: { A: '1', B: '2' }, commands: [{ timeout_ms: 1, argv: ['npm', 'test'], name: 't' }] });
    const c = registry({ commands: [{ name: 't', argv: ['npm', 'run', 'test'], timeout_ms: 1 }], env: { A: '1', B: '2' } });
    expect(validationRegistryFingerprint(a)).toBe(validationRegistryFingerprint(b));
    expect(validationRegistryFingerprint(a)).not.toBe(validationRegistryFingerprint(c));
    expect(validationRegistryFingerprint(null)).not.toBe(validationRegistryFingerprint(registry()));
  });

  // Why: a registry with no data_mounts must keep the exact fingerprint it had
  // before this key existed (pinned literal, computed pre-change), so stored evidence in
  // every repo stays valid; declaring an entry changes it.
  describe('data_mounts fingerprint', () => {
    it('is unchanged for a registry with no data_mounts (pinned literal)', () => {
      expect(validationRegistryFingerprint(registry())).toBe('sha256:f60a207c5d6d513bc35f53a9fb9a57877c14ecfe00cd8ef0a1d35a66d394b0b3');
    });

    it('changes when a data_mounts entry is declared', () => {
      const withMount = registry({ data_mounts: ['/srv/fixtures'] });
      expect(validationRegistryFingerprint(withMount)).not.toBe(validationRegistryFingerprint(registry()));
    });
  });
});

describe.skipIf(!BWRAP_FUNCTIONAL)('derive-review -> merge-delivery with a real registry (WK-0294)', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-host-validation-chain-'));
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    await writeFile(join(repo, '.gitignore'), '.agent-runs/\n');
    await writeSliceWorkItem(repo, 'WK-9294', { write_scope: ['src/'], validation: 'npm test' });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'validation.json'),
      JSON.stringify({
        schema_version: 1,
        commands: [
          { name: 'passes', argv: ['bash', '-c', 'echo fine'], timeout_ms: 30000 },
          { name: 'fails', argv: ['bash', '-c', 'echo "boom: 1 test failed" >&2; exit 4'], timeout_ms: 30000 },
        ],
      }),
    );
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  // Why: the whole A1 chain on a real host run — failing evidence derives a review, blocks the merge, and only an
  // audited override merges it.
  it('derives a review carrying the failing tail, then gates the merge on it', async () => {
    const implement = await createHandoff({
      dir: repo,
      work_item: 'WK-9294',
      slice: SLICE_ID,
    });
    if (!implement.ok) throw new Error(implement.message);
    const id = implement.data.handoffId;
    await writeFile(join(repo, 'wiki', 'handoffs', `${id}.response.md`), `---\nhandoff_id: ${id}\n---\n\nDone.\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'implement delivered');
    git(repo, 'checkout', '-q', '-b', 'dispatch/WK-9294');
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'feature.ts'), 'export const f = 1;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `dispatch: ${id}`);
    const deliverySha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '-');
    const runDir = join(repo, '.agent-runs', 'runs', id, RUN_ID);
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, 'state.json'),
      JSON.stringify({ schema_version: 2, status: 'delivered', outcome: 'delivered', branch: 'dispatch/WK-9294', completed_at: '2026-11-09T00:00:00.000Z' }),
    );

    const derived = await deriveReview({ dir: repo, work_item: 'WK-9294' });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.data.hostValidation).toMatchObject({ status: 'fail', failedCommands: ['fails'] });
    const evidence = JSON.parse(await readFile(join(repo, derived.data.evidenceRelativePath), 'utf8'));
    expect(evidence).toMatchObject({ delivery_sha: deliverySha, run_id: RUN_ID, outcome: 'fail' });
    expect(evidence.commands.map((c: { name: string; result: string; exit_code: number }) => [c.name, c.result, c.exit_code])).toEqual([
      ['passes', 'pass', 0],
      ['fails', 'fail', 4],
    ]);
    const serializedDerived = JSON.stringify(derived, null, 2);
    expect(serializedDerived).not.toContain('boom: 1 test failed');
    expect(serializedDerived.length).toBeLessThan(2_000);
    const reviewHo = await readFile(derived.data.reviewPath, 'utf8');
    expect(reviewHo).toContain('boom: 1 test failed');
    expect(reviewHo).toContain(deliverySha);

    // The review itself passes; only the host evidence fails.
    await writeFile(
      join(repo, 'wiki', 'handoffs', `${derived.data.reviewId}.response.md`),
      '---\nrecovery_outcome: no_findings\nrecovery_valid: true\nworker_report_chars: 120\n---\n\nReviewed.\n',
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'review done');

    const refused = await mergeDelivery({ dir: repo, work_item: 'WK-9294' });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.message).toContain('host validation failed (fails)');

    const merged = await mergeDelivery({
      dir: repo,
      work_item: 'WK-9294',
      override: { reason: 'known failure, fix tracked separately', actor: 'operator', surface: 'api' },
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.data).toMatchObject({ gate: 'override', mergedSha: deliverySha });
    expect(git(repo, 'log', '--format=%s', '-n', '5')).toContain(`merge-delivery override for ${id}`);
  }, 60_000);
});
