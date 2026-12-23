import { resolve } from 'node:path';

import {
  FIXUP_AUTHORING_RULES,
  READING_LIST_KINDS,
  VERSION,
  checkEnvironment,
  cleanup,
  dispatch as runDispatch,
  initDispatch,
  parallelCheck,
  readingList,
  status,
  waitForRun,
} from '@kb/dispatch-core';

import type {
  CheckEnvironmentResult,
  CleanupReport,
  InitDispatchResult,
  ParallelCheckFinding,
  ReadingListKind,
  StatusResult,
  WaitForRunResult,
} from '@kb/dispatch-core';

/** `wait-for-run: <run id> <status>; elapsed <n>s of a <limit>s worker limit; heartbeat <n>s ago` on stderr — `unknown` in place of `<limit>s` when the run records no worker limit. Shared by `wait-for-run` and `dispatch --wait`'s own watch, each of which passes its own inline `onProgress` callback. */
function formatWaitProgressLine(
  runId: string,
  status: string,
  elapsedSeconds: number,
  heartbeatAgeSeconds: number,
  workerLimitSeconds: number | null,
): string {
  const limitText = workerLimitSeconds === null ? 'unknown' : `${workerLimitSeconds}s`;
  return `wait-for-run: ${runId} ${status}; elapsed ${elapsedSeconds}s of a ${limitText} worker limit; heartbeat ${heartbeatAgeSeconds}s ago`;
}

function getFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx === args.length - 1) return undefined;
  return args[idx + 1];
}

function parseCsv(value?: string): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Like `parseCsv`, but `undefined` (not `[]`) when the flag is absent — a fix-up's grant fields fall back to the original's value only then. */
function parseCsvFlag(args: string[], flag: string): string[] | undefined {
  if (!args.includes(flag)) return undefined;
  return parseCsv(getFlagValue(args, flag));
}

/** Like `getFlag`, but `undefined` (not `false`) when the flag is absent — a fix-up's `web` falls back to the original's value only then. */
function getFlagOrUndefined(args: string[], flag: string): boolean | undefined {
  return args.includes(flag) ? true : undefined;
}

const HELP_TEXT = `
kb dispatch — reviewed multi-agent dispatch protocol

Usage:
  npm run dispatch -- <command> [options]

Commands:
  check-environment          Probe host bwrap/container/writability facts
  init-dispatch              Scaffold repo-local wiki/.dispatch/ config tables
  reading-list              Read-only: the reading list for a handoff kind or a seat
  cleanup                    Clean up stale dispatch state
  status                     Show current dispatch state
  dispatch                   Run the v2 dispatch pipeline
  wait-for-run               Wait for a run to reach terminal status
  parallel-check              Whether work items (and, optionally, branches) can be built at once

Global Options:
  --help                     Show this help text
  --version                  Show version
  --verbose                  Enable verbose output

Command Options:
  check-environment
    --dir <path>             Repository root directory (defaults to cwd)

  init-dispatch
    --dir <path>             Repository root directory (required)

  reading-list                Read-only: the reading list a handoff or a seat of --kind would
                               carry (kb's default standing doc, the repository's standing docs
                               for the kind, and, with --work-item, the work item's docs entries),
                               looked up in the working tree at HEAD, plus the repository's menu.
                               Writes nothing and starts nothing.
    --dir <path>             Repository root directory (required)
    --kind <kind>            One of implement, code_review, redteam, research, explore_code,
                             planner, orchestrator, overseer (required)
    --work-item <WK-id>      Work item id whose docs frontmatter entries join the list, when given

  cleanup
    --dir <path>             Repository root directory (defaults to cwd)

  status
    --dir <path>             Repository root directory (defaults to cwd)

  dispatch                   Run the v2 dispatch pipeline (always backgrounds)
    --dir <path>             Repository root directory (required)
    dispatch takes one of four forms: --work-item alone for a slice; --work-item with
    --fixup-context for a fix-up; --work-item with --mode code_review for a review; or a job --mode
    (redteam, research or explore_code) with --title, --acceptance and --validation for a job
    with no slice or fix-up of its own.
    --work-item <WK-id>      Work item id whose "## Slices" table holds the row to build: writes
                             the handoff from that row, then starts the run. With --fixup-context,
                             a fix-up of its last unmerged delivery instead of a new build. With
                             --mode code_review, a review of its chain end instead. With a job
                             --mode, optional: the work item the job is linked to, if any
    --slice <id>             Slice row id (e.g. s1), with --work-item; required when the table has several
                             rows, else the table's one row is used. Refused together with --mode code_review
                             or a job mode
    --fixup-context <text>   With --work-item: the findings (or red-test failure) a fix-up of the work item's
                             last unmerged delivery repairs, any length; needs --work-item. The base it repairs
                             is found automatically (the work item's chain end); a work item with no
                             unmerged delivery is refused. On the fix-up's implement handoff they are the
                             task of the fix-up; they grant no write scope or other authority. Refused
                             together with --mode code_review or a job mode.
                             ${FIXUP_AUTHORING_RULES}
    --mode <mode>            code_review starts a review of the work item's chain end, with --work-item — one
                             call that finds the chain end, derives the review handoff and starts it.
                             Its only other inputs are --work-item, --model, --backend, --effort,
                             --no-preflight and --verbose; --slice, --fixup-context, --vars, or a
                             grant given with it is refused INVALID_HANDOFF, naming every one given.
                             No --work-item is refused MISSING_FIELD, naming work_item. A work item with no
                             unmerged delivery is refused BAD_RECORD, naming the work item.
                             The call waits for its own validation run
                             (bounded by the registered commands' own timeout_ms) before the review handoff
                             is written and its run started; a successful result carries review:
                             { hostValidation, evidenceRelativePath, kind, range, earlierReviewId?,
                             droppedReadFirst } in place of writeScope.
                             redteam, research or explore_code starts a job with no slice or fix-up of its own
                             instead, from --title, --acceptance and --validation (each required; a
                             missing one is refused MISSING_FIELD, naming it); it writes the handoff
                             for the same fields and starts it. It takes no
                             --slice or --fixup-context — any given is refused
                             INVALID_HANDOFF, naming every one given; a job names a linked work item, if
                             any, with --work-item. Every other refusal admission
                             gives for it (for example ENVELOPE_EXCEEDS_MODE for --web on
                             explore_code, or for --runtime-envs) is given here too, with the same code.
    --title <text>           With a job mode: the handoff title, required. Refused on every other form
    --acceptance <csv>       With a job mode: acceptance criteria, comma-separated, required. Refused
                             on every other form
    --validation <csv>       With a job mode: validation commands, comma-separated, required. Refused
                             on every other form
    --objective <text>       With a job mode: optional objective section. Refused on every other form
    --context <text>         With a job mode: optional context section. Refused on every other form
    --constraints <csv>      With a job mode: optional constraint bullets, comma-separated. Refused
                             on every other form
    --expected-output <text> With a job mode: optional expected output section. Refused on every
                             other form
    --read-first <csv>       With a job mode: optional Read First paths, comma-separated. Refused on
                             every other form
    --model <alias>          Model alias from registry (optional — resolved by HO mode when omitted).
                             Picks the model the run uses
    --backend <name>         Backend name from registry, e.g. openrouter, ollama (optional — resolved by HO mode when omitted)
    --effort <level>         Effort/reasoning level (refused if unsupported)
    --no-preflight           Skip bwrap preflight check
    --wait                   Block until the run reaches terminal status
    --json                   Print machine-readable output
    --verbose                Verbose stderr progress
    --credentials <csv>      With --work-item or a job mode: credential names granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --web                    With --work-item or a job mode: flag, the written handoff's worker needs web access (a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --runtime-envs <csv>     With --work-item or a job mode: runtime env root paths granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --data-mounts <csv>      With --work-item or a job mode: data mount paths granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --export-mounts <csv>    With --work-item or a job mode: export mount paths granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --worker-timeout-seconds <n>  With --work-item or a job mode: worker watchdog override in seconds for the written handoff (a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --vars <csv>             With --work-item, a fix-up of --work-item, or a job mode: KEY=value vars, comma-separated, written into the handoff (a fix-up copies it from the handoff it repairs when omitted). Refused together with --mode code_review
    --resolve-conflicts       With --work-item alone: resolves a conflict on its chain -- the worker starts from
                             git's merge of HEAD into the chain end and resolves the conflicted paths; a clean
                             delivery lands as a two-parent resolution commit (chain end, HEAD). Refused
                             INVALID_HANDOFF with --slice, --fixup-context, --resume, --mode or any job-only field,
                             naming both. Refused INVALID_HANDOFF when the work item has no unmerged delivery, or
                             when its chain end merges clean with HEAD -- no handoff is written either way.
    --resume                 With --work-item alone or with --fixup-context: turns the chain end's delivery back
                             into kept work (one unfinished: commit carrying its own tree and parent), then
                             resumes it through the existing kept-work path -- no fix-up counted, no planning
                             step. Refuses SLICE_NOT_READY (nothing_to_resume) when there is nothing to reopen.
                             Refused together with --mode code_review or a job mode

  wait-for-run
    --dir <path>             Repository root directory (required)
    --run-id <id>            Run ID (required for v2 runs)
    --review-id <id>         Review ID (alternative, v1 runs)
    --timeout-seconds <n>    Timeout in seconds (default: the run's worker limit + 360s, no cap;
                             0 returns the current status at once)
    --poll-interval-ms <n>   Poll interval in ms (default: 1000)
    --progress-seconds <n>   Print a progress line on stderr this often while the run is not
                             terminal (default: 900; 0 turns it off)
    --json                   No-op (output is always JSON)

    Prints one stderr line per progress tick:
      wait-for-run: <run id> <status>; elapsed <n>s of a <limit>s worker limit; heartbeat <n>s ago
    ("unknown" in place of <limit>s when the run records no worker limit). stdout stays the
    single JSON document.

    Exit codes:
      0  delivered or completed
      1  terminal failure (failed/refused/cancelled/timed_out)
      2  bad arguments
      3  watcher timeout (run still non-terminal) — the run may still be going; run the watch again
      4  state unreadable or wait error

  parallel-check              What building two or more work items (and, optionally, branches) at
                               the same time would touch. Prints one PASS or FAIL line per check,
                               its subjects and its detail; a shared or stale write path reports
                               PASS, never FAIL. Exits 0 unless a dependency link or a trial-merge
                               conflict is found. A refusal prints [<code>] <message> and exits
                               non-zero. Carries no server-stale note: use the MCP tool for that, or
                               check the work items' write scopes by hand.
    --dir <path>             Repository root directory (required)
    --work-items <csv>       Work item ids (e.g. WK-####), comma-separated
    --branches <csv>         Branch refs to trial-merge with HEAD and with each other, comma-separated
`.trim();

async function cmdCheckEnvironment(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir') ?? process.cwd();
  const result = await checkEnvironment(dir);
  if (!result.ok) {
    console.error(`Environment check failed: [${result.error}] ${result.message}`);
    return 1;
  }

  const data: CheckEnvironmentResult = result.data;
  console.log(`Checked: ${data.checkedAt}`);
  console.log(`Platform: ${data.platform}/${data.arch}`);
  console.log(`bwrap available: ${data.bwrap.available} (version=${data.bwrap.bwrapVersion ?? 'not found'}, unshare-user=${data.bwrap.unshareUserWorks})`);
  console.log(`Kernel: ${data.bwrap.kernelVersion} (apparmor userns sysctl=${data.bwrap.usernsSysctl ?? 'n/a'})`);

  const c = data.container;
  const cgroup = c.cgroup_hint ? `, cgroup=${c.cgroup_hint}` : '';
  console.log(`Container detected: ${c.detected} (k8s=${c.kubernetes_service_host}, dockerenv=${c.dockerenv}${cgroup})`);

  console.log(`HOME writable: ${data.writability.home.writable} (${data.writability.home.path ?? 'unset'})`);
  console.log(`Config dir writable: ${data.writability.config_dir.writable} (${data.writability.config_dir.path ?? 'unresolved'})`);

  console.log('');
  console.log('Route viability (what dispatch can do on this host):');
  for (const verdict of data.verdicts) {
    console.log(`  ${verdict.route}: ${verdict.viability}`);
    console.log(`    ${verdict.detail}`);
  }

  console.log('');
  console.log('Endpoint eligibility (provider-pin/ZDR-constrained backend×model pairs):');
  if (data.endpointEligibility.length === 0) {
    console.log('  (no qualifying backend×model pairs configured)');
  } else {
    for (const verdict of data.endpointEligibility) {
      console.log(`  ${verdict.backend} / ${verdict.modelAlias} (${verdict.modelId}): ${verdict.status}`);
      console.log(`    ${verdict.detail}`);
      if (verdict.ineligibilityReasons) {
        for (const reason of verdict.ineligibilityReasons) {
          console.log(`    - ${reason.reason} (endpoint_count=${reason.endpoint_count}) configure: ${reason.configure_url}`);
        }
      }
    }
  }

  console.log('');
  console.log('Host config:');
  const hc = data.hostConfig;
  console.log(`  Path: ${hc.path ?? '(unresolved)'}`);
  console.log(`  Exists: ${hc.exists}`);
  if (hc.error) {
    console.log(`  Error: ${hc.error}`);
  }
  if (hc.tablesError) {
    console.log(`  Tables error: ${hc.tablesError}`);
  }
  console.log(`  Uncovered backends: ${hc.uncoveredBackends.length > 0 ? hc.uncoveredBackends.join(', ') : '(none)'}`);
  console.log(`  Backends missing secrets_file: ${hc.backendsMissingSecretsFile.length > 0 ? hc.backendsMissingSecretsFile.join(', ') : '(none)'}`);
  console.log(`  Uncovered profiles: ${hc.uncoveredProfiles.length > 0 ? hc.uncoveredProfiles.join(', ') : '(none)'}`);
  console.log(`  Missing secrets files: ${hc.missingSecretsFiles.length > 0 ? hc.missingSecretsFiles.join(', ') : '(none)'}`);
  return 0;
}

async function cmdInitDispatch(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');

  if (!dir) {
    console.error('Error: --dir is required');
    return 1;
  }

  const result = await initDispatch({ dir });
  if (!result.ok) {
    console.error(`Init dispatch failed: [${result.error}] ${result.message}`);
    return 1;
  }

  const data: InitDispatchResult = result.data;
  console.log(`Scaffolded wiki/.dispatch/`);
  console.log(`  Created: ${data.created.length > 0 ? data.created.join(', ') : '(none — already present)'}`);
  if (data.updated.length > 0) {
    console.log(`  Updated: ${data.updated.join(', ')}`);
  }
  console.log(`Host config: ${data.hostConfig.path} (${data.hostConfig.created ? 'created' : 'already present'})`);
  return 0;
}

async function cmdReadingList(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');
  const kind = getFlagValue(args, '--kind');
  const workItem = getFlagValue(args, '--work-item');

  if (!dir) {
    console.error('Error: --dir is required');
    return 1;
  }
  if (!kind) {
    console.error(`Error: --kind is required; must be one of ${READING_LIST_KINDS.join(', ')}`);
    return 1;
  }
  if (!(READING_LIST_KINDS as readonly string[]).includes(kind)) {
    console.error(`Error: --kind must be one of ${READING_LIST_KINDS.join(', ')}; got ${kind}`);
    return 1;
  }

  const result = await readingList({ dir, kind: kind as ReadingListKind, work_item: workItem });
  if (!result.ok) {
    console.log(JSON.stringify({ ok: false, error: result.error, message: result.message }, null, 2));
    return 1;
  }

  console.log(JSON.stringify(result.data, null, 2));
  return 0;
}

/**
 * The job fields (`--title`, `--acceptance`, `--validation`, the text flags, `--vars`): parsed
 * once here, read by `dispatch` through its one CLI parser. `--work-item` is parsed separately
 * (it is shared with the slice/fix-up/review forms). `acceptance`/`validation` come back
 * `undefined` (not `[]`) when the flag is absent, the same way `parseCsvFlag` already does for
 * a grant, so a caller that omits them is told `MISSING_FIELD` downstream instead of silently
 * getting an empty list.
 */
function parseJobFields(args: string[]): {
  title: string | undefined;
  acceptance: string[] | undefined;
  validation: string[] | undefined;
  read_first: string[] | undefined;
  objective: string | undefined;
  constraints: string[] | undefined;
  expected_output: string | undefined;
  context: string | undefined;
  vars: string[] | undefined;
} {
  const acceptance = parseCsv(getFlagValue(args, '--acceptance'));
  const validation = parseCsv(getFlagValue(args, '--validation'));
  return {
    title: getFlagValue(args, '--title'),
    acceptance: acceptance.length > 0 ? acceptance : undefined,
    validation: validation.length > 0 ? validation : undefined,
    read_first: parseCsvFlag(args, '--read-first'),
    objective: getFlagValue(args, '--objective'),
    constraints: parseCsvFlag(args, '--constraints'),
    expected_output: getFlagValue(args, '--expected-output'),
    context: getFlagValue(args, '--context'),
    vars: parseCsvFlag(args, '--vars'),
  };
}

async function cmdCleanup(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir') ?? process.cwd();
  const verbose = getFlag(args, '--verbose');

  const result = await cleanup({ dir, verbose });
  if (!result.ok) {
    console.error(`Cleanup failed: [${result.error}] ${result.message}`);
    return 1;
  }

  const report: CleanupReport = result.data;
  console.log('Cleanup complete.');
  console.log(`  Orphan reviews removed:   ${report.orphanReviews.length}`);
  console.log(`  Orphan runs removed:      ${report.orphanRuns.length}`);
  console.log(`  Cancelled runs removed:   ${report.cancelledRuns.length}`);
  console.log(`  Superseded runs removed:  ${report.supersededRuns.length}`);
  console.log(`  Stale tokens recovered:   ${report.staleTokens.length}`);
  console.log(`  Expired tokens removed:   ${report.expiredTokens.length}`);
  console.log(`  Total removed:            ${report.totalRemoved}`);
  console.log(`  Skipped (could not remove): ${report.skipped.length}`);
  for (const entry of report.skipped) {
    console.log(`    ${entry.path}: ${entry.error}`);
  }
  return 0;
}

async function cmdStatus(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir') ?? process.cwd();
  const result = await status(dir);
  if (!result.ok) {
    console.error(`Status failed: [${result.error}] ${result.message}`);
    return 1;
  }

  const data: StatusResult = result.data;
  console.log(`Dispatch status for: ${resolve(data.repoRoot)}\n`);
  console.log(`Pending reviews: ${data.pending.length}`);
  console.log(`Active launches: ${data.launching.length}`);
  console.log(`Stale launching tokens: ${data.staleLaunching.length}`);
  console.log(`Consumed tokens: ${data.consumed.length}`);
  console.log(`Rejected tokens: ${data.rejected.length}`);
  console.log(`Runs in repo: ${data.runCount}`);
  console.log(`Review bundles in repo: ${data.reviewCount}`);

  if (data.runs && data.runs.length > 0) {
    console.log(`\nRuns (${data.runs.length}):`);
    for (const run of data.runs) {
      const runtime = run.runtimeSeconds !== null ? `${Math.round(run.runtimeSeconds)}s` : '-';
      const hbAge = run.heartbeatAgeSeconds !== null ? `${Math.round(run.heartbeatAgeSeconds)}s` : '-';
      const stale = run.stale ? ' STALE' : '';
      const delivery = run.deliveryStatus ? ` delivery=${run.deliveryStatus}` : '';
      const branch = run.branch ? ` branch=${run.branch}` : '';
      console.log(`  ${run.runId} [${run.status}] ${run.handoffId} model=${run.model ?? '-'} runtime=${runtime} hb_age=${hbAge}${stale}${delivery}${branch}`);
      if (run.turnCount !== null && run.turnCount > 0) {
        const activity = run.lastActivityAt ? ` last_activity=${run.lastActivityAt}` : '';
        console.log(`    turns=${run.turnCount}${activity}`);
      }
      if (run.filesTouched && run.filesTouched.length > 0) {
        console.log(`    files_touched: ${run.filesTouched.join(', ')}`);
      }
      if (run.logTail && run.logTail.length > 0) {
        for (const line of run.logTail) {
          console.log(`    | ${line}`);
        }
      }
    }
  }

  return 0;
}

const DISPATCH_MODES = ['code_review', 'redteam', 'research', 'explore_code'] as const;

async function cmdDispatch(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');
  const workItem = getFlagValue(args, '--work-item');
  const slice = getFlagValue(args, '--slice');
  const fixupContext = getFlagValue(args, '--fixup-context');
  const mode = getFlagValue(args, '--mode');
  const job = parseJobFields(args);
  const model = getFlagValue(args, '--model') || undefined;
  const backend = getFlagValue(args, '--backend') || undefined;
  const effort = getFlagValue(args, '--effort');
  const noPreflight = getFlag(args, '--no-preflight');
  const verbose = getFlag(args, '--verbose');
  const json = getFlag(args, '--json');
  const wait = getFlag(args, '--wait');
  const resume = getFlagOrUndefined(args, '--resume');
  const resolveConflicts = getFlagOrUndefined(args, '--resolve-conflicts');
  const workerTimeoutSeconds = getFlagValue(args, '--worker-timeout-seconds');

  if (!dir) {
    console.error('Error: --dir is required');
    return 1;
  }
  if (mode !== undefined && !(DISPATCH_MODES as readonly string[]).includes(mode)) {
    console.error(`Error: --mode must be one of ${DISPATCH_MODES.join(', ')}; got ${mode}`);
    return 1;
  }

  const result = await runDispatch({
    dir, work_item: workItem, slice, fixup_context: fixupContext,
    mode: mode as (typeof DISPATCH_MODES)[number] | undefined,
    title: job.title,
    acceptance: job.acceptance,
    validation: job.validation,
    read_first: job.read_first,
    objective: job.objective,
    constraints: job.constraints,
    expected_output: job.expected_output,
    context: job.context,
    model, backend, effort,
    preflight: !noPreflight, verbose,
    credentials: parseCsvFlag(args, '--credentials'),
    web: getFlagOrUndefined(args, '--web'),
    runtime_envs: parseCsvFlag(args, '--runtime-envs'),
    data_mounts: parseCsvFlag(args, '--data-mounts'),
    export_mounts: parseCsvFlag(args, '--export-mounts'),
    worker_timeout_seconds: workerTimeoutSeconds === undefined ? undefined : Number(workerTimeoutSeconds),
    vars: job.vars,
    resume,
    resolve_conflicts: resolveConflicts,
  });
  if (!result.ok) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: result.error, message: result.message }, null, 2));
    } else {
      console.error(`Dispatch failed: [${result.error}] ${result.message}`);
    }
    return 1;
  }

  if (json) {
    console.log(JSON.stringify(result.data, null, 2));
  } else {
    console.log(`Dispatch started.`);
    console.log(`  Run ID:    ${result.data.runId}`);
    console.log(`  Handoff:   ${result.data.handoffId}`);
    console.log(`  Model:     ${result.data.model}`);
    console.log(`  State:     ${result.data.statePath}`);
    console.log(`  Log:       ${result.data.logPath}`);
    console.log(`  Response:  ${result.data.responsePath}`);
  }

  if (wait) {
    // --wait chains wait-for-run with no explicit timeout (a blocking primitive for
    // live-gate/debug use — S1's ruling 1 keeps `dispatch` itself always-background).
    // waitForRun derives its own deadline from the run's resolved worker limit + 360s.
    const waitResult = await waitForRun({
      dir, runId: result.data.runId,
      onProgress: (progress) => {
        console.error(formatWaitProgressLine(progress.runId, progress.status, progress.elapsedSeconds, progress.heartbeatAgeSeconds, progress.workerLimitSeconds));
      },
    });
    if (!waitResult.ok) {
      console.error(`Wait failed: [${waitResult.error}] ${waitResult.message}`);
      return 1;
    }
    if (json) {
      console.log(JSON.stringify(waitResult.data, null, 2));
    } else {
      // s1-rulings ruling 10: a delivery refusal is DATA, not a launch failure —
      // print the outcome and keep exit 0; the response doc's `outcome` field
      // (and --json's full envelope) carry the orchestration signal.
      console.log(`Dispatch completed. Outcome: ${(waitResult.data as any).status ?? 'unknown'}`);
    }
  }

  return 0;
}

/** Terminal statuses that count as a successful run for wait-for-run's exit code. */
const SUCCESS_RUN_STATUSES = new Set(['delivered', 'completed']);

/**
 * wait-for-run's exit code reflects the run's terminal status, not merely
 * whether the wait itself completed without error: `delivered`/`completed`
 * exit 0; `failed`/`refused`/`timed_out`/`cancelled` (or any other
 * non-success status) exit 1 — so a caller chaining on `$?` sees the run's
 * outcome, not just "the wait didn't error."
 */
function exitCodeForRunStatus(status: string): number {
  return SUCCESS_RUN_STATUSES.has(status) ? 0 : 1;
}

/** Mirrors wait.ts's TERMINAL_STATUSES_V2, which isn't exported — checked CLI-side (WK-0153). */
const TERMINAL_RUN_STATUSES = new Set(['delivered', 'completed', 'failed', 'refused', 'cancelled', 'timed_out']);

async function cmdWaitForRun(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');
  const runId = getFlagValue(args, '--run-id');
  const reviewId = getFlagValue(args, '--review-id');
  const timeoutSecondsRaw = getFlagValue(args, '--timeout-seconds');
  const pollIntervalMsRaw = getFlagValue(args, '--poll-interval-ms');
  const progressSecondsRaw = getFlagValue(args, '--progress-seconds');
  const json = getFlag(args, '--json'); // no-op alias for one release — output is always JSON (D4 ruling)

  if (!dir || (!runId && !reviewId)) {
    console.log(JSON.stringify({ ok: false, error: 'BAD_ARGS' }));
    return 2;
  }

  const result = await waitForRun({
    dir,
    runId,
    reviewId,
    timeoutSeconds: timeoutSecondsRaw !== undefined ? Number(timeoutSecondsRaw) : undefined,
    pollIntervalMs: pollIntervalMsRaw !== undefined ? Number(pollIntervalMsRaw) : undefined,
    onProgress: (progress) => {
      console.error(formatWaitProgressLine(progress.runId, progress.status, progress.elapsedSeconds, progress.heartbeatAgeSeconds, progress.workerLimitSeconds));
    },
    ...(progressSecondsRaw !== undefined ? { progressIntervalMs: Number(progressSecondsRaw) * 1000 } : {}),
  });

  if (!result.ok) {
    console.log(JSON.stringify({ ok: false, error: 'STATE_UNREADABLE' }));
    return 4;
  }

  const data: WaitForRunResult = result.data;

  if (!TERMINAL_RUN_STATUSES.has(data.status)) {
    console.log(JSON.stringify({ ok: false, error: 'WATCH_TIMEOUT', status: data.status }));
    return 3;
  }

  console.log(JSON.stringify(data, null, 2));
  return exitCodeForRunStatus(data.status);
}

function printParallelCheckFinding(finding: ParallelCheckFinding): void {
  console.log(`${finding.pass ? 'PASS' : 'FAIL'} ${finding.check} ${finding.subjects.join(' ')}: ${finding.detail}`);
}

async function cmdParallelCheck(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');
  if (!dir) {
    console.error('Error: --dir is required');
    return 1;
  }
  const workItems = parseCsv(getFlagValue(args, '--work-items'));
  const branches = parseCsv(getFlagValue(args, '--branches'));

  const result = await parallelCheck({ dir, workItems, branches });
  if (!result.ok) {
    console.error(`[${result.error}] ${result.message}`);
    return 1;
  }

  for (const finding of result.data.checks) {
    printParallelCheckFinding(finding);
  }
  return result.data.passed ? 0 : 1;
}

export async function run(args: string[]): Promise<number> {
  const showHelp = getFlag(args, '--help') || getFlag(args, '-h');
  const showVersion = getFlag(args, '--version') || getFlag(args, '-v');

  if (showVersion) {
    console.log(`kb dispatch v${VERSION}`);
    return 0;
  }

  const command = args.find((arg) => !arg.startsWith('-'));
  if (showHelp || !command) {
    console.log(HELP_TEXT);
    return 0;
  }

  let exitCode: number;
  switch (command) {
    case 'check-environment':
      exitCode = await cmdCheckEnvironment(args);
      break;
    case 'init-dispatch':
      exitCode = await cmdInitDispatch(args);
      break;
    case 'reading-list':
      exitCode = await cmdReadingList(args);
      break;
    case 'cleanup':
      exitCode = await cmdCleanup(args);
      break;
    case 'status':
      exitCode = await cmdStatus(args);
      break;
    case 'dispatch':
      exitCode = await cmdDispatch(args);
      break;
    case 'wait-for-run':
      exitCode = await cmdWaitForRun(args);
      break;
    case 'parallel-check':
      exitCode = await cmdParallelCheck(args);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      console.error('Run with --help to see available commands.');
      return 1;
  }

  return exitCode;
}
