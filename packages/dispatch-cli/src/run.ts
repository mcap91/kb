import { resolve } from 'node:path';

import {
  FIXUP_AUTHORING_RULES,
  VERSION,
  checkEnvironment,
  cleanup,
  createHandoff,
  dispatch as runDispatch,
  initDispatch,
  restamp,
  status,
  waitForRun,
} from '@kb/dispatch-core';

import type {
  CheckEnvironmentResult,
  CleanupReport,
  CreateHandoffResult,
  InitDispatchResult,
  RestampResult,
  StatusResult,
  V2HandoffMode,
  WaitForRunResult,
} from '@kb/dispatch-core';

/** `wait-for-run: <run id> <status>; elapsed <n>s of a <limit>s worker limit; heartbeat <n>s ago` on stderr — `unknown` in place of `<limit>s` when the run records no worker limit. Shared by `wait-for-run` and `dispatch --wait`'s own watch, each of which passes its own inline `onProgress` callback. */
function formatWaitProgressLine(
  runId: string,
  status: string,
  elapsedSecs: number,
  heartbeatAgeSecs: number,
  workerLimitSecs: number | null,
): string {
  const limitText = workerLimitSecs === null ? 'unknown' : `${workerLimitSecs}s`;
  return `wait-for-run: ${runId} ${status}; elapsed ${elapsedSecs}s of a ${limitText} worker limit; heartbeat ${heartbeatAgeSecs}s ago`;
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
  create-handoff             Create a repo-local HO handoff
  cleanup                    Clean up stale dispatch state
  status                     Show current dispatch state
  dispatch                   Run the v2 dispatch pipeline
  wait-for-run               Wait for a run to reach terminal status
  restamp                    Set an HO's base_sha (and base_wiki_sha) to current HEAD

Global Options:
  --help                     Show this help text
  --version                  Show version
  --verbose                  Enable verbose output

Command Options:
  check-environment
    --dir <path>             Repository root directory (defaults to cwd)

  init-dispatch
    --dir <path>             Repository root directory (required)

  create-handoff
    --dir <path>             Repository root directory (required)
    --subject <text>         Handoff subject (required)
    --allowed-agents <csv>   Allowed agents, comma-separated (required)
    An implement handoff is always generated from a slice: pass --wk and --slice (a fix-up adds
    --base-ref and --fixup-context). The work item needs a "## Slices" table; one row is enough.
    --title <text>           Handoff title (required; defaults to the slice title with --slice)
    --mode <mode>            implement | code_review | redteam | research | explore_code (required; defaults to implement with --slice; implement needs --wk and --slice)
    --acceptance <csv>       Acceptance criteria, comma-separated (required without --slice; not for implement)
    --validation <csv>       Validation commands, comma-separated (required without --slice; not for implement)
    --wk <WK-id>             Generate from a slice of this work item's ## Slices table (needs --slice)
    --slice <id>             Slice row id, e.g. s1 (needs --wk); derives write scope, validation,
                             read-first, objective and acceptance, so those flags are refused with it.
                             Objective and acceptance are copied from the work item's "### Slice <id>"
                             section (task text; "#### Acceptance" list), with the work item objective
                             as context. A table with several rows and no such section is refused
    --timeout-secs <n>       Optional worker watchdog override in seconds (positive integer; omitted = the repo's
                             limits.json default_worker_timeout_secs, else the 3600s built-in default)
    --work-item <WK-id>      Optional linked work item
    --write-scope <csv>      Optional write scope paths
    --read-first <csv>       Optional Read First paths
    --objective <text>       Optional objective section
    --constraints <csv>      Optional constraint bullets
    --expected-output <text> Optional expected output section
    --context <text>         Optional context section
    --web                    Optional flag: worker needs web access
    --credentials <csv>      Optional credential names, comma-separated
    --data-mounts <csv>      Optional data mount paths, comma-separated
    --export-mounts <csv>    Optional export mount paths, comma-separated
    --runtime-envs <csv>     Optional runtime env root paths, comma-separated (implement-mode only)
    --base-ref <ref>         Base ref: a fix-up's dispatch/<id>, or the base of a handoff with explicit
                             fields; code sets the base of a slice
    --fixup-context <text>   Optional review findings (or red-test failure) a fix-up handoff repairs, any length; needs --base-ref dispatch/<id>.
                             On an implement handoff they are the task of the fix-up; they grant no write scope or other authority.
                             ${FIXUP_AUTHORING_RULES}
                             A fix-up copies --runtime-envs, --vars, --data-mounts, --export-mounts, --credentials, --web
                             and --timeout-secs from the handoff --base-ref names, for any of those this call omits; one
                             given here, even empty or false, replaces that field whole instead.
    --vars <csv>             Optional KEY=value vars, comma-separated

  cleanup
    --dir <path>             Repository root directory (defaults to cwd)

  status
    --dir <path>             Repository root directory (defaults to cwd)

  dispatch                   Run the v2 dispatch pipeline (always backgrounds)
    --dir <path>             Repository root directory (required)
    dispatch takes one of four forms, or --handoff: --wk alone for a slice; --wk with
    --fixup-context for a fix-up; --wk with --mode code_review for a review; or a job --mode
    (redteam, research or explore_code) with --title, --acceptance and --validation for a job
    with no work item of its own.
    --handoff <rel-path>     Relative path to handoff file. Takes no other input than --model,
                             --backend, --effort, --no-preflight and --verbose; any other flag
                             given with it (a grant or a job flag included) is refused
    --wk <WK-id>             Work item id in place of --handoff: writes the handoff from its "## Slices"
                             row, then starts the run. With --fixup-context, a fix-up of its last
                             unmerged delivery instead of a new build. With --mode code_review, a
                             review of its chain end instead. Refused together with a job --mode
    --slice <id>             Slice row id (e.g. s1), with --wk; required when the table has several
                             rows, else the table's one row is used. Refused together with --mode code_review
                             or a job mode
    --fixup-context <text>   With --wk: the findings (or red-test failure) a fix-up of the work item's
                             last unmerged delivery repairs, any length; needs --wk. The base it repairs
                             is found automatically (the work item's chain end); a work item with no
                             unmerged delivery is refused. On the fix-up's implement handoff they are the
                             task of the fix-up; they grant no write scope or other authority. Refused
                             together with --mode code_review or a job mode.
                             ${FIXUP_AUTHORING_RULES}
    --mode <mode>            code_review starts a review of the work item's chain end, with --wk — one
                             call where derive-review + dispatch takes two today. Its only other inputs
                             are --wk, --model, --backend, --effort, --no-preflight and --verbose;
                             --slice, --fixup-context, --vars, or a grant given with it is refused
                             INVALID_HANDOFF, naming every one given. No --wk is refused MISSING_FIELD,
                             naming wk; --handoff given with it is refused INVALID_HANDOFF, naming both. A
                             work item with no unmerged delivery is refused BAD_RECORD, naming the work
                             item; two chain ends are refused SLICE_NOT_READY (detail.reason
                             two_chain_heads). The call waits for derive-review's own validation run
                             (bounded by the registered commands' own timeout_ms) before the review handoff
                             is written and its run started; a successful result carries review:
                             { hostValidation, evidenceRelativePath, kind, range, earlierReviewId?,
                             droppedReadFirst } in place of writeScope.
                             redteam, research or explore_code starts a job with no work item of its own
                             instead, from --title, --acceptance and --validation (each required; a
                             missing one is refused MISSING_FIELD, naming it); it writes the handoff
                             create-handoff writes for the same fields (subject the title, allowed_agents
                             the named model, or '*' with none named) and starts it. It takes no
                             --handoff, --wk, --slice or --fixup-context — any given is refused
                             INVALID_HANDOFF, naming every one given; a job names a linked work item, if
                             any, with --work-item, never --wk. Every other refusal create-handoff and
                             admission give for it (for example ENVELOPE_EXCEEDS_MODE for --web on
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
    --work-item <WK-id>      With a job mode: the work item the job is linked to, if any. Refused on
                             every other form
    --model <alias>          Model alias from registry (optional — resolved by HO mode when omitted).
                             With --wk or a job mode, also names the written handoff's allowed_agents ('*' when omitted)
    --backend <name>         Backend name from registry, e.g. openrouter, ollama (optional — resolved by HO mode when omitted)
    --effort <level>         Effort/reasoning level (refused if unsupported)
    --no-preflight           Skip bwrap preflight check
    --wait                   Block until the run reaches terminal status
    --json                   Print machine-readable output
    --verbose                Verbose stderr progress
    --credentials <csv>      With --wk or a job mode: credential names granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --web                    With --wk or a job mode: flag, the written handoff's worker needs web access (a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --runtime-envs <csv>     With --wk or a job mode: runtime env root paths granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --data-mounts <csv>      With --wk or a job mode: data mount paths granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --export-mounts <csv>    With --wk or a job mode: export mount paths granted to the written handoff, comma-separated (empty when omitted; a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --timeout-secs <n>       With --wk or a job mode: worker watchdog override in seconds for the written handoff (a fix-up copies it from the handoff it repairs instead). Refused together with --mode code_review
    --vars <csv>             With --wk, a fix-up of --wk, or a job mode: KEY=value vars, comma-separated, written into the handoff (a fix-up copies it from the handoff it repairs when omitted). Refused together with --mode code_review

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

  restamp
    --dir <path>             Repository root directory (required)
    --handoff <rel-path>     Relative path to handoff file (required)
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

/**
 * The job fields (`--title`, `--acceptance`, `--validation`, the text flags, `--work-item`,
 * `--vars`): parsed once here, read by both `create-handoff` and `dispatch` — one CLI parser,
 * not two. `acceptance`/`validation` come back `undefined` (not `[]`) when the flag is absent,
 * the same way `parseCsvFlag` already does for a grant, so a caller that omits them is told
 * `MISSING_FIELD` downstream instead of silently getting an empty list.
 */
function parseJobFields(args: string[]): {
  title: string | undefined;
  acceptance: string[] | undefined;
  validation: string[] | undefined;
  work_item: string | undefined;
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
    work_item: getFlagValue(args, '--work-item'),
    read_first: parseCsvFlag(args, '--read-first'),
    objective: getFlagValue(args, '--objective'),
    constraints: parseCsvFlag(args, '--constraints'),
    expected_output: getFlagValue(args, '--expected-output'),
    context: getFlagValue(args, '--context'),
    vars: parseCsvFlag(args, '--vars'),
  };
}

async function cmdCreateHandoff(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');
  const subject = getFlagValue(args, '--subject');
  const allowedAgents = parseCsv(getFlagValue(args, '--allowed-agents'));
  const mode = getFlagValue(args, '--mode');
  const job = parseJobFields(args);

  const wk = getFlagValue(args, '--wk');
  const slice = getFlagValue(args, '--slice');
  const fromSlice = wk !== undefined || slice !== undefined;
  const timeoutSecs = getFlagValue(args, '--timeout-secs');

  if (!dir || !subject || allowedAgents.length === 0) {
    console.error('Error: --dir, --subject, and --allowed-agents are required');
    return 1;
  }
  if (!fromSlice && (!job.title || !mode || !job.acceptance || !job.validation)) {
    console.error('Error: --title, --mode, --acceptance, and --validation are required (or --wk and --slice)');
    return 1;
  }

  const result = await createHandoff({
    dir,
    title: job.title,
    subject,
    allowed_agents: allowedAgents,
    mode: mode as V2HandoffMode | undefined,
    wk,
    slice,
    work_item: job.work_item,
    area: getFlagValue(args, '--area'),
    initiative: getFlagValue(args, '--initiative'),
    write_scope: parseCsv(getFlagValue(args, '--write-scope')),
    read_first: job.read_first,
    objective: job.objective,
    constraints: job.constraints,
    expected_output: job.expected_output,
    context: job.context,
    acceptance: job.acceptance,
    validation: job.validation,
    web: getFlagOrUndefined(args, '--web'),
    credentials: parseCsvFlag(args, '--credentials'),
    data_mounts: parseCsvFlag(args, '--data-mounts'),
    export_mounts: parseCsvFlag(args, '--export-mounts'),
    runtime_envs: parseCsvFlag(args, '--runtime-envs'),
    base_ref: getFlagValue(args, '--base-ref'),
    fixup_context: getFlagValue(args, '--fixup-context'),
    vars: job.vars,
    timeout_secs: timeoutSecs === undefined ? undefined : Number(timeoutSecs),
  });

  if (!result.ok) {
    console.error(`Create handoff failed: [${result.error}] ${result.message}`);
    return 1;
  }

  const data: CreateHandoffResult = result.data;
  console.log(`Created ${data.handoffId}`);
  console.log(`  Path: ${data.handoffRelativePath}`);
  return 0;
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
      const runtime = run.runtimeSecs !== null ? `${Math.round(run.runtimeSecs)}s` : '-';
      const hbAge = run.heartbeatAgeSecs !== null ? `${Math.round(run.heartbeatAgeSecs)}s` : '-';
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
  const handoff = getFlagValue(args, '--handoff');
  const wk = getFlagValue(args, '--wk');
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
  const timeoutSecs = getFlagValue(args, '--timeout-secs');

  if (!dir) {
    console.error('Error: --dir is required');
    return 1;
  }
  if (mode !== undefined && !(DISPATCH_MODES as readonly string[]).includes(mode)) {
    console.error(`Error: --mode must be one of ${DISPATCH_MODES.join(', ')}; got ${mode}`);
    return 1;
  }

  const result = await runDispatch({
    dir, handoff, wk, slice, fixup_context: fixupContext,
    mode: mode as (typeof DISPATCH_MODES)[number] | undefined,
    title: job.title,
    acceptance: job.acceptance,
    validation: job.validation,
    work_item: job.work_item,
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
    timeout_secs: timeoutSecs === undefined ? undefined : Number(timeoutSecs),
    vars: job.vars,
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
        console.error(formatWaitProgressLine(progress.runId, progress.status, progress.elapsedSecs, progress.heartbeatAgeSecs, progress.workerLimitSecs));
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
      console.error(formatWaitProgressLine(progress.runId, progress.status, progress.elapsedSecs, progress.heartbeatAgeSecs, progress.workerLimitSecs));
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

async function cmdRestamp(args: string[]): Promise<number> {
  const dir = getFlagValue(args, '--dir');
  const handoff = getFlagValue(args, '--handoff');

  if (!dir || !handoff) {
    console.error('Error: --dir and --handoff are required');
    return 1;
  }

  const result = await restamp({ dir, handoff });
  if (!result.ok) {
    console.error(`Restamp failed: [${result.error}] ${result.message}`);
    return 1;
  }

  const data: RestampResult = result.data;
  console.log(`Restamped ${data.handoffId}`);
  console.log(`  base_sha: ${data.base_sha}`);
  if (data.base_wiki_sha) {
    console.log(`  base_wiki_sha: ${data.base_wiki_sha}`);
  }
  return 0;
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
    case 'create-handoff':
      exitCode = await cmdCreateHandoff(args);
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
    case 'restamp':
      exitCode = await cmdRestamp(args);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      console.error('Run with --help to see available commands.');
      return 1;
  }

  return exitCode;
}
