import { z } from 'zod';
import {
  FINDING_JUDGMENTS,
  FIXUP_AUTHORING_RULES,
  abandonDelivery,
  checkEnvironment,
  cleanup,
  commitWorkItemRecord,
  createHandoff,
  deriveReview,
  dispatch as runDispatch,
  initDispatch,
  mergeDelivery,
  restamp,
  status,
  stopRun,
  type DispatchBackgroundOpts,
  type DispatchBackgroundResult,
  type DispatchResult,
  type MergeJudgment,
} from '@kb/dispatch-core';

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  handler: (input: Record<string, unknown>) => Promise<unknown>;
}

const dirSchema = z.object({
  dir: z.string().describe('Target repo directory'),
  verbose: z.boolean().optional(),
});

// How a headless seat -- a run no background notification can wake -- waits on a dispatch run instead.
export const HEADLESS_WATCH =
  'A headless seat (a subagent, or any session whose run ends when it ends its turn, so no background notification can wake it) runs `watch` in the foreground instead: one Bash call with the longest timeout the tool allows (600000 ms in Claude Code). It returns at terminal status. On a Bash timeout or exit 3, the seat runs the same command again; it never waits with `sleep`.';

export interface BuildToolsOpts {
  /** Test seam: replaces the real background launcher the dispatch tool uses. Defaults to launchDispatchBackground inside dispatch-core's own dispatch(). */
  launch?: (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>>;
}

export function buildTools(opts: BuildToolsOpts = {}): ToolDef[] {
  const { launch } = opts;
  return [
  {
    name: 'check-environment',
    description: 'Probe host bwrap/container/writability facts, including per-backend×model endpoint-eligibility (OpenRouter provider/ZDR constraints) and host-local host.json coverage (which backends/profiles this host does not yet configure) (stateless — no persisted record)',
    inputSchema: dirSchema,
    handler: async (input) => checkEnvironment(input.dir as string),
  },
  {
    name: 'create-handoff',
    description: 'Create a repo-local HO handoff document. An implement handoff is always generated from a slice: pass wk + slice (derives title, write_scope, read_first, validation, and an objective and acceptance copied from the work item\'s ### Slice <id> section, with the work item objective as context; mode defaults to implement). The work item needs a ## Slices table; one row is enough. Code sets base_ref for a slice: the work item\'s last unmerged delivery, or none for the first slice; it refuses SLICE_NOT_READY while a depends_on slice is undelivered or that delivery\'s host validation did not pass. A fix-up is the same call plus base_ref and fixup_context; it copies runtime_envs, vars, data_mounts, export_mounts, credentials, web and timeout_secs from the handoff base_ref names for any of those this call omits, and uses a given value (even [] or false) whole instead. redteam, research and explore_code take explicit title, mode, acceptance and validation instead. When the handoff\'s write scope overlaps the source directories this server loaded, the result carries warnings, because merging that delivery makes the server refuse SERVER_STALE until it is reconnected. A fix-up is built only on the end of the work item\'s chain; a chain holds at most three fix-ups, and a fourth refuses FIXUP_LIMIT. Either path also refuses SLICE_NOT_READY (detail.reason conflicts_with_head) when the chain end no longer merges with HEAD, naming the conflicted paths.',
    inputSchema: dirSchema.extend({
      title: z.string().optional(),
      subject: z.string(),
      allowed_agents: z.array(z.string()),
      mode: z.enum(['implement', 'code_review', 'redteam', 'research', 'explore_code']).optional(),
      wk: z.string().optional().describe('Work item id (WK-NNNN) whose ## Slices table holds the slice row; requires slice. Required for mode implement'),
      slice: z.string().optional().describe("Slice row id (e.g. s1); required with wk — create-handoff never fills it in. Task text and acceptance come from the work item's '### Slice <id>' section ('#### Acceptance' list); a table with one row may leave that section out, using the work item's Objective/Acceptance criteria instead"),
      status: z.enum(['draft', 'reviewed', 'launched', 'completed', 'failed']).optional(),
      depends_on: z.array(z.string()).optional(),
      area: z.string().optional(),
      initiative: z.string().optional(),
      work_item: z.string().optional(),
      write_scope: z.array(z.string()).optional(),
      read_first: z.array(z.string()).optional(),
      objective: z.string().optional(),
      constraints: z.array(z.string()).optional(),
      expected_output: z.string().optional(),
      context: z.string().optional(),
      acceptance: z.array(z.string()).min(1).optional(),
      validation: z.array(z.string()).min(1).optional(),
      web: z.boolean().optional(),
      credentials: z.array(z.string()).optional(),
      data_mounts: z.array(z.string()).optional(),
      export_mounts: z.array(z.string()).optional(),
      runtime_envs: z.array(z.string()).optional(),
      base_ref: z.string().optional(),
      fixup_context: z.string().optional().describe('The review findings (or red-test failure) a fix-up handoff repairs; needs base_ref dispatch/<id>. On an implement handoff they are rendered verbatim as the task of the fix-up; they grant no write scope or other authority. ' + FIXUP_AUTHORING_RULES),
      vars: z.array(z.string()).optional(),
      timeout_secs: z.number().optional().describe('Worker watchdog override in seconds; a positive integer, refused above the operator cap at dispatch. Omitted = the repo\'s limits.json default_worker_timeout_secs, else the 3600s built-in default'),
    }),
    handler: async (input) => createHandoff(input as unknown as Parameters<typeof createHandoff>[0]),
  },
  {
    name: 'status',
    description: 'Show dispatch token and run status for a repo',
    inputSchema: z.object({
      dir: z.string(),
    }),
    handler: async (input) => status(input.dir as string),
  },
  {
    name: 'cleanup',
    description: 'Clean up stale dispatch reviews, runs, and tokens',
    inputSchema: z.object({
      dir: z.string().optional(),
      maxAgeDays: z.number().optional(),
      verbose: z.boolean().optional(),
    }),
    handler: async (input) => cleanup(input as unknown as Parameters<typeof cleanup>[0]),
  },
  {
    name: 'dispatch',
    description: 'Run the v2 dispatch pipeline: gate → clone → jail → worker → delivery → capture. Always runs in background; returns runId immediately plus a `watch` command — run it as a background Bash command (run_in_background: true) to be notified when the run reaches terminal status. '
      + HEADLESS_WATCH
      + ' Use status for a point-in-time check. Refuses SLICE_NOT_READY when an implement handoff\'s base is no longer the end of its work item\'s chain, SLICE_NOT_READY (detail.reason conflicts_with_head) when a handoff\'s base_ref and work_item are both set and the base no longer merges with HEAD, and ACTIVE_RUN_EXISTS while another implement handoff of the same work item is running.'
      + ' dispatch takes one of four forms, or handoff: wk alone for a slice; wk with fixup_context for a fix-up; wk with mode: code_review for a review; or a job mode (redteam, research or explore_code) with title, acceptance and validation for a job with no work item of its own. handoff runs a file written earlier instead of any of them, and takes no other input than model, backend, effort, preflight and verbose; any other field given with it (a grant or a job field included) is refused INVALID_HANDOFF, naming it. A job-only field (title, acceptance, validation, objective, context, constraints, expected_output, read_first, work_item) given on handoff, wk or mode: code_review is refused INVALID_HANDOFF, naming every one given.'
      + ' wk writes the handoff from the work item\'s `## Slices` row first (subject the row\'s title, allowed_agents the named model, or [\'*\'] with none named), then starts the run the same way; every refusal create-handoff gives for that row is given here too, and a refusal after the write (an unknown model, an active run, admission) removes the file.'
      + ' wk with fixup_context is a fix-up of the work item\'s last unmerged delivery instead of a new slice build: the base_ref it repairs is found automatically (the work item\'s chain end), never passed; a work item with no unmerged delivery is refused INVALID_HANDOFF, and fixup_context without wk is refused INVALID_HANDOFF naming both. Every other fix-up refusal create-handoff gives (FIXUP_LIMIT; SLICE_NOT_READY, including conflicts_with_head and two_chain_heads) is given here too, with the same code. vars, like the grants, is written into a slice or fix-up handoff when given; a fix-up copies it from the handoff it repairs when omitted.'
      + ' wk with mode: code_review starts a code review of the work item\'s chain end instead: it finds the chain end itself, derives the review handoff the same way derive-review does, then starts that run — one call where today\'s derive-review + dispatch takes two. Its only other inputs are model, backend, effort, preflight and verbose; slice, fixup_context, vars or any grant given with it is refused INVALID_HANDOFF, naming every one given, because the review\'s envelope comes from the implement handoff it reviews. No wk is refused MISSING_FIELD, naming wk; handoff given with it is refused INVALID_HANDOFF, naming both. A work item with no unmerged delivery is refused BAD_RECORD, naming the work item; two chain ends are refused SLICE_NOT_READY (detail.reason two_chain_heads). The call waits for derive-review\'s own validation run (bounded by the registered commands\' own timeout_ms) before the review handoff is written and its run started.'
      + ' A job mode (redteam, research or explore_code) writes the handoff create-handoff writes for the same title, acceptance, validation and optional fields (subject the title, allowed_agents the named model, or [\'*\'] with none named), then starts it the same way. It takes no handoff, wk, slice or fixup_context — any given is refused INVALID_HANDOFF, naming every one given; a job names a linked work item, if any, with work_item, never wk. A job mode missing title, acceptance or validation is refused MISSING_FIELD, naming the missing inputs; every other refusal create-handoff and admission give for it (for example ENVELOPE_EXCEEDS_MODE for web: true on explore_code, or for runtime_envs) is given here too, with the same code. A refusal after the write removes the file.'
      + ' A successful result carries handoffRelativePath, the handoff this run uses; a call that wrote the handoff (the wk or job form) also carries writeScope, the write scope written into it — when that scope overlaps a source directory this server loaded, the result also carries a warnings array, the same way create-handoff\'s does. A mode: code_review result instead carries review: { hostValidation, evidenceRelativePath, kind, range, earlierReviewId?, droppedReadFirst }, what derive-review itself returns besides the handoff identifiers.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      handoff: z.string().optional().describe('Repo-relative path to the HO file, e.g. wiki/handoffs/HO-0004.md. One of dispatch\'s four forms, or handoff, is given (see the tool description); handoff takes no other input than model, backend, effort, preflight and verbose'),
      wk: z.string().optional().describe('Work item id (WK-NNNN) in place of handoff: writes the handoff from its ## Slices row, then starts the run. With fixup_context, a fix-up of its last unmerged delivery instead. With mode: code_review, a review of its chain end instead. Refused together with a job mode (redteam, research, explore_code)'),
      slice: z.string().optional().describe('Slice row id (e.g. s1), with wk; required when the table has several rows, else the table\'s one row is used. Refused together with mode: code_review or a job mode'),
      fixup_context: z.string().optional().describe('With wk: the findings (or red-test failure) a fix-up of the work item\'s last unmerged delivery repairs; needs wk. On the fix-up\'s implement handoff they are rendered verbatim as the task of the fix-up; they grant no write scope or other authority. Refused together with mode: code_review or a job mode. ' + FIXUP_AUTHORING_RULES),
      mode: z.enum(['code_review', 'redteam', 'research', 'explore_code']).optional().describe('code_review starts a review of the work item\'s chain end, with wk. redteam, research or explore_code starts a job with no work item of its own instead, from title, acceptance and validation; refused together with handoff, wk, slice or fixup_context'),
      model: z.string().optional().describe('Model alias from the registry, e.g. deepseek. Optional — resolved by HO mode from models.json use_for defaults when omitted. With wk or a job mode, also names the written handoff\'s allowed_agents ([\'*\'] when omitted)'),
      backend: z.string().optional().describe('Backend name from the registry, e.g. openrouter. Optional — resolved by HO mode from models.json use_for defaults when omitted'),
      effort: z.string().optional().describe('Effort/reasoning level (refused with EFFORT_UNSUPPORTED when the model cannot carry it)'),
      preflight: z.boolean().optional().describe('Run bwrap preflight check (default: true)'),
      verbose: z.boolean().optional(),
      // shortcut: these inputs are declared again on create-handoff; upgrade: delete that tool's copies when the tool is removed.
      title: z.string().optional().describe('With a job mode (redteam, research, explore_code): the handoff title, required. Also its subject. Refused on every other form'),
      acceptance: z.array(z.string()).min(1).optional().describe('With a job mode: acceptance criteria, required, at least one item. Refused on every other form'),
      validation: z.array(z.string()).min(1).optional().describe('With a job mode: validation commands, required, at least one item. Refused on every other form'),
      objective: z.string().optional().describe('With a job mode: optional objective section text. Refused on every other form'),
      context: z.string().optional().describe('With a job mode: optional context section text. Refused on every other form'),
      constraints: z.array(z.string()).optional().describe('With a job mode: optional constraint bullets. Refused on every other form'),
      expected_output: z.string().optional().describe('With a job mode: optional expected output section text. Refused on every other form'),
      read_first: z.array(z.string()).optional().describe('With a job mode: optional Read First paths. Refused on every other form'),
      work_item: z.string().optional().describe('With a job mode: the work item the job is linked to, if any — a job names it this way, never with wk. Refused on every other form'),
      credentials: z.array(z.string()).optional().describe('With wk or a job mode: credential names granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      web: z.boolean().optional().describe('With wk or a job mode: whether the written handoff\'s worker needs web access; false when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      runtime_envs: z.array(z.string()).optional().describe('With wk or a job mode: runtime env root paths granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      data_mounts: z.array(z.string()).optional().describe('With wk or a job mode: data mount paths granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      export_mounts: z.array(z.string()).optional().describe('With wk or a job mode: export mount paths granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      timeout_secs: z.number().optional().describe('With wk or a job mode: worker watchdog override in seconds for the written handoff; refused above the operator cap at dispatch (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      vars: z.array(z.string()).optional().describe('With wk, a fix-up of wk, or a job mode: KEY=value vars written into the handoff (a fix-up copies it from the handoff it repairs when omitted). Refused together with mode: code_review'),
    }),
    handler: async (input) => runDispatch({
      dir: input.dir as string,
      handoff: input.handoff as string | undefined,
      wk: input.wk as string | undefined,
      slice: input.slice as string | undefined,
      fixup_context: input.fixup_context as string | undefined,
      mode: input.mode as 'code_review' | 'redteam' | 'research' | 'explore_code' | undefined,
      title: input.title as string | undefined,
      acceptance: input.acceptance as string[] | undefined,
      validation: input.validation as string[] | undefined,
      objective: input.objective as string | undefined,
      context: input.context as string | undefined,
      constraints: input.constraints as string[] | undefined,
      expected_output: input.expected_output as string | undefined,
      read_first: input.read_first as string[] | undefined,
      work_item: input.work_item as string | undefined,
      model: input.model as string | undefined,
      backend: input.backend as string | undefined,
      effort: input.effort as string | undefined,
      preflight: input.preflight as boolean | undefined,
      verbose: input.verbose as boolean | undefined,
      credentials: input.credentials as string[] | undefined,
      web: input.web as boolean | undefined,
      runtime_envs: input.runtime_envs as string[] | undefined,
      data_mounts: input.data_mounts as string[] | undefined,
      export_mounts: input.export_mounts as string[] | undefined,
      timeout_secs: input.timeout_secs as number | undefined,
      vars: input.vars as string[] | undefined,
      ...(launch ? { launch } : {}),
    }),
  },
  {
    name: 'derive-review',
    description: 'Create a code_review HO from a delivered implement HO. After a finished review it covers only the commits that review did not see. Does NOT dispatch it — use dispatch separately. Its result carries hostValidation (pass with the command count, or fail with the failed step names and the base-commit facts) and evidenceRelativePath, the evidence file that holds the test output; the output itself is not in the result. Refuses SLICE_NOT_READY (detail.reason conflicts_with_head) when the chain end no longer merges with HEAD, naming the conflicted paths, and writes no review handoff; checked before SLICES_UNDELIVERED, which it also refuses while a slice of the work item has no delivery in the chain.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      handoff_id: z.string().describe('The implement HO id (e.g. HO-0034)'),
    }),
    handler: async (input) => deriveReview({ dir: input.dir as string, handoff_id: input.handoff_id as string }),
  },
  {
    name: 'init-dispatch',
    description: 'Scaffold blank wiki/.dispatch/ config tables (models.json, backends.json, profiles.json) + README, and write the host-local host.json config (empty skeleton) when absent. Every file, including README.md and host.json, is written only if absent — re-run never overwrites existing content.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
    }),
    handler: async (input) => initDispatch({ dir: input.dir as string }),
  },
  {
    name: 'merge-delivery',
    description:
      "Merge the chain's last delivery branch into the target branch. Gates on test evidence (host validation, from derive-review) and on one judgment per review finding. A review advises; it does not veto. When the merge is not a fast-forward, it also validates the merge result before main moves, unless main changed only wiki record files; a red merge result or a text conflict refuses with nothing committed. Missing, failing, or stale-registry evidence, or no registered validation command (NO_VALIDATION_REGISTRY), refuses unless override_reason and override_actor are both given; an override commits a provenance record first and never replaces a judgment. The judgments are committed as a record before the merge. No remote push. Refuses SLICES_UNDELIVERED while a slice row of the work item has no delivery in the chain; no override clears it. A merge that leaves out a slice row (a closed status) commits the list in its judgments record. After the merge it writes done into each slice row the chain delivered and commits it; when a row's status must be written, it refuses DIRTY_REPO first while that record has uncommitted edits.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      handoff_id: z.string().describe('The implement HO id whose delivery branch to merge (e.g. HO-0034)'),
      override_reason: z.string().optional().describe('OPERATOR-AUTHORIZED ONLY: pass only on an explicit operator instruction in this session, never on your own judgment. Overrides the host validation gate; states why merging without passing evidence is acceptable.'),
      override_actor: z.string().optional().describe('OPERATOR-AUTHORIZED ONLY (see override_reason): the operator who authorized the override. Self-reported and recorded as unauthenticated.'),
      judgments: z
        .array(
          z.object({
            review: z.string().optional().describe('The review handoff id; optional only when exactly one review on the chain has findings. Omit judgments when no finished review on the chain has a finding.'),
            finding: z.string().describe('The finding id from the review.'),
            judgment: z.enum(FINDING_JUDGMENTS).describe('fix: a delivery after the review fixes it. dismiss: not a defect. defer: real, not fixed now.'),
            reason: z.string().optional().describe('Required for dismiss and defer.'),
          }),
        )
        .optional()
        .describe('One judgment per review finding on the chain. Omit only when no review has findings.'),
    }),
    handler: async (input) =>
      mergeDelivery({
        dir: input.dir as string,
        handoff_id: input.handoff_id as string,
        ...(input.judgments !== undefined ? { judgments: input.judgments as MergeJudgment[] } : {}),
        ...(input.override_reason !== undefined || input.override_actor !== undefined
          ? {
              override: {
                reason: (input.override_reason as string | undefined) ?? '',
                actor: (input.override_actor as string | undefined) ?? '',
                surface: 'mcp' as const,
              },
            }
          : {}),
      }),
  },
  {
    name: 'abandon-delivery',
    description:
      'Move an unmerged implement delivery out of its work item\'s chain: renames the branch dispatch/<id> to ' +
      'abandoned/<id>/<sha>; no commit is lost. Use it when a work item has two chain ends (SLICE_NOT_READY, ' +
      'two_chain_heads), when its chain end no longer merges with HEAD (SLICE_NOT_READY, conflicts_with_head), ' +
      'or a chain is given up; abandon a chain from its end. Refuses a merged branch, a branch ' +
      'inside a chain, and any active implement run of the work item.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      handoff_id: z.string().describe('The implement HO id whose unmerged delivery branch to abandon (e.g. HO-0034)'),
    }),
    handler: async (input) => abandonDelivery({ dir: input.dir as string, handoff_id: input.handoff_id as string }),
  },
  {
    name: 'restamp',
    description: "Set an HO's base_sha (and base_wiki_sha, when already declared) to current HEAD — the mechanized remediation for a BASE_DRIFT refusal. Run only after re-reading the declared files; this does not perform the re-read.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      handoff: z.string().describe('Relative path to the handoff file (e.g. wiki/handoffs/HO-0034.md)'),
    }),
    handler: async (input) => restamp({ dir: input.dir as string, handoff: input.handoff as string }),
  },
  {
    name: 'commit-record',
    description: "Commit one work-item record (wiki/issues/<wk>.md) by exact path, in the repository that holds the wiki. Never pushes and never commits another path. When the server's environment sets KB_SEAT_WORK_ITEM, only that work item.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      wk: z.string().describe('Work item id (WK-NNNN) whose wiki/issues/<wk>.md to commit'),
      message: z.string().describe('One-line commit message, 1 to 200 characters; rendered as "record: <wk>: <message>"'),
    }),
    handler: async (input) =>
      commitWorkItemRecord({
        dir: input.dir as string,
        wk: input.wk as string,
        message: input.message as string,
        boundWorkItem: process.env.KB_SEAT_WORK_ITEM || undefined,
      }),
  },
  {
    name: 'stop-run',
    description: "Stop a run's worker, save its work on a salvage branch, and wait up to a minute for the result. Already-terminal runs return ok with a note, not an error.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      run_id: z.string().describe('The run id to stop, e.g. RUN-<uuid>'),
    }),
    handler: async (input) => stopRun(input.dir as string, input.run_id as string),
  },
  ];
}

export const tools: ToolDef[] = buildTools();
