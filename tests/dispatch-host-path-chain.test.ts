/**
 * Whole-chain proof: every file one dispatch chain commits
 * (implement response, implement HO, review HO, review response, judgments
 * record) holds no host path. One `spawnIsolated` mock serves every spawn of
 * the chain (worker runs AND host-validation steps), so this test needs no
 * working bwrap and never skips. `createClone` and every git call stay real.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runDispatch } from '../packages/dispatch-core/src/pipeline.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { mergeDelivery } from '../packages/dispatch-core/src/merge-delivery.js';
import { CANONICAL_CLONE_ROOT } from '../packages/dispatch-core/src/clone.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeSliceWorkItem, SLICE_ID } from './helpers/slice-fixture.js';

const IMPL_ID = 'HO-8101';
const WORK_ITEM_ID = 'WK-9601';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

/** A minimal Pi jsonl stream whose final assistant message is `text` (adapters/pi.ts contract). */
function piMessageFixture(text: string): string {
  return (
    [
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          stopReason: 'stop',
          usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
        },
      }),
      JSON.stringify({ type: 'agent_end', messages: [] }),
    ].join('\n') + '\n'
  );
}

const FINDING_ID = 'F1';

/** A review worker's raw output: prose, then the terminal `kb-dispatch-recovery.v1` block, one blocking finding. */
function reviewWorkerText(subject: string): string {
  const payload = {
    schema_version: 'kb-dispatch-recovery.v1',
    reported_role: 'reviewer',
    reported_subject: subject,
    reported_outcome: 'changes_requested',
    summary: 'One issue found in the delivered file.',
    findings: [
      {
        id: FINDING_ID,
        title: 'Example finding',
        severity: 'high',
        blocking: true,
        affected_paths: [{ path: 'src/feature.ts', line: 1 }],
        control_id: null,
      },
    ],
    finding_counts: { total: 1, blocking: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
    reviewed_controls: [],
    kind: null,
  };
  return ['Reviewed the delivered change against the acceptance criteria.', '', '```kb-dispatch-recovery.v1', JSON.stringify(payload, null, 2), '```'].join(
    '\n',
  );
}

/** Set up a fresh temp git repo with everything the chain needs, committed. Returns `{ repoRoot, start }`. */
async function setupRepo(testHome: string): Promise<{ repoRoot: string }> {
  const repoRoot = await mkdtemp(join(tmpdir(), 'kb-host-path-chain-'));
  git(repoRoot, 'init');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  git(repoRoot, 'config', 'user.name', 'Test User');

  await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await mkdir(join(repoRoot, 'wiki', '.dispatch'), { recursive: true });
  await writeFile(join(repoRoot, '.gitignore'), '.agent-runs/\n');
  await writeFile(join(repoRoot, 'README.md'), 'kb-host-path-chain fixture: a minimal fixture repo.\n');
  await writeFile(join(repoRoot, 'wiki', '.id-state.json'), '{}\n');

  const models = { deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } };
  const backends = { openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } };
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'models.json'), JSON.stringify(models));
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'backends.json'), JSON.stringify(backends));
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }));
  await writeHostConfig({ backends: { openrouter: null } });

  // The registry's setup step carries the swapped $HOME path as a literal
  // argument to `sh -c` (never executed for real — spawnIsolated is mocked),
  // so the implement run's raw evidence in the run dir holds it, and this
  // slice's redaction at the three committed-file writers must strip it.
  await writeFile(
    join(repoRoot, 'wiki', '.dispatch', 'validation.json'),
    JSON.stringify({
      schema_version: 1,
      setup: { argv: ['sh', '-c', `printf '%s' ${testHome}/tools/bin/python3`], timeout_ms: 30_000 },
      commands: [{ name: 'check', argv: ['sh', '-c', 'exit 0'], timeout_ms: 30_000 }],
    }),
  );

  await writeSliceWorkItem(repoRoot, WORK_ITEM_ID, { write_scope: ['src/'] });

  const implementHO = [
    '---',
    `id: ${IMPL_ID}`,
    'title: Chain fixture - add a feature file',
    'mode: implement',
    'write_scope: ["src/"]',
    'base_ref: null',
    'web: false',
    'credentials: []',
    'read_first: []',
    `work_item: ${WORK_ITEM_ID}`,
    `slice: ${SLICE_ID}`,
    'acceptance:',
    '  - "AC-1: placeholder"',
    'validation: ["npm test"]',
    'status: draft',
    '---',
    '',
    '## Task',
    'Fixture: create `src/feature.ts`.',
    '',
  ].join('\n');
  await writeFile(join(repoRoot, 'wiki', 'handoffs', `${IMPL_ID}.md`), implementHO);

  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-m', 'initial commit');

  // Stamp base_sha = HEAD so the fresh-HEAD implement HO passes admission's
  // base_drift gate, then commit the stamp.
  const head = git(repoRoot, 'rev-parse', 'HEAD');
  const hoPath = join(repoRoot, 'wiki', 'handoffs', `${IMPL_ID}.md`);
  const content = await readFile(hoPath, 'utf8');
  await writeFile(hoPath, content.replace('base_ref: null\n', `base_ref: null\nbase_sha: "${head}"\n`));
  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-m', 'stamp');

  return { repoRoot };
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

describe('dispatch host-path chain — one full chain commits no host path', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('implement -> derive-review -> review -> merge-delivery: every committed file and commit message is clean', async () => {
    const savedHome = process.env.HOME;
    const testHome = await mkdtemp(join(tmpdir(), 'kb-host-path-chain-home-'));
    let repoRoot: string | undefined;
    try {
      process.env.HOME = testHome;
      stubToolchainProbes({ name: 'pi', path: '/usr/bin/pi' });

      const setup = await setupRepo(testHome);
      repoRoot = setup.repoRoot;
      const start = git(repoRoot, 'rev-parse', 'HEAD');

      let reviewId: string | undefined;
      let workerCalls = 0;
      vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
        const passing = (stdout: string, stderr: string) => ({
          ok: true as const,
          data: {
            stdout,
            stderr,
            exitCode: 0,
            signal: null,
            truncated: false,
            timedOut: false,
            streamDrainTimedOut: false,
          },
        });
        if (spawnOpts?.stdoutLogPath) {
          workerCalls += 1;
          if (workerCalls === 1) {
            // The implement worker: writes one in-scope file, and its final
            // report names its own clone path and `<HOME>/notes`.
            await mkdir(join(plan.cwd, 'src'), { recursive: true });
            await writeFile(join(plan.cwd, 'src', 'feature.ts'), 'export const feature = 1;\n');
            await writeFile(
              spawnOpts.stdoutLogPath,
              piMessageFixture(`done: wrote src/feature.ts in clone ${plan.cwd}; see also ${testHome}/notes`),
              'utf8',
            );
          } else {
            // The review worker: a valid recovery block with one finding.
            await writeFile(spawnOpts.stdoutLogPath, piMessageFixture(reviewWorkerText(reviewId ?? 'unknown')), 'utf8');
          }
          return passing('', '');
        }
        // A host-validation step (runStep, host-validation.ts): no stdoutLogPath.
        return passing(plan.command.join(' '), `file://${plan.cwd}/src`);
      });

      const implResult = await runDispatch({
        dir: repoRoot,
        handoff: `wiki/handoffs/${IMPL_ID}.md`,
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(implResult.ok).toBe(true);
      if (!implResult.ok) return;
      expect(implResult.data.delivery.status).toBe('delivered');

      // runDispatch() alone writes no state.json (that is dispatch-background.ts's
      // job, wrapping runDispatch for the background controller); deriveReview's
      // latestDeliveredRun needs one to find the delivered run, exactly as
      // merge-delivery.test.ts's own fixtures write it by hand.
      await writeFile(
        join(repoRoot, '.agent-runs', 'runs', IMPL_ID, implResult.data.runId, 'state.json'),
        JSON.stringify({
          schema_version: 2,
          outcome: 'delivered',
          branch: `dispatch/${WORK_ITEM_ID}`,
          completed_at: new Date().toISOString(),
        }),
      );

      // The check bites: the implement run's raw evidence in the run dir
      // holds the clone root in a stderr_tail and the swapped $HOME in the
      // setup argv.
      const implEvidenceRaw = await readFile(join(implResult.data.runDir, 'validation-evidence.json'), 'utf8');
      // With $HOME swapped, the dispatch clone root this run actually used
      // resolves under testHome (createClone's default cloneRoot is `$HOME`-relative,
      // expanded at script run time) — not the fixed CANONICAL_CLONE_ROOT constant
      // (computed once at module load, from this process's real $HOME).
      expect(implEvidenceRaw).toContain(`${testHome}/.kb-dispatch/clones`);
      expect(implEvidenceRaw).toContain(`${testHome}/tools/bin/python3`);

      const derived = await deriveReview({ dir: repoRoot, work_item: WORK_ITEM_ID });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      reviewId = derived.data.reviewId;

      const reviewResult = await runDispatch({
        dir: repoRoot,
        handoff: `wiki/handoffs/${reviewId}.md`,
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(reviewResult.ok).toBe(true);
      if (!reviewResult.ok) return;

      const merged = await mergeDelivery({
        dir: repoRoot,
        work_item: WORK_ITEM_ID,
        judgments: [
          {
            review: reviewId,
            finding: FINDING_ID,
            judgment: 'dismiss',
            reason: `Not applicable here; see ${testHome}/notes for the earlier discussion.`,
          },
        ],
      });
      expect(merged.ok).toBe(true);
      if (!merged.ok) return;
      expect(merged.data.judgmentsRecord).toBeDefined();

      // Scan: every commit message, and the HEAD content of every file the
      // chain changed.
      const commitMessages = git(repoRoot, 'log', '--format=%B', `${start}..HEAD`);
      const changedFiles = git(repoRoot, 'diff', '--name-only', start, 'HEAD')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      const implResponsePath = `wiki/handoffs/${IMPL_ID}.response.md`;
      const implHOPath = `wiki/handoffs/${IMPL_ID}.md`;
      const reviewHOPath = `wiki/handoffs/${reviewId}.md`;
      const reviewResponsePath = `wiki/handoffs/${reviewId}.response.md`;
      const judgmentsPath = `wiki/handoffs/${IMPL_ID}.judgments.json`;
      for (const expectedPath of [implResponsePath, implHOPath, reviewHOPath, reviewResponsePath, judgmentsPath]) {
        expect(changedFiles).toContain(expectedPath);
      }

      const bannedRaw = [repoRoot, testHome, CANONICAL_CLONE_ROOT];
      const banned = new Set(bannedRaw);
      for (const p of bannedRaw) banned.add(await realpathOrSelf(p));

      expect(commitMessages.length).toBeGreaterThan(0);
      for (const needle of banned) {
        expect(commitMessages).not.toContain(needle);
      }

      for (const path of changedFiles) {
        const headContent = git(repoRoot, 'show', `HEAD:${path}`);
        for (const needle of banned) {
          expect(headContent).not.toContain(needle);
        }
      }

      // The run dir keeps the raw text (s1 acceptance item 4, re-checked here).
      expect(implEvidenceRaw).toContain(`${testHome}/.kb-dispatch/clones`);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      await rm(testHome, { recursive: true, force: true });
      if (repoRoot) await rm(repoRoot, { recursive: true, force: true });
    }
  }, 180_000);
});
