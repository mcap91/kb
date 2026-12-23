import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { fail, FIXUP_AUTHORING_RULES, V2_REFUSAL_CODES, type DispatchBackgroundOpts, type DispatchBackgroundResult, type DispatchResult } from '@kb/dispatch-core';
import { DEFAULT_SRC_DIRS, fingerprintSources, scopeOverlapWarnings, type SourceFingerprint } from './code-freshness.js';
import { HEADLESS_WATCH, buildTools } from './tools.js';

/**
 * Shape an unexpected handler throw into a parseable error envelope.
 *
 * Mirrors the `{ ok: false, error, message }` shape dispatch-core returns for handled
 * failures, so MCP callers parse expected and unexpected errors the same way instead
 * of receiving a raw `Error: <internal>` string that leaks implementation detail.
 */
export function toErrorEnvelope(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const envelope: Record<string, unknown> = { ok: false, error: 'INTERNAL_ERROR', message };
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(envelope, null, 2),
      },
    ],
    isError: true as const,
  };
}

// WK-0046 T15: advertise side-effects and audience so an agent can distinguish routine
// read tools from operator-setup / execution tools. Kept name-keyed here so the
// declarations in tools.ts stay lean; update these sets when adding a tool.
const READ_ONLY = new Set(['status', 'reading-list', 'parallel-check']);
const OPERATOR_ONLY = new Set(['init-dispatch', 'dispatch', 'merge-delivery', 'stop-run']);
const DESTRUCTIVE = new Set(['cleanup', 'dispatch', 'merge-delivery', 'stop-run']);

// WK-0046-style MCP instructions (PLN-0004 S1 Wave 3, s1-rulings ruling 8): built
// at startup from in-process constants only — pure/static, no probes, no I/O. Boot
// probes are rejected (wsl.exe latency on every connect, duplicating
// check-environment's own lazy/cached probing); lazy is rejected too (instructions
// ship in the MCP initialize handshake, so they must exist at connect time).
export const REFERENCE_URI = 'kb-dispatch://reference';

export const INSTRUCTIONS = [
  '## kb-dispatch: the loop',
  '',
  '1. `dispatch` with `work_item` (+ `slice`); code chains each later slice on the last delivery; run its `watch` command in the background (headless: see `dispatch`). Read its response doc.',
  "2. The response carries a `Host validation:` line. Never run tests yourself. Chain the next slice only on green.",
  '3. After the last slice: `dispatch` with `work_item` and `mode: code_review`; no review before that.',
  '4. Judge each finding by the judgment rule in the orchestrator role. Do not ask the operator to approve a fix-up.',
  '   - Any `fix`: step 1\'s call plus `fixup_context` = the findings to fix. Each fix adds a test that fails before the fix and passes after it. `dispatch` with `mode: code_review` then reviews only the fix-up.',
  '   - At most three fix-ups on one chain; past that, stop and report to the operator: the slice or the spec is wrong.',
  '5. `merge-delivery` with `work_item`, with your `judgments` for every finding of every review on the chain. Finding ids come from the review response; each entry is `{finding, judgment, reason}` (plus `review` with several reviews). It refuses while the chain has no finished review, a finding has no judgment, a `fix` has no later delivery, or the tests are red. A red test gets a fix-up or a report; a timed-out step gets the gate called again. An override needs an operator instruction.',
  '',
  'Return to the operator only for: the completion report, a chain past three fix-ups, a refusal or run outcome that needs operator action, a dead credential, or a new design decision.',
  '',
  `Read the resource \`${REFERENCE_URI}\` before your first \`dispatch\`: tools, modes, refusal codes, credentials, full recipe.`,
  '',
  'Write each `### Slice` section as close to mechanical as possible.',
].join('\n');

export const REFERENCE = [
  '## Tools',
  '',
  '| Tool | Purpose |',
  '|------|---------|',
  '| dispatch | Gate + launch (background, atomic); returns a `watch` command. `resolve_conflicts: true` with `work_item` alone resolves a conflict on the chain instead, refusing `SLICE_NOT_READY` (`resolution_limit`) past the per-chain cap |',
  '| init-dispatch | Scaffold wiki/.dispatch/ config tables |',
  '| status | Repo-wide run state + v2 runs[] |',
  '| check-environment | Host tier probes, incl. per-backend×model endpoint-eligibility |',
  '| parallel-check | Whether two or more work items (and, optionally, branches) can be built at the same time |',
  '| cleanup | Stale state removal |',
  '| merge-delivery | Merge the chain\'s last delivery; gates on test evidence and one judgment per review finding |',
  '| abandon-delivery | Drop a work item\'s kept work: by default only its unfinished tail (delivered slices stay); `whole_branch: true` gives up the whole chain |',
  '| commit-record | Commit one work-item record by exact path (only the KB_SEAT_WORK_ITEM id when set); never pushes |',
  "| stop-run | Stop a run's worker, keeping its work as a commit on the work item's branch, and wait up to a minute for the result |",
  '',
  '## Dispatch modes',
  '',
  '| Mode | When | What the worker does |',
  '|------|------|----------------------|',
  '| implement | New code / feature work, from a slice | Writes code, runs validation |',
  '| code_review | Post-delivery review | Reviews branch diff against spec + acceptance; writes no code |',
  '| redteam | A plan or spec before the build, or on the operator\'s order | Adversarial findings against the named target; writes no code |',
  '| research | Web-aided investigation | Read-only, web tools if granted; reports findings + sources |',
  '| explore_code | Read-only codebase investigation | Read-only, no web; reports structured findings |',
  '',
  '`dispatch` with `work_item` alone and `resolve_conflicts: true` is a fifth form, not a mode: it resolves a conflict with `HEAD` on the work item\'s chain instead of building a slice, landing a two-parent resolution commit (chain end, `HEAD`); refuses `SLICE_NOT_READY` (`resolution_limit`) past `max_conflict_resolutions_per_chain` in `wiki/.dispatch/limits.json` (default 3).',
  '',
  '## Refusal codes',
  '',
  V2_REFUSAL_CODES.join(', '),
  '',
  '`ACTIVE_RUN_EXISTS` refuses one implement run per work item at a time: an implement handoff of a work item while another implement handoff of that same work item is running. Other handoffs dispatch concurrently, each in its own clone of `base_sha`. Only merges to main serialize.',
  '',
  '## Parallel work',
  '',
  'Parallel work in one checkout is supported: several sessions and several dispatches run at once. Only five things block. One implement run per work item at a time (`ACTIVE_RUN_EXISTS`). An implement handoff whose base is no longer its work item\'s chain end (`SLICE_NOT_READY`, `not_on_chain_end`). A work item\'s chain end that no longer merges with `HEAD`, for a later slice, a fix-up, a review or a dispatch built on it (`SLICE_NOT_READY`, `conflicts_with_head`). Uncommitted changes in a handoff\'s own `write_scope` at dispatch (`DIRTY_REPO`). At merge, a staged change, or an uncommitted file that the merge changes (`DIRTY_REPO`). Never switch branch, stash or reset in a shared checkout.',
  '',
  'Before you say that dispatch cannot do something, name the refusal code or the check you read.',
  '',
  'A `write_scope` entry refuses `STALE_WRITE_SCOPE`, naming the entry, for every family, if it has a `.git` path segment or resolves to the repo root (`""`, `.`, `./`, `/`) — at authoring, inside `dispatch`, and again at admission. A root-level file entry (e.g. `README.md`) is fine: every family binds it as an exact file, never the directory around it. An entry at or under a path the jail masks (`.env`, `.claude/` at the repo root) refuses `WRITE_SCOPE_UNCAPTURABLE`, at authoring and again at dispatch: a worker\'s write there never reaches delivery. Make such a change as a host step in the work item, outside dispatch.',
  'An entry that ends with `/` is a directory: the worker may create, edit, delete, rename and move files under it. Any other entry is one file, edited in place only: it is bound as one file under a read-only parent, so the worker cannot delete, rename or move it. A file entry may name a new file: it is created empty before the worker starts, and left out of the delivery if the worker never writes it. A directory written without `/`, or a file written with one, refuses `STALE_WRITE_SCOPE`. A slice that deletes, renames or moves a file lists the narrowest directory that holds it, with the `/`, and does not list the file again as an entry of its own (that binds the file alone again); both ends of a rename or move sit under directory entries. A directory entry widens what the worker may change, what delivery accepts, and what the dirty-repo and base-drift checks cover. A file at the repo root cannot be covered, because the root cannot be an entry: delete or move it as a host step in the work item, outside dispatch. A directory a slice empties still exists in the jail as an empty mount point, so a validation command checks tracked files (`git ls-files`), never that a directory is gone.',
  '',
  '## Available models',
  '',
  'Configure models and backends in <repo>/wiki/.dispatch/ (run init-dispatch to scaffold), and secrets paths + backend reachability in the host-local host.json (run init-dispatch once per host, then fill it in). Resolve with --model <slug> --backend <name>.',
  '',
  '## Credentials',
  '',
  "Credential liveness is the orchestrator's job — kb verifies files exist and contain the named var, but never executes credential commands.",
  '',
  'Credential profiles carry an optional `endpoints` array — host names with an optional `:port` (e.g. `["*.amazonaws.com"]` for AWS); port 443 when none is named. The forwarder allows these destinations only when the profile is granted. Credentials are usable under `web:false` only; `credentials_granted` + `web: true` is a hard refusal (`CREDENTIALS_WITH_WEB`).',
  '',
  'Run `check-environment` for host-tier facts and the invocation contract.',
  '',
  '## Orchestration recipe',
  '',
  '**Loop spine:**',
  '',
  '1. Author one HO per slice with `dispatch` (`work_item` + `slice`); the work item needs a `## Slices` table, and one row is enough. `dispatch` with `work_item` alone (no `slice`) writes the handoff from a one-row table\'s row and starts the run in one call — a direct build; every gate a slice chain passes still applies. A slice is one coherent unit that one worker builds, with its own acceptance and validation command. The slices of a work item form one chain: build them one at a time, in an order that respects the table\'s `depends_on`. `dispatch` chains each slice after the first on the last delivery of the work item itself; it finds `base_ref` for a slice or a fix-up on its own, never passed. It refuses `SLICE_NOT_READY` while a `depends_on` slice has no delivery in the chain, or while the last delivery\'s host validation did not pass (a red one gets a fix-up first, or a report; a stored result whose failed steps all timed out is run again once instead, and refused as timed out, never as a fix-up, if it stays red). A slice row counts as delivered only by a delivery, in the chain or already merged; its status cell never does. A delivered row is not built again: dispatch it again with `resume: true` when the slice is unfinished; a change to finished work is a fix-up (`fixup_context`). Dropping a row is an operator decision: on the operator\'s ruling (the overseer\'s when the run is headless) the record gives the row a closed status or removes it. Write each `### Slice` section as close to mechanical as possible: the functions to change and their exact new behavior, one test per acceptance item, every file the worker must read. **Visibility:** workers see ONLY system toolchain + the clone + declared mounts. Any out-of-repo directory the worker needs to READ (conda/mamba/uv envs, datasets, reference data) goes in `data_mounts` (bound read-only); any directory it needs to WRITE output to goes in `export_mounts` (bound writable). Instead of absolute host paths, write a host-config reference — `host:<name>` or `host:<name>/<sub path>` — which admission resolves at dispatch time against the `mounts` table in the host-local `host.json`; an unconfigured name refuses `MOUNT_NOT_CONFIGURED`, and the committed handoff keeps the literal `host:` text; an absolute path still works and is deprecated. Envs should also be named in `vars`. A missing mount surfaces as `dependency_missing` — widen data_mounts/export_mounts, then dispatch the same call again (**Resume or fix-up**, below). Edit the WK before `dispatch` or after the run, never between them: the WK is a declared file, so editing it in between trips `BASE_DRIFT`. Dispatch refuses an implement handoff whose base is no longer the end of its work item\'s chain (`SLICE_NOT_READY`, reason `not_on_chain_end`): dispatch it again. `dispatch` refuses any step built on a chain end that no longer merges with `HEAD` (`SLICE_NOT_READY`, reason `conflicts_with_head`); the refusal names its own next step, `dispatch` with `work_item` and `resolve_conflicts: true`.',
  '2. Dispatch and watch: `dispatch` runs in the background and returns a `watch` command. Run it as a background Bash command (`run_in_background: true`); it exits at terminal status. '
    + HEADLESS_WATCH
    + ' The watch\'s own timeout defaults to the run\'s resolved worker limit plus 360s headroom (never a fixed constant), re-read on every poll — the 360s covers clone, setup, delivery and, after a watchdog kill, a salvage attempt, at their usual durations; a delivery step may run up to its limit (`delivery_step_timeout_seconds` in `wiki/.dispatch/limits.json`, 900s by default), which can outlast the headroom: the watch then exits 3 while the run keeps going, so run the watch again to keep waiting. Before the run\'s own limit is written (a v1 run, or a v2 run too early for the controller to have recorded it yet), the default falls back to the built-in 3600s worker timeout plus the same 360s headroom (3,960s). While the run stays non-terminal it prints a progress line to stderr every 15 minutes (run id, status, elapsed time, worker limit, heartbeat age) and exits 3 if its own timeout elapses first; the run itself keeps going, so re-run the watch. `status` gives a point-in-time check.',
  '3. Read result: `wiki/handoffs/HO-XXXX.response.md` (auto-committed by the pipeline). Check verdict and recovery signal; the implement report is under `## Worker Report`. Before the next slice, read the delivered diff against every acceptance item of the slice (**Resume or fix-up**, below). The response doc\'s `Acceptance evidence:` line lists each named test that is missing or failing.',
  '4. Review, once per work item: after the last slice delivers, `dispatch` with `work_item` and `mode: code_review` finds the chain end, derives a `code_review` HO covering the chain of unmerged implement deliveries on `HEAD..dispatch/<work item>` (reusing the host validation evidence from delivery), and starts its run in the same call — same cycle as steps 2-3. No slice is reviewed on its own before the last one delivers. It refuses `SLICES_UNDELIVERED` while a slice of the work item has no delivery in the chain. After a finished review, a later `mode: code_review` call covers only the commits it did not see; it refuses if that review covers the head. Only a fix-up may follow the review: `merge-delivery` refuses a slice delivered after it.',
  '5. Merge: which judgment a finding gets follows the judgment rule in the orchestrator role. Pass a judgment for every finding of every review on the chain as `judgments` (`reason` required for `dismiss` and `defer`): `{ "finding": "<finding id>", "judgment": "fix"|"dismiss"|"defer", "reason": "<text>" }`. `merge-delivery` with `work_item` finds the work item\'s chain end itself and merges it into the target branch, then deletes it. It refuses `BAD_RECORD` naming the work item while it has no unmerged delivery, `ACTIVE_RUN_EXISTS` naming the run and its handoff while an implement run of the work item is active, while a finding has no judgment, while a `fix` has no implement delivery after the review, while the chain has no finished review, while a slice (a delivery whose handoff has no `fixup_context`) follows the review, while a slice row of the work item has no delivery in the chain (`SLICES_UNDELIVERED`; a row with a closed status is not required, and the result and the committed judgments record list it), while the host validation of the last delivery is not green or the merge result is not green, or while no validation command is registered (`NO_VALIDATION_REGISTRY`). `override_reason`/`override_actor` merge past red or missing test evidence, or an empty validation registry, only on an explicit operator instruction, never on your own judgment. Refuses on conflict, naming `dispatch` with `work_item` and `resolve_conflicts: true` as the next step. No remote push. The chain merges once, at the end; `merge-delivery` then writes `done` into each slice row the chain delivered. Do not write `done` into a row yourself: no gate reads it. Commit the work-item record before `merge-delivery`: it refuses `DIRTY_REPO` while the record has uncommitted edits and a row\'s status must be written.',
  '6. **Update wiki records:** after each dispatch run completes (implement, review, or fix-up), update the linked wiki record (WK/IN status, notes) via kb-wiki tools. This is obligatory: any fresh session reads the wiki to know the state.',
  '',
  '**Fix-up after a review** (the fix-up HO of the loop): '
    + FIXUP_AUTHORING_RULES
    + ' A fix-up is generated with `dispatch`\'s `work_item` + `slice` + `fixup_context`, and carries the slice row\'s write scope; one that must touch a file outside the row needs the row widened first. `dispatch` builds a fix-up only on the end of the work item\'s chain, and refuses a fourth fix-up on one chain (`FIXUP_LIMIT`).',
  '',
  '**Fix-up after a red host validation:** its `fixup_context` names the failing steps, the failing test names and the command that runs those tests. Read them from the delivery\'s `validation-evidence.json` in the run directory (`.agent-runs/runs/<handoff>/<run>/`), in each failed step\'s `stdout_tail` and `stderr_tail`; the response doc\'s `Host validation:` line names the failed steps only.',
  '',
  '**Resume or fix-up** (after each implement run, before the next slice): read the delivered diff against every acceptance item of the slice; an item that is missing or wrong is unmet, even when the tests pass. The worker\'s report, and the `kind` in its `kb-dispatch-recovery.v1` block, is diagnosis that helps this reading, never the decision.',
  '',
  '- an unmet acceptance item → dispatch the same slice again: with `resume: true` when the work item\'s branch ends in a delivery of that slice; without it when the branch ends in that slice\'s kept work or the run committed nothing; never a fix-up',
  '- `SLICE_NOT_READY` `evidence_unmet` → a named test (an acceptance item ending `Check: test ...`) is missing or failing: dispatch the chain end\'s slice again with `resume: true`, as the refusal\'s next step says; when that step names the operator (no readable test report), report to the operator',
  '- `scope_insufficient` → restore or widen the row\'s write_scope/data_mounts/export_mounts, then dispatch the same slice again the same way',
  '- `dependency_missing` → stop, report to operator (system-level)',
  '- `spec_unclear` → escalate to operator (needs human input)',
  '- a review finding, or a red test in a slice whose items are met → a fix-up (`fixup_context`)',
  '- at most three fix-ups on one chain, review-driven or not, then stop and report to the operator',
  '',
  '**`BASE_DRIFT` refusal:** declared files (write_scope, read_first, the WK) changed since the HO\'s `base_sha` (or `base_wiki_sha` in nested-private repos), or the stamp is missing. Re-read the listed changes against the HO and WK, fix and commit anything stale, then set the named field to the current HEAD printed in the message and re-dispatch. Update the stamp last, after committing fixes. This is autonomous, not an operator escalation.',
  '',
  '**`REVIEWED_SHA_MISMATCH` refusal:** dispatching a derived code_review HO whose `base_ref` no longer points at the `reviewed_sha` it was derived for. Do not edit the stamp. Run `dispatch` with `work_item` and `mode: code_review` again; it derives a new review and starts it.',
  '',
  '**`NO_VALIDATION_REGISTRY` refusal:** `merge-delivery` refuses because `wiki/.dispatch/validation.json` is absent or registers no command, so no test would run on the delivery; this needs operator action, so report it; the operator registers a command (shape in docs/dispatch-protocol.md "Host Validation Evidence") or instructs an override; an override merge reports `gate: "override"` and `validationSteps: 0`; never register a command or pass an override on your own judgment.',
  '',
  '**Merge-result refusal:** when the merge is not a fast-forward and main changed more than `wiki/` record files since the branch was cut, `merge-delivery` runs the repo\'s validation on the merge result before main moves. A red merge result refuses with nothing committed and names the failing steps. When main\'s head passes the same commands, the branch clashes with main\'s newer commits: send one fix-up (`dispatch` with `work_item`, `slice` and `fixup_context` = the failing steps and main\'s commits since the merge-base the refusal names), then `merge-delivery` with `work_item`; when the fix belongs on main, report to the operator. When main\'s head also fails, report to the operator. A text conflict refuses before any record is committed, naming `dispatch` with `work_item` and `resolve_conflicts: true` as the next step. When main moved with more than record files, or the validation registry changed, while the merge was checked, call `merge-delivery` again.',
  '',
  "**Session hygiene:** at session end, verify `git branch --list 'dispatch/*'` is empty. A failed-run branch persists as a crime scene until operator disposition; an `abandoned/*` branch likewise persists until the operator disposes of it.",
  '**After a failed run, a watchdog kill or stop-run:** raise `worker_timeout_seconds` first if the kill was from the watchdog, then run the same `dispatch` call again (same `work_item`, `slice`, and `fixup_context` for a fix-up); the clone it cuts is already at the work item\'s branch tip, so a stopped run\'s kept commit is simply there, with nothing to restore. A run\'s `state.json` names the outcome (`salvage_status: saved`, `kept_commit`), or the clone it kept when landing the commit failed (`kept_clone`). A resume limit applies: past `max_resumes_per_slice` consecutive unfinished commits of the same slice and kind (default 3, wiki/.dispatch/limits.json), the next dispatch refuses (`SLICE_NOT_READY`, `resume_limit`); report to the operator. Drop the unfinished work instead with `abandon-delivery` (`work_item`) -- the delivered slices stay; kept work whose changes no longer fit the handoff\'s current write_scope refuses the run before cloning the same way, so widen the scope or drop it.',
  '',
  '**SaaS backends (codex/claude):** these function under `web:false` — each has a built-in vendor domain allowlist. Never set `web: true` just to make a SaaS family work. `web: true` reaches the public internet plus the granted endpoints of the run, never a loopback, private, link-local (cloud metadata), shared, unspecified or multicast address.',
].join('\n');

/** Name the failing path and the read error for a `SERVER_STALE` refusal. */
function describeReadError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const path =
    typeof err === 'object' && err !== null && 'path' in err
      ? (err as { path?: unknown }).path
      : undefined;
  return typeof path === 'string' && path.length > 0 ? `cannot read ${path}: ${message}` : message;
}

/**
 * The `SERVER_STALE` message: the loaded code is older than the checkout, the start time
 * and both 12-hex-character fingerprint prefixes when they were computed, and the one
 * next step — reconnect the server or restart the session, then retry.
 */
function staleMessage(
  startedAt: string,
  loaded: SourceFingerprint | null,
  current: SourceFingerprint | null,
  readError: string | null,
): string {
  const fix = 'Reconnect the kb-dispatch MCP server or restart the session, then retry.';
  if (readError !== null) {
    return `This kb-dispatch MCP server's code is older than the checkout: its source fingerprint cannot be computed (${readError}). ${fix}`;
  }
  const loadedPrefix = loaded?.fingerprint.slice(0, 12) ?? 'unknown';
  const currentPrefix = current?.fingerprint.slice(0, 12) ?? 'unknown';
  return `This kb-dispatch MCP server's code is older than the checkout (started ${startedAt}; loaded ${loadedPrefix}; current ${currentPrefix}). ${fix}`;
}

export function createServer(options: {
  srcDirs?: string[];
  /** Test seam: replaces the real background launcher the dispatch tool uses. */
  launch?: (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>>;
} = {}): McpServer {
  const srcDirs = options.srcDirs ?? DEFAULT_SRC_DIRS;
  const startedAt = new Date().toISOString();
  const tools = buildTools({ launch: options.launch });

  // Record what this server loaded once, at start, beside the start time.
  let loaded: SourceFingerprint | null = null;
  let startReadError: string | null = null;
  try {
    loaded = fingerprintSources(srcDirs);
  } catch (err) {
    startReadError = describeReadError(err);
  }

  const server = new McpServer(
    {
      name: 'kb-dispatch',
      version: '0.0.1',
    },
    {
      instructions: INSTRUCTIONS,
    },
  );

  // The full text (tools, modes, refusal codes, credentials, recipe) is served as a
  // resource: a client may deliver only the first 2,048 characters of the instructions.
  server.registerResource(
    'kb-dispatch reference',
    REFERENCE_URI,
    { mimeType: 'text/markdown', description: 'Tools, modes, refusal codes, credentials and the full orchestration recipe.' },
    (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: REFERENCE }],
    }),
  );

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: READ_ONLY.has(tool.name),
          destructiveHint: DESTRUCTIVE.has(tool.name),
        },
        ...(OPERATOR_ONLY.has(tool.name) ? { _meta: { 'io.kb/audience': 'operator' } } : {}),
      },
      async (args) => {
        let current: SourceFingerprint | null = null;
        let currentReadError: string | null = null;
        try {
          current = fingerprintSources(srcDirs);
        } catch (err) {
          currentReadError = describeReadError(err);
        }

        const readError = currentReadError ?? startReadError;
        const stale =
          readError !== null
          || loaded === null
          || current === null
          || loaded.fingerprint !== current.fingerprint;

        // A stale server refuses before its handler runs; status and stop-run stay live
        // so a stale session can still see and stop its runs.
        if (stale && tool.name !== 'status' && tool.name !== 'stop-run') {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(fail('SERVER_STALE', staleMessage(startedAt, loaded, current, readError)), null, 2),
              },
            ],
          };
        }

        try {
          const result = await tool.handler(args as Record<string, unknown>);
          const resultObj = typeof result === 'object' && result !== null ? result : { data: result };

          const payload: Record<string, unknown> =
            tool.name === 'status'
              ? {
                  ...(resultObj as Record<string, unknown>),
                  server: {
                    started_at: startedAt,
                    loaded_fingerprint: loaded?.fingerprint ?? null,
                    current_fingerprint: current?.fingerprint ?? null,
                    stale,
                  },
                }
              : (resultObj as Record<string, unknown>);

          // dispatch's work_item-driven (slice or fix-up) form, or a job mode, writes a handoff
          // whose write scope can overlap the trees this server fingerprinted; warn now, from
          // the same srcDirs the staleness guard above already used, rather than fingerprinting
          // a second time. A mode: code_review review (which writes no code) carries no
          // writeScope field, so it gets no warning here.
          if (tool.name === 'dispatch' && (resultObj as { ok?: boolean }).ok === true) {
            const data = (resultObj as { data?: { writeScope?: string[] } }).data;
            if (data?.writeScope !== undefined) {
              const dir = (args as Record<string, unknown> | undefined)?.dir;
              const warnings = scopeOverlapWarnings(typeof dir === 'string' ? dir : '', data.writeScope, srcDirs);
              if (warnings.length > 0) {
                payload.warnings = warnings;
              }
            }
          }

          // parallel-check's own result carries no writeScope (it checks several work items,
          // never writes one); it carries data.items instead, each the item's own resolved
          // write scope, so this reuses scopeOverlapWarnings per item rather than
          // fingerprinting or re-reading anything a second time.
          if (tool.name === 'parallel-check' && (resultObj as { ok?: boolean }).ok === true) {
            const data = (resultObj as { data?: { items?: { id: string; writes: string[] }[] } }).data;
            if (data?.items !== undefined) {
              const dir = (args as Record<string, unknown> | undefined)?.dir;
              const warnings = data.items.flatMap((item) =>
                scopeOverlapWarnings(typeof dir === 'string' ? dir : '', item.writes, srcDirs).map(
                  (warning) => `${item.id}: ${warning}`,
                ),
              );
              if (warnings.length > 0) {
                payload.warnings = warnings;
              }
            }
          }

          return {
            content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
          };
        } catch (err) {
          return toErrorEnvelope(err);
        }
      },
    );
  }

  return server;
}
