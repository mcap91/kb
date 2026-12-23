/**
 * Host-run validation evidence (WK-0294, DEC-0047). The host — never a
 * worker — runs the operator-registered validation commands
 * (`wiki/.dispatch/validation.json`, repo-config.ts `loadValidationRegistry`)
 * against a delivery commit and records the results as structured JSON in
 * the delivered implement run's dir. The review HO and the merge gate both
 * read that JSON; markdown renders from it (A3.2, rule 45).
 *
 * Confinement (A2 R5, A4.2-A4.6): a fresh temp clone of the delivery sha
 * (clone.ts), bound writable into a bwrap jail built by jail.ts's generic
 * `buildBwrapPlan`. Every step runs inside the jail — nothing derived from
 * the delivery executes on the host. Only the optional setup step gets
 * network (npm lifecycle scripts forced off); registered commands run with
 * `--unshare-net`, which brings loopback up by itself (captured against
 * bubblewrap 0.9.0, 2026-11-09: a listener on 127.0.0.1 accepts, egress is
 * "Network is unreachable"), so no loopback wrapper is needed. Because the
 * setup step keeps network (`unshareNet: false` below), jail.ts's generic
 * plan builder also applies its WK-0301 resolver bind there: when the host's
 * `/etc/resolv.conf` is a symlink whose target lies outside the curated
 * system roots (WSL2: `/mnt/wsl/resolv.conf`), it ro-binds that one resolved
 * file at the same path so DNS resolves inside the jail — no change needed
 * here, `buildBwrapPlan`'s existing `unshareNet: !opts.network` already
 * selects it. The env is an
 * allowlist — `--clearenv` plus PATH, HOME, TMPDIR and registry-declared vars
 * only (A4.3). `.env`/`.claude/` are masked, and `<clone>/.git` is bound
 * strictly read-only as the LAST mount of every plan `buildBwrapPlan` renders
 * here — this call site passes no `writeScope`, so without that bind the
 * whole clone (including `.git`) would otherwise be writable rw. Output is
 * tail-capped; a timeout kills the jail's whole process group and waits for
 * exit with a forced-kill bound (A4.6).
 *
 * HO `validation` text is never read here (A2 R6): the registry is the sole
 * source of host-run commands.
 */
import { randomUUID } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { lstat, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  collectAcceptanceEntries,
  computeAcceptanceOutcome,
  evaluateAcceptanceEntries,
  parseJUnitReport,
  type AcceptanceEntryResult,
  type AcceptanceEvidence,
  type AcceptanceReportState,
  type JUnitTestCase,
} from './acceptance-evidence.js';
import { CANONICAL_CLONE_ROOT, createClone, removeClone } from './clone.js';
import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { execBash } from './exec-direct.js';
import { buildBwrapPlan } from './jail.js';
import { checkDataMountEntry, isMountableRoot, isWithinRoot } from './mountability.js';
import { getRunDir, isRunId } from './paths.js';
import { JUNIT_REPORT_PLACEHOLDER, loadValidationRegistry, validationRegistryFingerprint, type ValidationRegistry } from './repo-config.js';
import { writeJsonAtomic } from './run-state.js';
import { loadKnownSecretValues, type SecretValue } from './secret-scrub.js';
import { spawnIsolated } from './spawn-isolated.js';
import { DISPATCH_COMMIT_SUBJECT, walkChain } from './work-item-chain.js';

const execFile = promisify(execFileCb);

/** File name of the authoritative evidence JSON inside a run dir. */
export const VALIDATION_EVIDENCE_FILE = 'validation-evidence.json';
/** File name of the merge-result evidence JSON inside a run dir. */
export const MERGE_VALIDATION_EVIDENCE_FILE = 'merge-validation-evidence.json';

/**
 * Host-original evidence path for a run (WK-0294, HO-0220 F1). Every reader
 * and writer builds the path here, and each refuses unless the handoff id is
 * one path component and the run id is a dispatch-minted run id, so a forged
 * stamp can never point the gate at another run's (worker-writable) dir.
 * `fileName` defaults to the delivery evidence's own name; `evidenceForMergeResult`
 * passes `MERGE_VALIDATION_EVIDENCE_FILE` to get the same guards for its own file,
 * under a name that never collides with the delivery evidence's.
 */
export function validationEvidencePath(
  dir: string,
  handoffId: string,
  runId: string,
  fileName: string = VALIDATION_EVIDENCE_FILE,
): DispatchResult<string> {
  if (handoffId === '' || handoffId === '.' || handoffId === '..' || /[/\\]/.test(handoffId)) {
    return fail('BAD_RECORD', `Refusing evidence path for handoff id ${JSON.stringify(handoffId)}: not a single path component.`);
  }
  if (!isRunId(runId)) {
    return fail('BAD_RECORD', `Refusing evidence path for run id ${JSON.stringify(runId)}: not a dispatch run id (RUN-<uuid>).`);
  }
  return ok(join(getRunDir(dir, handoffId, runId), fileName));
}

/** Per-stream output tail kept in the evidence (bytes). */
const OUTPUT_TAIL_BYTES = 16_384;
/** Grace between the group SIGTERM and SIGKILL, and after SIGKILL, on a timeout. */
const KILL_GRACE_MS = 5_000;
const BASE_PATH = '/usr/local/bin:/usr/bin:/bin';

export interface ValidationStepResult {
  /** Registry command name, or `setup`. */
  name: string;
  argv: string[];
  network: boolean;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  duration_ms: number;
  /** Unedited tail of stdout / stderr, each at most OUTPUT_TAIL_BYTES. */
  stdout_tail: string;
  stderr_tail: string;
  output_truncated: boolean;
  result: 'pass' | 'fail';
  /**
   * Present only when `timed_out`: the step's configured limit and the host's own 1-minute
   * load average and CPU count, read when the step ended. A timeout is
   * the only case these facts matter for, so a stored green never needs to carry them.
   */
  timeout_ms?: number;
  load_avg_1m?: number;
  cpu_count?: number;
}

export interface ValidationEvidence {
  schema_version: 1;
  handoff_id: string;
  /** The delivered implement run this evidence belongs to. */
  run_id: string;
  delivery_branch: string;
  delivery_sha: string;
  registry_fingerprint: string;
  started_at: string;
  completed_at: string;
  setup: ValidationStepResult | null;
  commands: ValidationStepResult[];
  /** `pass` only when setup (if any) and every registered command passed. */
  outcome: 'pass' | 'fail';
  /**
   * Present only when the delivery run failed: the same registered steps run
   * on the base commit. Never changes `outcome`.
   */
  baseline?: ValidationBaseline;
  /**
   * Present only when at least one acceptance item of the chain names test
   * evidence (`Check: test \`<path>\` "<name>"`). Never changes `outcome` above and starts no
   * baseline run on its own.
   */
  acceptance_evidence?: AcceptanceEvidence;
}

export type ValidationBaseline =
  | { status: 'ran'; base_sha: string; setup: ValidationStepResult | null; commands: ValidationStepResult[] }
  | { status: 'not_run'; reason: string };

export interface RunHostValidationOpts {
  /** Mother repo root. */
  dir: string;
  handoffId: string;
  runId: string;
  deliveryBranch: string;
  deliverySha: string;
  /** Loaded registry; null = none configured (zero commands). */
  registry: ValidationRegistry | null;
}

/**
 * Evidence for the merge result of a delivery branch into main:
 * the registry run on `merge_sha` (M, the unreferenced merge commit built with
 * `commit-tree`), keyed by `tree` (T, M's own tree) for reuse rather than by
 * `merge_sha` itself, since `merge_sha` is rebuilt on every call while `tree`
 * only changes when a code path actually differs. `target_sha` (H) and
 * `delivery_sha` (S) are facts carried for the record and the refusal text,
 * never part of the reuse key.
 */
export interface MergeValidationEvidence {
  schema_version: 1;
  handoff_id: string;
  run_id: string;
  target_sha: string;
  delivery_sha: string;
  merge_sha: string;
  tree: string;
  registry_fingerprint: string;
  started_at: string;
  completed_at: string;
  setup: ValidationStepResult | null;
  commands: ValidationStepResult[];
  outcome: 'pass' | 'fail';
  /** Present only when the merge result run failed: the same steps run on `target_sha`. Never changes `outcome`. */
  baseline?: ValidationBaseline;
}

export interface RunMergeResultValidationOpts {
  /** Mother repo root. */
  dir: string;
  handoffId: string;
  /** The chain head's latest delivered run — never null here (point 5 of merge-delivery's header). */
  runId: string;
  targetSha: string;
  deliverySha: string;
  mergeSha: string;
  tree: string;
  registry: ValidationRegistry;
}

/** Canonicalize registry runtime roots the same way admission does for runtime_envs (WK-0201). */
async function resolveRuntimePaths(paths: readonly string[]): Promise<DispatchResult<string[]>> {
  const home = process.env.HOME ?? '';
  const resolved: string[] = [];
  for (const entry of paths) {
    let canonical: string;
    try {
      canonical = await realpath(entry);
    } catch (err) {
      return fail('BAD_RECORD', `validation.json runtime_paths entry "${entry}" does not exist on disk.`, err);
    }
    if (home.length > 0 && canonical === home) {
      return fail('BAD_RECORD', `validation.json runtime_paths entry "${entry}" resolves to $HOME itself, which is denied wholesale.`);
    }
    if (!isMountableRoot(canonical, home)) {
      return fail('BAD_RECORD', `validation.json runtime_paths entry "${entry}" (canonical "${canonical}") is outside $HOME and every curated system root.`);
    }
    const bin = await stat(join(canonical, 'bin')).catch(() => null);
    if (bin === null || !bin.isDirectory()) {
      return fail('BAD_RECORD', `validation.json runtime_paths entry "${entry}" (canonical "${canonical}") has no "bin/" directory.`);
    }
    resolved.push(canonical);
  }
  return ok(resolved);
}

/**
 * Validation registry's `data_mounts` entry rule: the shared
 * absolute/exists/outside-repo-root rule (`checkDataMountEntry`,
 * mountability.ts) plus a cover refusal unique to this registry key — an
 * entry that is equal to, or an ancestor of, the dispatch clone root. Judges
 * both the declared path and its realpath: a declared symlink is bound at
 * its declared path (so the rule judges that path), but a symlink whose
 * target is the clone root (or an ancestor of it) is refused all the same.
 * Run at step-run time, before any clone is made — shape alone is checked
 * at load (`loadValidationRegistry`).
 */
async function resolveDataMounts(dataMounts: readonly string[], repoRootResolved: string): Promise<DispatchResult<string[]>> {
  for (const entry of dataMounts) {
    const entryCheck = await checkDataMountEntry(entry, repoRootResolved);
    if (!entryCheck.ok) {
      const reason =
        entryCheck.violation === 'not_absolute'
          ? 'is not an absolute path'
          : entryCheck.violation === 'not_found'
            ? 'does not exist on disk'
            : 'resolves inside the repo root; data mounts must be outside the repo';
      return fail('BAD_RECORD', `validation.json data_mounts entry "${entry}" ${reason}.`, { entry });
    }

    const coverMessage = `validation.json data_mounts entry "${entry}" is the dispatch clone root or an ancestor of it; a read-only bind there would replace the writable clone the validation steps run in.`;
    if (isWithinRoot(entryCheck.resolved, CANONICAL_CLONE_ROOT)) {
      return fail('BAD_RECORD', coverMessage, { entry });
    }
    let real: string;
    try {
      real = await realpath(entry);
    } catch (err) {
      return fail('BAD_RECORD', `validation.json data_mounts entry "${entry}" failed to resolve its real path.`, err);
    }
    if (isWithinRoot(real, CANONICAL_CLONE_ROOT)) {
      return fail('BAD_RECORD', coverMessage, { entry });
    }
  }
  return ok([...dataMounts]);
}

async function runStep(opts: {
  name: string;
  argv: string[];
  timeoutMs: number;
  network: boolean;
  clonePath: string;
  runtimePaths: string[];
  dataMounts: string[];
  env: Record<string, string>;
  secretValues: ReadonlyArray<SecretValue>;
  /**
   * When set, every argv string's `{junit_report}` text is replaced with this
   * absolute path before the process spawns. The recorded step's own `argv` keeps the
   * placeholder text as registered (`opts.argv`, unchanged) -- only the execution argv is rewritten.
   */
  junitReportPath?: string;
}): Promise<DispatchResult<ValidationStepResult>> {
  const execArgv =
    opts.junitReportPath === undefined
      ? opts.argv
      : opts.argv.map((a) => a.split(JUNIT_REPORT_PLACEHOLDER).join(opts.junitReportPath!));
  const plan = buildBwrapPlan({
    clonePath: opts.clonePath,
    cwd: opts.clonePath,
    runtimeEnvPaths: opts.runtimePaths,
    dataMounts: opts.dataMounts.map((path) => ({ path, access: 'ro' as const })),
    unshareNet: !opts.network,
    allowlistEnv: opts.env,
    command: execArgv,
  });
  const started = Date.now();
  const spawned = await spawnIsolated(plan, {
    timeoutMs: opts.timeoutMs,
    maxCaptureBytes: OUTPUT_TAIL_BYTES,
    maxStderrBytes: OUTPUT_TAIL_BYTES,
    stdoutCapture: 'tail',
    groupTeardown: { killGraceMs: KILL_GRACE_MS },
    secretValues: opts.secretValues,
  });
  if (!spawned.ok) return spawned;
  const r = spawned.data;
  return ok({
    name: opts.name,
    argv: [...opts.argv],
    network: opts.network,
    exit_code: r.exitCode,
    signal: r.signal,
    timed_out: r.timedOut,
    duration_ms: Date.now() - started,
    stdout_tail: r.stdout,
    stderr_tail: r.stderr,
    output_truncated: r.truncated,
    result: r.exitCode === 0 && r.signal === null && !r.timedOut ? 'pass' : 'fail',
    // The limit and the host's own figures matter only for a
    // timeout, read right here, when the step ended.
    ...(r.timedOut ? { timeout_ms: opts.timeoutMs, load_avg_1m: loadavg()[0], cpu_count: cpus().length } : {}),
  });
}

interface StepsFacts {
  setup: ValidationStepResult | null;
  commands: ValidationStepResult[];
}

/**
 * The registered test command's JUnit report state, read inside
 * `runRegistrySteps` before its clone is removed. `not_registered`: no command's argv holds
 * `{junit_report}`. `not_run`: the placeholder command was registered but did not run to its
 * end (a failed setup kept it from starting, or it timed out). `absent`/`unreadable`/`read`:
 * `readJunitReportFile`'s result once the command ran to completion.
 */
type JunitOutcome =
  | { state: 'not_registered' }
  | { state: 'not_run' }
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'read'; text: string };

interface RegistrySteps extends StepsFacts {
  junit: JunitOutcome;
}

/** 64 MiB: the JUnit report size ceiling above which it is `unreadable`. */
const JUNIT_REPORT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Reads `<clonePath>/.kb-junit/report.xml`: `absent` when either path does not exist, `unreadable`
 * when the directory or the file is some other type (including a symbolic link -- `lstat`, never
 * followed), the file exceeds `JUNIT_REPORT_MAX_BYTES`, or the read itself fails; otherwise `read`
 * with its text.
 */
async function readJunitReportFile(clonePath: string): Promise<JunitOutcome> {
  const dir = join(clonePath, '.kb-junit');
  const reportPath = join(dir, 'report.xml');
  let dirStat;
  try {
    dirStat = await lstat(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable' };
  }
  if (!dirStat.isDirectory()) return { state: 'unreadable' };
  let fileStat;
  try {
    fileStat = await lstat(reportPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable' };
  }
  if (!fileStat.isFile() || fileStat.size > JUNIT_REPORT_MAX_BYTES) return { state: 'unreadable' };
  try {
    const text = await readFile(reportPath, 'utf8');
    return { state: 'read', text };
  } catch {
    return { state: 'unreadable' };
  }
}

/**
 * Run the registry's setup and commands against `sha` in a fresh clone inside
 * the jail. The one code path for the delivery run and the base-commit
 * baseline, so both run under identical jail conditions.
 *
 * At most one registered command's argv holds `{junit_report}` (enforced at load,
 * repo-config.ts). Each time that command runs -- here, for the delivery, its baseline, and the
 * merge-result run alike -- the host removes `<clonePath>/.kb-junit` first (without following it
 * if it is a link), substitutes the placeholder with `<clonePath>/.kb-junit/report.xml` for
 * execution only, and reads that file back (`junit` below) before the clone is removed, in every
 * case: the result is unused by the baseline/merge-result callers, who read only `setup`/`commands`.
 */
async function runRegistrySteps(opts: {
  dir: string;
  sha: string;
  registry: ValidationRegistry | null;
  secretValues: ReadonlyArray<SecretValue>;
}): Promise<DispatchResult<RegistrySteps>> {
  const registry = opts.registry;
  let setup: ValidationStepResult | null = null;
  const commands: ValidationStepResult[] = [];
  let junit: JunitOutcome = { state: 'not_registered' };
  if (registry === null || (registry.setup === null && registry.commands.length === 0)) {
    return ok({ setup, commands, junit });
  }

  const junitCommandName = registry.commands.find((c) => c.argv.some((a) => a.includes(JUNIT_REPORT_PLACEHOLDER)))?.name ?? null;

  const runtime = await resolveRuntimePaths(registry.runtime_paths);
  if (!runtime.ok) return runtime;

  const dataMounts = await resolveDataMounts(registry.data_mounts, resolve(opts.dir));
  if (!dataMounts.ok) return dataMounts;

  const clone = await createClone({ motherRepo: opts.dir, runId: `RUN-${randomUUID()}`, baseSha: opts.sha });
  if (!clone.ok) return clone;
  const { clonePath } = clone.data;
  try {
    if (clone.data.baseSha !== opts.sha) {
      return fail('PIPELINE_FAILED', `Validation clone resolved ${clone.data.baseSha}, expected ${opts.sha}.`);
    }
    const path = [...runtime.data.map((p) => `${p}/bin`), BASE_PATH].join(':');
    const env = { ...registry.env, PATH: path, HOME: '/tmp', TMPDIR: '/tmp' };
    const step = { clonePath, runtimePaths: runtime.data, dataMounts: dataMounts.data, secretValues: opts.secretValues };

    if (registry.setup !== null) {
      // DECISION: npm lifecycle scripts are forced off for setup (A4.2 "scripts ignored"),
      // after the registry env so a registry value cannot turn them back on.
      const ran = await runStep({
        ...step,
        name: 'setup',
        argv: registry.setup.argv,
        timeoutMs: registry.setup.timeout_ms,
        network: true,
        env: { ...env, npm_config_ignore_scripts: 'true' },
      });
      if (!ran.ok) return ran;
      setup = ran.data;
    }

    let junitCommandRan: ValidationStepResult | undefined;
    if (setup === null || setup.result === 'pass') {
      for (const command of registry.commands) {
        const hasPlaceholder = junitCommandName !== null && command.name === junitCommandName;
        const junitReportPath = join(clonePath, '.kb-junit', 'report.xml');
        if (hasPlaceholder) {
          await rm(join(clonePath, '.kb-junit'), { recursive: true, force: true });
        }
        const ran = await runStep({
          ...step,
          name: command.name,
          argv: command.argv,
          timeoutMs: command.timeout_ms,
          network: false,
          env,
          ...(hasPlaceholder ? { junitReportPath } : {}),
        });
        if (!ran.ok) return ran;
        commands.push(ran.data);
        if (hasPlaceholder) junitCommandRan = ran.data;
      }
    }

    if (junitCommandName === null) {
      junit = { state: 'not_registered' };
    } else if (junitCommandRan === undefined || junitCommandRan.timed_out) {
      junit = { state: 'not_run' };
    } else {
      junit = await readJunitReportFile(clonePath);
    }
  } finally {
    const removed = await removeClone(clonePath);
    if (!removed.ok) process.stderr.write(`[host-validation] warning: ${removed.message}\n`);
  }
  return ok({ setup, commands, junit });
}

function stepsFailed(steps: StepsFacts): boolean {
  return (steps.setup !== null && steps.setup.result === 'fail') || steps.commands.some((c) => c.result === 'fail');
}

/** Every failed step (setup included), in registry order. */
function failedSteps(steps: StepsFacts): ValidationStepResult[] {
  return [...(steps.setup === null ? [] : [steps.setup]), ...steps.commands].filter((s) => s.result === 'fail');
}

/**
 * True when at least one step failed and every one of them timed out: the case that tells
 * nothing about the code, so a second run never starts for it, and a stored result holding
 * only this case is the one `createHandoff` runs again.
 */
export function allFailedStepsTimedOut(steps: StepsFacts): boolean {
  const failed = failedSteps(steps);
  return failed.length > 0 && failed.every((s) => s.timed_out);
}

/** `path` starts with `wiki/` and does not start with `wiki/.dispatch/` (the "record path" of merge-delivery's header). */
function isRecordPath(path: string): boolean {
  return path.startsWith('wiki/') && !path.startsWith('wiki/.dispatch/');
}

/**
 * The paths that differ between two trees (or commits) and are not record
 * paths — `git diff-tree -r --name-only --no-renames -z <a> <b>`, filtered to
 * drop every path under `wiki/` except `wiki/.dispatch/`. A git failure is a
 * failure, never "no difference" (merge-delivery's point 4, point 8).
 *
 * shortcut: a change in a record path counts as covered by a passing run on a
 * tree without it, because registered commands must not read files under
 * wiki/; upgrade when main turns red from a cause under wiki/.
 */
export async function codePathsBetween(dir: string, a: string, b: string): Promise<DispatchResult<string[]>> {
  let stdout: string;
  try {
    const result = await execFile('git', ['diff-tree', '-r', '--name-only', '--no-renames', '-z', a, b], {
      cwd: dir,
      maxBuffer: 16 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to diff ${a} and ${b} in ${dir}.`, err);
  }
  const paths = stdout.split('\0').filter((p) => p.length > 0);
  return ok(paths.filter((p) => !isRecordPath(p)));
}

/**
 * The same registered steps on the merge-base of the delivery and the mother
 * repo's HEAD (the merge target). Facts only: it never touches the outcome,
 * and a baseline that cannot run is recorded with its reason, not an error.
 */
async function runBaseline(opts: RunHostValidationOpts, secretValues: ReadonlyArray<SecretValue>): Promise<ValidationBaseline> {
  const base = await execBash({
    scriptContent: 'git merge-base "$KB_DELIVERY_SHA" HEAD',
    cwd: opts.dir,
    env: { KB_DELIVERY_SHA: opts.deliverySha },
  });
  if (!base.ok) return { status: 'not_run', reason: base.message };
  const baseSha = base.data.stdout.trim();
  if (base.data.exitCode !== 0 || baseSha === '') {
    return { status: 'not_run', reason: `no merge-base of ${opts.deliverySha} and HEAD: ${base.data.stderr.trim() || 'empty output'}` };
  }
  const ran = await runRegistrySteps({ dir: opts.dir, sha: baseSha, registry: opts.registry, secretValues });
  if (!ran.ok) return { status: 'not_run', reason: ran.message };
  return { status: 'ran', base_sha: baseSha, ...ran.data };
}

/**
 * Run the registry against `deliverySha` and write the evidence JSON into
 * the implement run dir (atomic write). A failing command is evidence, not
 * an error: the result is `ok` with `outcome: 'fail'`, and the same steps then
 * also run on the base commit (`baseline`). Only a delivery run that could
 * not be carried out at all (bad runtime path, clone failure, bwrap spawn
 * failure, unwritable run dir) is a `DispatchResult` failure — and then no
 * evidence file is written, so the merge gate sees evidence as missing.
 */
/** `git show <sha>:<path>` in the mother repo; `null` when the path does not exist at that commit (or the read otherwise fails). */
async function readFileAtCommit(dir: string, sha: string, path: string): Promise<string | null> {
  try {
    const { stdout } = await execFile('git', ['show', `${sha}:${path}`], { cwd: dir, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

function isValidAcceptanceEvidence(a: unknown): boolean {
  if (a === null || typeof a !== 'object') return false;
  const x = a as Record<string, unknown>;
  const validReports = ['read', 'absent', 'unreadable', 'not_registered', 'not_run'];
  const validOutcomes = ['met', 'unmet', 'not_checked'];
  if (typeof x.report !== 'string' || !validReports.includes(x.report)) return false;
  if (typeof x.outcome !== 'string' || !validOutcomes.includes(x.outcome)) return false;
  if (!Array.isArray(x.entries)) return false;
  return x.entries.every((e) => {
    if (e === null || typeof e !== 'object') return false;
    const entry = e as Record<string, unknown>;
    return (
      typeof entry.path === 'string' &&
      typeof entry.name === 'string' &&
      Array.isArray(entry.handoffs) &&
      typeof entry.in_tree === 'boolean' &&
      typeof entry.result === 'string'
    );
  });
}

/**
 * Run the registry against `deliverySha` and write the evidence JSON into
 * the implement run dir (atomic write). A failing command is evidence, not
 * an error: the result is `ok` with `outcome: 'fail'`, and the same steps then
 * also run on the base commit (`baseline`). Only a delivery run that could
 * not be carried out at all (bad runtime path, clone failure, bwrap spawn
 * failure, unwritable run dir) is a `DispatchResult` failure — and then no
 * evidence file is written, so the merge gate sees evidence as missing.
 *
 * Before any step runs, the chain down from `deliverySha`
 * (`walkChain`) is read for every implement member's named test-evidence entries
 * (`acceptance-evidence.ts`'s `collectAcceptanceEntries`, oldest member first). A chain that
 * cannot be walked, or a member whose acceptance clause does not parse, fails this call the
 * same way an unbuildable clone does — no evidence is written. When no entry is named, no
 * `acceptance_evidence` field is added and the rest of this function is unchanged from before
 * this feature existed.
 */
export async function runHostValidation(opts: RunHostValidationOpts): Promise<DispatchResult<ValidationEvidence>> {
  // Built once per run and threaded to every step, so `stdout_tail` and
  // `stderr_tail` are scrubbed at capture. A loader failure (e.g.
  // `BAD_RECORD`) is the failure — evidence is never written from a list kb
  // could not build.
  const secretValueList = await loadKnownSecretValues(opts.dir);
  if (!secretValueList.ok) return secretValueList;

  const chainResult = await walkChain(opts.dir, opts.deliverySha);
  if (!chainResult.ok) return chainResult;
  const membersOldestFirst = [...chainResult.data.membersNewestFirst].reverse().map((m) => ({ hoId: m.hoId, acceptance: m.handoff.acceptance }));
  const collected = collectAcceptanceEntries(membersOldestFirst);
  if (!collected.ok) return collected;
  const namedEntries = collected.data;

  const startedAt = new Date().toISOString();
  const ran = await runRegistrySteps({ dir: opts.dir, sha: opts.deliverySha, registry: opts.registry, secretValues: secretValueList.data });
  if (!ran.ok) return ran;
  const { setup, commands, junit } = ran.data;
  const failed = stepsFailed(ran.data);
  // A baseline run says nothing about the code when every failed step only
  // timed out, and doubles the load at the worst moment, so it does not start for that case.
  const baseline = failed && !allFailedStepsTimedOut(ran.data) ? await runBaseline(opts, secretValueList.data) : undefined;

  let acceptanceEvidence: AcceptanceEvidence | undefined;
  if (namedEntries.length > 0) {
    let reportState: AcceptanceReportState = junit.state;
    let testcases: JUnitTestCase[] = [];
    if (junit.state === 'read') {
      const parsed = parseJUnitReport(junit.text);
      if (parsed === null) {
        reportState = 'unreadable';
      } else {
        testcases = parsed;
      }
    }
    const entries = await evaluateAcceptanceEntries({
      entries: namedEntries,
      report: reportState,
      testcases,
      readDeliveredFile: (path) => readFileAtCommit(opts.dir, opts.deliverySha, path),
    });
    acceptanceEvidence = { report: reportState, entries, outcome: computeAcceptanceOutcome(reportState, entries) };
  }

  const evidence: ValidationEvidence = {
    schema_version: 1,
    handoff_id: opts.handoffId,
    run_id: opts.runId,
    delivery_branch: opts.deliveryBranch,
    delivery_sha: opts.deliverySha,
    registry_fingerprint: validationRegistryFingerprint(opts.registry),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    setup,
    commands,
    outcome: failed ? 'fail' : 'pass',
    ...(baseline === undefined ? {} : { baseline }),
    ...(acceptanceEvidence === undefined ? {} : { acceptance_evidence: acceptanceEvidence }),
  };

  const pathCheck = validationEvidencePath(opts.dir, opts.handoffId, opts.runId);
  if (!pathCheck.ok) return pathCheck;
  const evidencePath = pathCheck.data;
  try {
    await writeJsonAtomic(evidencePath, evidence);
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write validation evidence to ${evidencePath}.`, err);
  }
  return ok(evidence);
}

function isValidBaseline(b: unknown): boolean {
  if (b === null || typeof b !== 'object') return false;
  const x = b as Record<string, unknown>;
  if (x.status === 'not_run') return typeof x.reason === 'string';
  return x.status === 'ran' && typeof x.base_sha === 'string' && Array.isArray(x.commands) && (x.setup === null || (typeof x.setup === 'object' && x.setup !== undefined));
}

/**
 * Read an evidence JSON back. `null` data = no evidence file. A file that
 * exists but does not parse into the expected shape is a failure, never
 * silently treated as absent.
 */
export async function readValidationEvidence(path: string): Promise<DispatchResult<ValidationEvidence | null>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ok(null);
    return fail('FILE_NOT_FOUND', `Failed to read validation evidence ${path}.`, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return fail('BAD_RECORD', `Malformed validation evidence JSON at ${path}.`, err);
  }
  const e = parsed as Partial<ValidationEvidence> | null;
  if (
    e === null ||
    typeof e !== 'object' ||
    e.schema_version !== 1 ||
    typeof e.run_id !== 'string' ||
    typeof e.delivery_sha !== 'string' ||
    typeof e.registry_fingerprint !== 'string' ||
    (e.outcome !== 'pass' && e.outcome !== 'fail') ||
    !Array.isArray(e.commands) ||
    (e.baseline !== undefined && !isValidBaseline(e.baseline)) ||
    (e.acceptance_evidence !== undefined && !isValidAcceptanceEvidence(e.acceptance_evidence))
  ) {
    return fail('BAD_RECORD', `Validation evidence at ${path} does not match schema_version 1.`);
  }
  return ok(e as ValidationEvidence);
}

/**
 * Shared reuse rule for `evidenceForDelivery` and `evidenceForMergeResult`: read the stored record
 * at `path` with `read`; an unreadable or malformed one is stale, logged to stderr, and `run`
 * produces and writes a fresh one. A readable stored record is kept only when `reusable` says so;
 * `reusable` may itself fail (it can compare trees with git), which counts as stale too, logged the
 * same way. Written once so the reuse rule and the stale handling are not duplicated between the two
 * callers (point 5 of merge-delivery's header).
 */
async function reuseStoredEvidenceOrRun<E>(opts: {
  path: string;
  read: (path: string) => Promise<DispatchResult<E | null>>;
  reusable: (stored: E) => Promise<DispatchResult<boolean>>;
  run: () => Promise<DispatchResult<E>>;
}): Promise<DispatchResult<E>> {
  const existing = await opts.read(opts.path);
  if (!existing.ok) {
    process.stderr.write(`[host-validation] warning: stored evidence is stale, running the validation again: ${existing.message}\n`);
  }
  const stored = existing.ok ? existing.data : null;
  if (stored !== null) {
    const reusable = await opts.reusable(stored);
    if (!reusable.ok) {
      process.stderr.write(`[host-validation] warning: stored evidence is stale, running the validation again: ${reusable.message}\n`);
    } else if (reusable.data) {
      return ok(stored);
    }
  }
  return opts.run();
}

/**
 * The one way to get host validation evidence for a delivery. Reuses the
 * evidence already in the run dir when it is for the same delivery sha AND
 * the current registry fingerprint AND it passed; otherwise runs
 * `runHostValidation` (which rewrites the file). A stored red is re-checked so
 * a flaky failure never sticks to a delivery; a stored green is never re-run.
 * The delivery pipeline step and `deriveReview` both call this. A stored file
 * that is unreadable or malformed is stale, not fatal: the host can always
 * produce the evidence again, so the cause is logged and the run rewrites it.
 */
export async function evidenceForDelivery(opts: RunHostValidationOpts): Promise<DispatchResult<ValidationEvidence>> {
  const pathCheck = validationEvidencePath(opts.dir, opts.handoffId, opts.runId);
  if (!pathCheck.ok) return pathCheck;
  return reuseStoredEvidenceOrRun<ValidationEvidence>({
    path: pathCheck.data,
    read: readValidationEvidence,
    reusable: (e) =>
      Promise.resolve(
        ok(e.outcome === 'pass' && e.delivery_sha === opts.deliverySha && e.registry_fingerprint === validationRegistryFingerprint(opts.registry)),
      ),
    run: () => runHostValidation(opts),
  });
}

function isValidMergeEvidence(b: unknown): b is MergeValidationEvidence {
  if (b === null || typeof b !== 'object') return false;
  const e = b as Partial<MergeValidationEvidence>;
  return (
    e.schema_version === 1 &&
    typeof e.run_id === 'string' &&
    typeof e.target_sha === 'string' &&
    typeof e.delivery_sha === 'string' &&
    typeof e.merge_sha === 'string' &&
    typeof e.tree === 'string' &&
    typeof e.registry_fingerprint === 'string' &&
    (e.outcome === 'pass' || e.outcome === 'fail') &&
    Array.isArray(e.commands) &&
    (e.baseline === undefined || isValidBaseline(e.baseline))
  );
}

/**
 * Read a merge-result evidence JSON back. `null` data = no evidence file. A file that exists but does
 * not parse into the expected shape is a failure, never silently treated as absent (mirrors
 * `readValidationEvidence`, kept separate since the two shapes differ).
 */
export async function readMergeValidationEvidence(path: string): Promise<DispatchResult<MergeValidationEvidence | null>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ok(null);
    return fail('FILE_NOT_FOUND', `Failed to read merge-result validation evidence ${path}.`, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return fail('BAD_RECORD', `Malformed merge-result validation evidence JSON at ${path}.`, err);
  }
  if (!isValidMergeEvidence(parsed)) {
    return fail('BAD_RECORD', `Merge-result validation evidence at ${path} does not match schema_version 1.`);
  }
  return ok(parsed);
}

/**
 * Run the registry against `opts.mergeSha` (M) and write the evidence JSON into the chain head's
 * run dir. A failing command is evidence, not an error: the result is `ok` with `outcome: 'fail'`,
 * and the same steps then also run on `opts.targetSha` (H) as `baseline` — `runRegistrySteps`
 * directly, never `runBaseline` (which runs on a merge-base, not H). Only a run that could not be
 * carried out at all is a `DispatchResult` failure, and then no evidence file is written.
 */
async function runMergeResultValidation(opts: RunMergeResultValidationOpts): Promise<DispatchResult<MergeValidationEvidence>> {
  const secretValueList = await loadKnownSecretValues(opts.dir);
  if (!secretValueList.ok) return secretValueList;
  const startedAt = new Date().toISOString();
  const ran = await runRegistrySteps({ dir: opts.dir, sha: opts.mergeSha, registry: opts.registry, secretValues: secretValueList.data });
  if (!ran.ok) return ran;
  const { setup, commands } = ran.data;
  const failed = stepsFailed(ran.data);
  let baseline: ValidationBaseline | undefined;
  // The same rule as the delivery run's baseline — not due when every
  // failed step only timed out, since main's head cannot pick the next step from that.
  if (failed && !allFailedStepsTimedOut(ran.data)) {
    const baseRan = await runRegistrySteps({ dir: opts.dir, sha: opts.targetSha, registry: opts.registry, secretValues: secretValueList.data });
    baseline = baseRan.ok ? { status: 'ran', base_sha: opts.targetSha, ...baseRan.data } : { status: 'not_run', reason: baseRan.message };
  }
  const evidence: MergeValidationEvidence = {
    schema_version: 1,
    handoff_id: opts.handoffId,
    run_id: opts.runId,
    target_sha: opts.targetSha,
    delivery_sha: opts.deliverySha,
    merge_sha: opts.mergeSha,
    tree: opts.tree,
    registry_fingerprint: validationRegistryFingerprint(opts.registry),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    setup,
    commands,
    outcome: failed ? 'fail' : 'pass',
    ...(baseline === undefined ? {} : { baseline }),
  };

  const pathCheck = validationEvidencePath(opts.dir, opts.handoffId, opts.runId, MERGE_VALIDATION_EVIDENCE_FILE);
  if (!pathCheck.ok) return pathCheck;
  try {
    await writeJsonAtomic(pathCheck.data, evidence);
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write merge-result validation evidence to ${pathCheck.data}.`, err);
  }
  return ok(evidence);
}

/**
 * The one way to get host validation evidence for a merge result (merge-delivery's point 5): evidence
 * for `opts.mergeSha`, keyed by `opts.tree` for reuse since `opts.mergeSha` is rebuilt on every call
 * while the tree only changes when a real code path differs. Reuses a stored record with
 * `outcome: 'pass'`, the same registry fingerprint, and a tree record-equal to `opts.tree`
 * (`codePathsBetween`) without running anything; any other stored record (red, another registry, a
 * genuinely different tree) is run again and rewritten; one that cannot be read or parsed, or whose
 * tree git cannot compare, is stale too and is run again, its cause logged to stderr. Only a run that
 * cannot be carried out at all returns a failure, and then no file is written.
 */
export async function evidenceForMergeResult(opts: RunMergeResultValidationOpts): Promise<DispatchResult<MergeValidationEvidence>> {
  const pathCheck = validationEvidencePath(opts.dir, opts.handoffId, opts.runId, MERGE_VALIDATION_EVIDENCE_FILE);
  if (!pathCheck.ok) return pathCheck;
  return reuseStoredEvidenceOrRun<MergeValidationEvidence>({
    path: pathCheck.data,
    read: readMergeValidationEvidence,
    reusable: async (stored) => {
      if (stored.outcome !== 'pass' || stored.registry_fingerprint !== validationRegistryFingerprint(opts.registry)) {
        return ok(false);
      }
      if (stored.tree === opts.tree) return ok(true);
      const diff = await codePathsBetween(opts.dir, stored.tree, opts.tree);
      if (!diff.ok) return diff;
      return ok(diff.data.length === 0);
    },
    run: () => runMergeResultValidation(opts),
  });
}

/** Facts from the base-commit run: which delivery-failed steps also fail there, or why it did not run. */
export type HostValidationBaselineSummary = { status: 'ran'; alsoFailing: string[] } | { status: 'not_run'; reason: string };

/** A timed-out step's facts for the response line and the merge refusals. */
export interface TimedOutStepSummary {
  name: string;
  /** True for the registry's setup step itself, identified by `evidence.setup`, never by `name`. */
  isSetup: boolean;
  limitSeconds: number;
  loadAvg1m: number;
  cpuCount: number;
}

/** One-line acceptance-evidence result carried alongside `HostValidationSummary`. */
export interface AcceptanceEvidenceSummary {
  outcome: 'met' | 'unmet' | 'not_checked';
  report: AcceptanceReportState;
  entryCount: number;
  /** Every entry whose `result` is not `pass`; meaningful when `report === 'read'`. */
  unmetEntries: { path: string; name: string; result: string }[];
}

/** One-line host validation result carried in the run result and the response doc. */
export type HostValidationSummary =
  | { status: 'pass'; commandCount: number; acceptanceEvidence?: AcceptanceEvidenceSummary }
  | {
      status: 'fail';
      failedCommands: string[];
      timedOutCommands?: TimedOutStepSummary[];
      baseline?: HostValidationBaselineSummary;
      acceptanceEvidence?: AcceptanceEvidenceSummary;
    }
  | { status: 'not_run'; reason: string };

/** Lookup of a step by name in a ran baseline (setup included). */
function baselineStep(b: Extract<ValidationBaseline, { status: 'ran' }>): (name: string) => ValidationStepResult | undefined {
  const steps = [...(b.setup === null ? [] : [b.setup]), ...b.commands];
  return (name) => steps.find((s) => s.name === name);
}

function summarizeTimedOutStep(step: ValidationStepResult, isSetup: boolean): TimedOutStepSummary {
  return {
    name: step.name,
    isSetup,
    limitSeconds: Math.round((step.timeout_ms ?? 0) / 1000),
    loadAvg1m: step.load_avg_1m ?? 0,
    cpuCount: step.cpu_count ?? 0,
  };
}

function summarizeAcceptanceEvidence(a: AcceptanceEvidence): AcceptanceEvidenceSummary {
  return {
    outcome: a.outcome,
    report: a.report,
    entryCount: a.entries.length,
    unmetEntries: a.entries.filter((e) => e.result !== 'pass').map((e) => ({ path: e.path, name: e.name, result: e.result })),
  };
}

export function summarizeValidation(evidence: ValidationEvidence): HostValidationSummary {
  const acceptanceEvidence = evidence.acceptance_evidence !== undefined ? summarizeAcceptanceEvidence(evidence.acceptance_evidence) : undefined;
  if (evidence.outcome === 'pass') {
    return { status: 'pass', commandCount: evidence.commands.length, ...(acceptanceEvidence ? { acceptanceEvidence } : {}) };
  }
  const steps = [...(evidence.setup === null ? [] : [evidence.setup]), ...evidence.commands];
  const failed = steps.filter((s) => s.result === 'fail');
  // A timed-out step is named apart from a failed one, never folded into the same list.
  const failedCommands = failed.filter((s) => !s.timed_out).map((s) => s.name);
  const timedOutCommands = failed.filter((s) => s.timed_out).map((s) => summarizeTimedOutStep(s, s === evidence.setup));
  const base: Extract<HostValidationSummary, { status: 'fail' }> = {
    status: 'fail',
    failedCommands,
    ...(timedOutCommands.length > 0 ? { timedOutCommands } : {}),
    ...(acceptanceEvidence ? { acceptanceEvidence } : {}),
  };
  const b = evidence.baseline;
  if (b === undefined) return base;
  if (b.status === 'not_run') return { ...base, baseline: b };
  const onBase = baselineStep(b);
  // The baseline note covers only the steps that actually failed.
  return { ...base, baseline: { status: 'ran', alsoFailing: failedCommands.filter((n) => onBase(n)?.result === 'fail') } };
}

/**
 * The response doc's one acceptance-evidence line, following the `Host validation:` line
 * `met`: every named test passed. `not_checked`: the registered test
 * command did not run to its end. `unmet`: either the report itself could not be read
 * (`absent`/`unreadable`/`not_registered`), or it was read but at least one named test did not
 * pass, listed with its result.
 */
export function describeAcceptanceEvidence(a: AcceptanceEvidenceSummary): string {
  if (a.outcome === 'not_checked') return 'Acceptance evidence: not checked (the test command did not run to its end).';
  if (a.outcome === 'met') return `Acceptance evidence: met (${a.entryCount} named tests).`;
  if (a.report !== 'read') return `Acceptance evidence: unmet: no readable test report (${a.report}).`;
  const list = a.unmetEntries.map((e) => `${e.path} "${e.name}" (${e.result})`).join('; ');
  return `Acceptance evidence: unmet: ${list}.`;
}

/**
 * One named entry's evidence, scoped to `handoffIds`, that the next slice, the review and the
 * merge each refuse on: the one rule shared by all three gates. `null`: nothing to refuse here -- no acceptance evidence at all, every named test passed, or the report never ran to its
 * end (`not_checked`; the timeout path answers for that case, as today). Case (a): the report
 * was read and at least one entry named by `handoffIds` did not pass (`reportUnreadable: false`).
 * Case (b): the report itself could not be read (`absent`/`unreadable`/`not_registered`) though
 * the registered test command exited green (`evidence.outcome === 'pass'`) -- every scoped entry
 * is then `not_checked`, which counts as unmet too (`reportUnreadable: true`). A red command
 * without a readable report (`evidence.outcome !== 'pass'`) answers `null` here, leaving the
 * existing `head_not_green` path to speak for it.
 */
export interface EvidenceUnmetGate {
  entries: AcceptanceEntryResult[];
  reportUnreadable: boolean;
}

export function checkAcceptanceEvidenceGate(
  evidence: Pick<ValidationEvidence, 'acceptance_evidence' | 'outcome'>,
  handoffIds: ReadonlySet<string>,
): EvidenceUnmetGate | null {
  const acceptance = evidence.acceptance_evidence;
  if (acceptance === undefined) return null;
  if (acceptance.outcome === 'met' || acceptance.outcome === 'not_checked') return null;
  const unmet = acceptance.entries.filter((entry) => entry.result !== 'pass' && entry.handoffs.some((id) => handoffIds.has(id)));
  if (unmet.length === 0) return null;
  if (acceptance.report === 'read') return { entries: unmet, reportUnreadable: false };
  if (evidence.outcome !== 'pass') return null;
  return { entries: unmet, reportUnreadable: true };
}

function describeEvidenceUnmetEntries(entries: readonly AcceptanceEntryResult[]): string {
  return entries.map((e) => `${e.path} "${e.name}" (${e.result}, named by ${e.handoffs.join(', ')})`).join('; ');
}

/**
 * The one refusal text the next slice, the review and the merge each build from
 * `checkAcceptanceEvidenceGate`'s result: every unmet entry, then the next step. Case (a): a
 * resume of the chain end's slice -- it keeps the work, starts a fresh worker, and counts no
 * fix-up. Case (b) (`gate.reportUnreadable`): the report is unreadable though the test command
 * itself passed, so the next step names the operator instead.
 */
export function evidenceUnmetRefusal(gate: EvidenceUnmetGate, opts: { slice: string; workItem: string }): string {
  const entriesText = describeEvidenceUnmetEntries(gate.entries);
  const nextStep = gate.reportUnreadable
    ? 'report to the operator: the registered test command wrote no readable JUnit report.'
    : `dispatch slice ${opts.slice} of ${opts.workItem} again with resume: true (with fixup_context when the chain end is a fix-up); ` +
      "it keeps the work, starts a fresh worker and counts no fix-up. If the fix lies outside that slice's write_scope, " +
      'the worker stops with scope_insufficient: widen the row, then dispatch the slice again. A named test is found only ' +
      'when its file holds its name as a plain string literal; a title built by it.each or a template is reported missing.';
  return `Unmet acceptance evidence: ${entriesText}. Next step: ${nextStep}`;
}

/**
 * Post-delivery step: load the registry and get evidence for the delivery.
 * Never fails the run — a validation that cannot run comes back as
 * `not_run` with its cause, for the response doc and the run result.
 */
export async function validateDelivery(opts: Omit<RunHostValidationOpts, 'registry'>): Promise<HostValidationSummary> {
  const registry = await loadValidationRegistry(opts.dir);
  if (!registry.ok) return { status: 'not_run', reason: registry.message };
  const evidence = await evidenceForDelivery({ ...opts, registry: registry.data });
  if (!evidence.ok) return { status: 'not_run', reason: evidence.message };
  return summarizeValidation(evidence.data);
}

/** In-run-dir names of the copies a derived review reads (DEC-0047 A3.3, A4.1). */
export const REVIEW_EVIDENCE_COPY = VALIDATION_EVIDENCE_FILE;
export const REVIEW_RESPONSE_COPY = 'implement-response.md';

export interface StagedReviewEvidence {
  /** Absolute path of the evidence JSON copy in the review run dir. */
  evidencePath: string;
  /** Absolute path of the implement response copy in the review run dir. */
  responsePath: string;
}

/**
 * Review dispatch (WK-0294/WK-0295, DEC-0047 A3.3 + A4.1): copy the host
 * evidence JSON and the implement response into the fresh review run dir —
 * already bound into every jail — so the reviewer reads them in both wiki
 * shapes without touching the clone tree. Applies to a derived review only
 * (code_review with a `reviewed_run` and a `reviewed_sha` stamp); anything
 * else returns `ok(null)`. The implement handoff is found from the subject
 * of the `reviewed_sha` commit (`dispatch: <handoff id>`), never from
 * `base_ref`. A derived review whose evidence or response is gone, or whose
 * `reviewed_sha` commit's subject is not a dispatch delivery, fails closed:
 * dispatching it would ask for a review without the facts the derivation
 * promised. The copies are the reviewer's; the merge gate reads only the
 * host original.
 */
export async function stageReviewEvidence(opts: {
  dir: string;
  handoff: { mode: string; base_ref: string | null; reviewed_run?: string; reviewed_sha?: string };
  runDir: string;
}): Promise<DispatchResult<StagedReviewEvidence | null>> {
  const { handoff } = opts;
  if (handoff.mode !== 'code_review' || handoff.reviewed_run === undefined || handoff.reviewed_sha === undefined) return ok(null);

  let subject: string;
  try {
    const { stdout } = await execFile('git', ['log', '-1', '--format=%s', handoff.reviewed_sha], { cwd: opts.dir });
    subject = stdout.trim();
  } catch (err) {
    return fail(
      'BAD_RECORD',
      `Derived review's reviewed_sha ${handoff.reviewed_sha} could not be read in ${opts.dir}. Next step: run dispatch (work_item and mode: code_review) again.`,
      err,
    );
  }
  const subjectMatch = DISPATCH_COMMIT_SUBJECT.exec(subject);
  if (!subjectMatch) {
    return fail(
      'BAD_RECORD',
      `Derived review's reviewed_sha ${handoff.reviewed_sha} commit subject "${subject}" is not a dispatch delivery. Next step: run dispatch (work_item and mode: code_review) again.`,
    );
  }
  const implementId = subjectMatch[1]!;

  const sourceCheck = validationEvidencePath(opts.dir, implementId, handoff.reviewed_run);
  if (!sourceCheck.ok) return sourceCheck;
  const source = sourceCheck.data;
  const evidence = await readValidationEvidence(source);
  if (!evidence.ok) return fail(evidence.error, `${evidence.message} Next step: run dispatch (work_item and mode: code_review) again for ${implementId}.`, evidence);
  if (evidence.data === null) {
    return fail('BAD_RECORD', `Derived review has no host validation evidence at ${source}; run dispatch (work_item and mode: code_review) again for ${implementId}.`);
  }
  let response: string;
  const responseSource = join(opts.dir, 'wiki', 'handoffs', `${implementId}.response.md`);
  try {
    response = await readFile(responseSource, 'utf8');
  } catch (err) {
    return fail('BAD_RECORD', `Derived review cannot stage the implement response ${responseSource}.`, err);
  }

  const staged = {
    evidencePath: join(opts.runDir, REVIEW_EVIDENCE_COPY),
    responsePath: join(opts.runDir, REVIEW_RESPONSE_COPY),
  };
  try {
    await writeJsonAtomic(staged.evidencePath, evidence.data);
    await writeFile(staged.responsePath, response, 'utf8');
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to stage review evidence into ${opts.runDir}.`, err);
  }
  return ok(staged);
}

function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}\n${text.replace(/\n$/, '')}\n${ticks}`;
}

/**
 * Facts only: the step's result on the delivery next to its result on the base commit. Never
 * written for a timed-out step: a timeout claims nothing about the code, so it
 * carries no base-commit comparison, baseline or not.
 */
function renderBaselineNote(step: ValidationStepResult, baseline: ValidationBaseline | undefined): string[] {
  if (step.result !== 'fail' || step.timed_out || baseline === undefined || baseline.status !== 'ran') return [];
  const short = baseline.base_sha.slice(0, 12);
  const onBase = baselineStep(baseline)(step.name);
  const there =
    onBase === undefined
      ? `did not run on the base commit \`${short}\``
      : `${onBase.result === 'fail' ? 'failed' : 'passed'} on the base commit \`${short}\``;
  return [`Result: failed on the delivery; ${there}.`, ''];
}

/** Facts only: the limit `timeout_ms` set, and the host's own figures when the step ended. */
function describeTimedOutStep(step: ValidationStepResult): string {
  const seconds = Math.round((step.timeout_ms ?? 0) / 1000);
  return `${step.name} timed out at its ${seconds} s limit (\`timeout_ms\`, \`wiki/.dispatch/validation.json\`); host load average (1 min) ${step.load_avg_1m}, ${step.cpu_count} CPUs at the time.`;
}

function describeTimedOutSteps(steps: readonly ValidationStepResult[]): string {
  return steps.map(describeTimedOutStep).join(' ');
}

function renderStep(step: ValidationStepResult): string[] {
  const status = step.timed_out ? 'timed out' : step.signal !== null ? `signal ${step.signal}` : `exit ${step.exit_code}`;
  const lines = [
    `#### ${step.name}: ${step.result.toUpperCase()} (${status}, ${step.duration_ms} ms${step.network ? ', network' : ''})`,
    '',
  ];
  if (step.timed_out) lines.push(describeTimedOutStep(step), '');
  lines.push(`argv: \`${JSON.stringify(step.argv)}\``, '');
  if (step.stdout_tail.length > 0) lines.push('stdout (tail):', '', fence(step.stdout_tail), '');
  if (step.stderr_tail.length > 0) lines.push('stderr (tail):', '', fence(step.stderr_tail), '');
  if (step.output_truncated) lines.push('_Output exceeded the capture bound; only the tail is shown._', '');
  return lines;
}

/**
 * WK-0306 (Resolution 1): the one teaching sentence shared by
 * `renderValidationEvidence` below and `merge-delivery.ts`'s failed-evidence
 * refusal. Triggers only when at least one registered `commands[]` step
 * failed by exit code or signal — never on a command name, never on a
 * setup-only failure (no command ran, so a test-hermeticity remedy does not
 * apply), and never on a step that only timed out (a timeout is not a test
 * failure, so the remedy does not apply there either). Defined once here
 * (rule 65: one source of truth) and imported by merge-delivery.ts rather
 * than duplicated.
 */
export const JAIL_HERMETICITY_TEACHING_SENTENCE =
  "failures may be jail-only: fix the test's host dependency or add a capability probe (jail hermeticity contract, docs/dispatch-protocol.md), then call merge-delivery again; it runs the validation again when the stored result is red";

/** True when a registered command failed by exit code or signal — never counting a step that only timed out. */
function hasFailedNonTimedOutCommand(commands: readonly ValidationStepResult[]): boolean {
  return commands.some((c) => c.result === 'fail' && !c.timed_out);
}

/**
 * The text of a refused merge-delivery gate: what failed, and the one next step. A red result whose
 * base commit passes the same steps was introduced by the delivery, so the step is a fix-up handoff;
 * a red result that also fails on the base commit, or has no baseline, is not specific to the
 * delivery, so the step is to fix the host dependency or the base. A result whose failed steps all
 * timed out says neither: a timeout is not a test failure, so it never names "introduced the
 * failure" or a fix-up — the next step is to call merge-delivery again, which runs the validation
 * again. Any other problem keeps the general step. The override is never offered as
 * a choice.
 */
export function validationGateRefusal(branch: string, problems: string[], evidence: ValidationEvidence | null): string {
  const head = `Host validation gate refused merge of ${branch}: ${problems.join('; ')}.`;
  const override = 'An override needs an explicit operator instruction.';
  if (evidence === null || evidence.outcome !== 'fail') {
    return `${head} Fix the cause and call merge-delivery again; it runs the validation again when the stored result is red, missing or stale. ${override}`;
  }
  const summary = summarizeValidation(evidence);
  const failedCommands = summary.status === 'fail' ? summary.failedCommands : [];
  const timedOutCommands = summary.status === 'fail' ? (summary.timedOutCommands ?? []) : [];
  const timedOutSteps = [...(evidence.setup === null ? [] : [evidence.setup]), ...evidence.commands].filter(
    (s) => s.result === 'fail' && s.timed_out,
  );
  const timedOutNote = timedOutCommands.length > 0 ? ` ${describeTimedOutSteps(timedOutSteps)} A timeout is not a test failure.` : '';
  if (failedCommands.length === 0 && timedOutCommands.length > 0) {
    return `${head}${timedOutNote} Next step: call merge-delivery again; it runs the validation again. If it times out again, raise timeout_ms in wiki/.dispatch/validation.json, or report to the operator. ${override}`;
  }
  const baseline = summary.status === 'fail' ? summary.baseline : undefined;
  if (baseline?.status === 'ran' && baseline.alsoFailing.length === 0) {
    return `${head}${timedOutNote} The base commit passes the same commands, so this delivery introduced the failure. Next step: dispatch with work_item, slice and fixup_context, then call merge-delivery with work_item. ${override}`;
  }
  const cause =
    baseline?.status === 'ran'
      ? `The same commands also fail on the base commit (${baseline.alsoFailing.join(', ')}), so the failure is not specific to this delivery.`
      : `The same commands did not run on the base commit (${baseline?.reason.replace(/\s+/g, ' ').trim() ?? 'no baseline recorded'}), so the failure is not known to be specific to this delivery.`;
  const teaching = hasFailedNonTimedOutCommand(evidence.commands) ? ` ${JAIL_HERMETICITY_TEACHING_SENTENCE}.` : '';
  return `${head}${timedOutNote} ${cause} Next step: fix the failing command's host dependency or the base commit, then call merge-delivery again; it runs the validation again when the stored result is red.${teaching} ${override}`;
}

/**
 * The text of a refused merge-delivery gate for the merge result (point 6 of merge-delivery's header): what failed
 * or timed out (or could not run), and the one next step. A red result whose target (`targetSha`, H) passes every
 * step the merge result failed is specific to combining the branch with main; one H also fails is not
 * specific to this branch; no baseline carries neither claim. A result whose failed steps all timed
 * out says none of that: main's head never ran, so the next step is to call
 * merge-delivery again, never a fix-up. The override is never offered as a choice. `mergeBaseSha` is
 * `null` only when `git merge-base` itself failed, in which case the combining sentence names no sha.
 */
export function mergeResultGateRefusal(opts: {
  branch: string;
  targetSha: string;
  tree: string;
  mergeBaseSha: string | null;
  evidence: MergeValidationEvidence | null;
  cause: string | null;
}): string {
  const { branch } = opts;
  const h12 = opts.targetSha.slice(0, 12);
  const t12 = opts.tree.slice(0, 12);
  const override = 'An override needs an explicit operator instruction.';
  if (opts.evidence === null) {
    return `Host validation gate refused merge of ${branch}: host validation of the merge result of ${branch} into ${h12} could not be produced: ${opts.cause ?? 'unknown cause'}. Fix the cause and call merge-delivery again. ${override}`;
  }
  const evidence = opts.evidence;
  const steps = [...(evidence.setup === null ? [] : [evidence.setup]), ...evidence.commands];
  const failedSteps = steps.filter((s) => s.result === 'fail' && !s.timed_out);
  const timedOutSteps = steps.filter((s) => s.result === 'fail' && s.timed_out);
  const failedNames = failedSteps.map((s) => s.name);
  const timedOutNames = timedOutSteps.map((s) => s.name);
  const resultParts = [
    ...(failedNames.length > 0 ? [`failed (${failedNames.join(', ')})`] : []),
    ...(timedOutNames.length > 0 ? [`timed out (${timedOutNames.join(', ')})`] : []),
  ];
  const head = `Host validation gate refused merge of ${branch}: the merge result of ${branch} into ${h12} (tree ${t12}) ${resultParts.join('; ')}; the branch head passed on its own.`;
  const timedOutNote = timedOutSteps.length > 0 ? ` ${describeTimedOutSteps(timedOutSteps)} A timeout is not a test failure.` : '';
  if (failedNames.length === 0 && timedOutSteps.length > 0) {
    return `${head}${timedOutNote} Next step: call merge-delivery again; it runs the validation again. If it times out again, raise timeout_ms in wiki/.dispatch/validation.json, or report to the operator. ${override}`;
  }
  const baseline = evidence.baseline;
  if (baseline === undefined) {
    return `${head}${timedOutNote} ${override}`;
  }
  if (baseline.status === 'not_run') {
    return `${head}${timedOutNote} The same commands did not run on main's head (${baseline.reason.replace(/\s+/g, ' ').trim()}). Next step: call merge-delivery again; it runs the validation again when the stored result is red. Report to the operator if it stays red. ${override}`;
  }
  const onBase = [...(baseline.setup === null ? [] : [baseline.setup]), ...baseline.commands];
  const alsoFailing = failedNames.filter((n) => onBase.find((s) => s.name === n)?.result === 'fail');
  if (alsoFailing.length === 0) {
    const sinceWhat = opts.mergeBaseSha === null ? "main's commits since the branch was cut" : `main's commits since ${opts.mergeBaseSha.slice(0, 12)}`;
    return (
      `${head}${timedOutNote} Main's head ${h12} passes the same commands, so the failure comes from combining this branch with ${sinceWhat}. ` +
      'Next step: dispatch with work_item, slice and fixup_context naming the failing steps and those commits, ' +
      `then call merge-delivery with work_item; when the fix belongs on main, report to the operator. ${override}`
    );
  }
  return `${head}${timedOutNote} Main's head ${h12} also fails ${alsoFailing.join(', ')}, so main is red without this branch. Next step: report to the operator, and call merge-delivery again once main is green. ${override}`;
}

/**
 * Render the evidence as markdown for the review HO (rule 45: rendered from
 * the JSON, output tails verbatim). Acceptance text is never touched (A1.5).
 */
export function renderValidationEvidence(evidence: ValidationEvidence): string {
  const lines = [
    `Host validation of \`${evidence.delivery_branch}\` at \`${evidence.delivery_sha}\` (implement run \`${evidence.run_id}\`): **${evidence.outcome.toUpperCase()}**.`,
    '',
  ];
  if (evidence.setup === null && evidence.commands.length === 0) {
    lines.push('No validation commands are registered (`wiki/.dispatch/validation.json`), so the host ran nothing.', '');
  }
  if (evidence.setup !== null) lines.push(...renderStep(evidence.setup), ...renderBaselineNote(evidence.setup, evidence.baseline));
  if (evidence.setup !== null && evidence.setup.result === 'fail') {
    // A timed-out setup reads like a timed-out command above, and this sentence
    // still says no command ran, naming which of the two happened.
    lines.push(evidence.setup.timed_out ? 'Setup timed out, so no registered command ran.' : 'Setup failed, so no registered command ran.', '');
  }
  for (const command of evidence.commands) lines.push(...renderStep(command), ...renderBaselineNote(command, evidence.baseline));
  if (evidence.baseline?.status === 'not_run') {
    lines.push(`The same steps did not run on the base commit: ${evidence.baseline.reason.replace(/\s+/g, ' ').trim()}.`, '');
  }
  if (hasFailedNonTimedOutCommand(evidence.commands)) {
    lines.push(`_${JAIL_HERMETICITY_TEACHING_SENTENCE}_`, '');
  }
  if (evidence.acceptance_evidence !== undefined) {
    const a = evidence.acceptance_evidence;
    lines.push(`#### Acceptance evidence: report ${a.report}, ${a.outcome.toUpperCase()}`, '');
    for (const entry of a.entries) {
      lines.push(
        `- \`${entry.path}\` "${entry.name}" (${entry.result}, in_tree=${entry.in_tree}, named by ${entry.handoffs.join(', ')})`,
      );
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
