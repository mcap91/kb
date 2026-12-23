import { z } from 'zod';
import {
  FINDING_JUDGMENTS,
  FIXUP_AUTHORING_RULES,
  READING_LIST_KINDS,
  abandonDelivery,
  checkEnvironment,
  cleanup,
  commitWorkItemRecord,
  dispatch as runDispatch,
  fail,
  initDispatch,
  mergeDelivery,
  parallelCheck,
  readingList,
  status,
  stopRun,
  type DispatchBackgroundOpts,
  type DispatchBackgroundResult,
  type DispatchResult,
  type MergeJudgment,
  type ReadingListKind,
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
      + ' dispatch takes one of four forms: work_item alone for a slice; work_item with fixup_context for a fix-up; work_item with mode: code_review for a review; or a job mode (redteam, research or explore_code) with title, acceptance and validation for a job with no slice or fix-up of its own (an optional work_item then links the job to that work item). Neither work_item nor a job mode is refused MISSING_FIELD, naming the four forms. A job-only field (title, acceptance, validation, objective, context, constraints, expected_output, read_first) given on the work_item or mode: code_review form is refused INVALID_HANDOFF, naming every one given.'
      + ' work_item writes the handoff from the work item\'s `## Slices` row first, then starts the run the same way; every refusal that row would give writing it is given here too, and a refusal after the write (an unknown model, an active run, admission) removes the file.'
      + ' work_item with fixup_context is a fix-up of the work item\'s last unmerged delivery instead of a new slice build: the base_ref it repairs is found automatically (the work item\'s chain end), never passed; a work item with no unmerged delivery is refused INVALID_HANDOFF, and fixup_context without work_item is refused INVALID_HANDOFF naming both. Every other fix-up refusal (FIXUP_LIMIT; SLICE_NOT_READY, including conflicts_with_head) is given here too, with the same code. vars, like the grants, is written into a slice or fix-up handoff when given; a fix-up copies it from the handoff it repairs when omitted.'
      + ' resume: true, with work_item alone or with fixup_context, turns the chain end\'s delivery back into kept work (one unfinished: commit carrying its own tree and parent) and then goes on as a plain dispatch of that slice and kind, which resumes it through the existing kept-work path -- no fix-up counted, no planning step. Refuses SLICE_NOT_READY (detail.reason nothing_to_resume) with the branch unchanged when the work item has no unmerged branch, when the branch already ends in unfinished work (dispatch it again without resume instead -- that already resumes the kept work), or when the chain end delivers another slice or kind. A refusal that follows the reopen, before a controller is spawned, undoes it and says so in its message (detail.reopen); once a controller is spawned nothing is undone, and the message gains a "stays" sentence instead. A successful result carries reopened: { handoff, sha } naming the delivery that was turned back into kept work. Without resume, a dispatch of an already-delivered slice is refused already_delivered, whose message now names resume: true as the way to continue unfinished work (a fix-up is for finished work instead). resume given with mode: code_review or a job mode is refused INVALID_HANDOFF, naming it with the other fields those forms refuse.'
      + ' work_item with mode: code_review starts a code review of the work item\'s chain end instead: it finds the chain end itself, derives the review handoff and starts that run in one call. Its only other inputs are model, backend, effort, preflight and verbose; slice, fixup_context, vars or any grant given with it is refused INVALID_HANDOFF, naming every one given, because the review\'s envelope comes from the implement handoff it reviews. No work_item is refused MISSING_FIELD, naming work_item. A work item with no unmerged delivery is refused BAD_RECORD, naming the work item. The call waits for its own validation run (bounded by the registered commands\' own timeout_ms) before the review handoff is written and its run started.'
      + ' resolve_conflicts: true, with work_item alone, resolves a conflict on its chain instead -- the orchestrator\'s way out of conflicts_with_head, with no operator. Refused INVALID_HANDOFF with slice, fixup_context, resume, mode or any job-only field, naming both. Refused INVALID_HANDOFF when the work item has no unmerged delivery, or when the chain end merges clean with HEAD -- no handoff is written either way. A clean delivery lands as a two-parent commit (the chain end, the main commit it merged); SLICE_NOT_READY (detail.reason resolution_limit) past max_conflict_resolutions_per_chain in wiki/.dispatch/limits.json (default 3).'
      + ' A job mode (redteam, research or explore_code) writes the handoff for the same title, acceptance, validation and optional fields, then starts it the same way. It takes no slice or fixup_context — any given is refused INVALID_HANDOFF, naming every one given; a job names a linked work item, if any, with work_item. A job mode missing title, acceptance or validation is refused MISSING_FIELD, naming the missing inputs; every other refusal admission gives for it (for example ENVELOPE_EXCEEDS_MODE for web: true on explore_code, or for runtime_envs) is given here too, with the same code. A refusal after the write removes the file.'
      + ' A successful result carries handoffRelativePath, the handoff this run uses; a call that wrote the handoff (the work_item or job form) also carries writeScope, the write scope written into it — when that scope overlaps a source directory this server loaded, the result also carries a warnings array. The work_item or fix-up form also carries unlandedKeptClones when a kept clone of this exact slice and kind could not be landed before the start; when the work item\'s branch already ends in kept commits of this slice and kind, it also carries resumedFrom, those commits newest first, which the run resumes from; the run\'s response doc names them again as resumed_from. A mode: code_review result instead carries review: { hostValidation, evidenceRelativePath, kind, range, earlierReviewId?, droppedReadFirst } besides the handoff identifiers.'
      + ' When the call itself returns a refusal, it leaves no handoff file; once it returns ok, the run is started, and a refusal the background controller reaches after that point (during the run itself) leaves the handoff file in place as that run\'s record. The next slice and mode: code_review are refused SLICE_NOT_READY (detail.reason evidence_unmet) while a named test of the chain end\'s slice (an acceptance item ending Check: test `<path>` "<name>") is missing or failing in its host validation evidence; the next step is resume: true on the chain end\'s slice.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      work_item: z.string().optional().describe('Work item id (WK-NNNN). Alone, or with slice, builds the ## Slices table\'s row: writes the handoff from that row, then starts the run. With fixup_context, a fix-up of its last unmerged delivery instead. With mode: code_review, a review of its chain end instead. With a job mode (redteam, research, explore_code), optional: the work item the job is linked to, if any'),
      slice: z.string().optional().describe('Slice row id (e.g. s1), with work_item; required when the table has several rows, else the table\'s one row is used. Refused together with mode: code_review or a job mode'),
      fixup_context: z.string().optional().describe('With work_item: the findings (or red-test failure) a fix-up of the work item\'s last unmerged delivery repairs; needs work_item. On the fix-up\'s implement handoff they are rendered verbatim as the task of the fix-up; they grant no write scope or other authority. Refused together with mode: code_review or a job mode. ' + FIXUP_AUTHORING_RULES),
      mode: z.enum(['code_review', 'redteam', 'research', 'explore_code']).optional().describe('code_review starts a review of the work item\'s chain end, with work_item. redteam, research or explore_code starts a job with no slice or fix-up of its own instead, from title, acceptance and validation; refused together with slice or fixup_context'),
      model: z.string().optional().describe('Model alias from the registry, e.g. deepseek. Optional — resolved by HO mode from models.json use_for defaults when omitted; picks the model the run uses.'),
      backend: z.string().optional().describe('Backend name from the registry, e.g. openrouter. Optional — resolved by HO mode from models.json use_for defaults when omitted'),
      effort: z.string().optional().describe('Effort/reasoning level (refused with EFFORT_UNSUPPORTED when the model cannot carry it)'),
      preflight: z.boolean().optional().describe('Run bwrap preflight check (default: true)'),
      verbose: z.boolean().optional(),
      title: z.string().optional().describe('With a job mode (redteam, research, explore_code): the handoff title, required. Refused on every other form'),
      acceptance: z.array(z.string()).min(1).optional().describe('With a job mode: acceptance criteria, required, at least one item. Refused on every other form'),
      validation: z.array(z.string()).min(1).optional().describe('With a job mode: validation commands, required, at least one item. Refused on every other form'),
      objective: z.string().optional().describe('With a job mode: optional objective section text. Refused on every other form'),
      context: z.string().optional().describe('With a job mode: optional context section text. Refused on every other form'),
      constraints: z.array(z.string()).optional().describe('With a job mode: optional constraint bullets. Refused on every other form'),
      expected_output: z.string().optional().describe('With a job mode: optional expected output section text. Refused on every other form'),
      read_first: z.array(z.string()).optional().describe('With a job mode: optional Read First paths. Refused on every other form'),
      credentials: z.array(z.string()).optional().describe('With work_item or a job mode: credential names granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      web: z.boolean().optional().describe('With work_item or a job mode: whether the written handoff\'s worker needs web access; false when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      runtime_envs: z.array(z.string()).optional().describe('With work_item or a job mode: runtime env root paths granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      data_mounts: z.array(z.string()).optional().describe('With work_item or a job mode: data mount paths granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      export_mounts: z.array(z.string()).optional().describe('With work_item or a job mode: export mount paths granted to the written handoff; empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      worker_timeout_seconds: z.number().optional().describe('With work_item or a job mode: worker watchdog override in seconds for the written handoff; refused above the operator cap at dispatch (a fix-up copies it from the handoff it repairs instead). Refused together with mode: code_review'),
      vars: z.array(z.string()).optional().describe('With work_item, a fix-up of work_item, or a job mode: KEY=value vars written into the handoff (a fix-up copies it from the handoff it repairs when omitted). Refused together with mode: code_review'),
      resume: z.boolean().optional().describe('With work_item alone or with fixup_context: turns the chain end\'s delivery back into kept work, then resumes it through the existing kept-work path -- no fix-up counted, no planning step. false is the same as omitting it. Refused together with mode: code_review or a job mode'),
      resolve_conflicts: z.boolean().optional().describe('With work_item alone: resolves a conflict on its chain -- the worker starts from git\'s merge of HEAD into the chain end and resolves the conflicted paths; a clean delivery lands as a two-parent resolution commit (chain end, HEAD). Refused INVALID_HANDOFF with slice, fixup_context, resume, mode or any job-only field, naming both. Refused INVALID_HANDOFF when the work item has no unmerged delivery, or when its chain end merges clean with HEAD -- no handoff is written either way'),
    }),
    handler: async (input) => runDispatch({
      dir: input.dir as string,
      work_item: input.work_item as string | undefined,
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
      worker_timeout_seconds: input.worker_timeout_seconds as number | undefined,
      vars: input.vars as string[] | undefined,
      resume: input.resume as boolean | undefined,
      resolve_conflicts: input.resolve_conflicts as boolean | undefined,
      ...(launch ? { launch } : {}),
    }),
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
    name: 'reading-list',
    description: 'Read-only: the reading list a handoff or a seat of this kind would carry — kb\'s default standing doc, the repository\'s standing docs for the kind (wiki/.dispatch/reading.json), and, when work_item is given, the work item\'s docs frontmatter entries — looked up in the working tree at HEAD, with the same MISSING_READ_FIRST and BAD_RECORD refusals a slice or a fix-up gives. Also returns the repository\'s menu (each entry a path and a one-line use_when) for a planner or an orchestrator to pick from into a work item\'s docs field. Writes nothing and starts nothing.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      kind: z.enum([...READING_LIST_KINDS] as [ReadingListKind, ...ReadingListKind[]]).optional().describe('The handoff mode or seat kind to build the list for; required'),
      work_item: z.string().optional().describe('Work item id (WK-NNNN) whose docs frontmatter entries join the list, when given'),
    }),
    handler: async (input) => {
      if (!input.kind) {
        return fail('MISSING_FIELD', `kind is required; must be one of ${READING_LIST_KINDS.join(', ')}.`);
      }
      return readingList({
        dir: input.dir as string,
        kind: input.kind as ReadingListKind,
        work_item: input.work_item as string | undefined,
      });
    },
  },
  {
    name: 'parallel-check',
    description: 'Read-only: what building two or more work items (and, optionally, branches) at the same time would touch. For each pair of work items, reports: both have a write scope to compare, any depends_on/blocks link between them, any path both write (a path under the other\'s directory entry counts; a shared name prefix never overlaps), and any path one writes that the other\'s repo_paths names as read. For each branch named, a trial merge with HEAD; for each pair of branches, a trial merge of one into the other — each a git merge-tree trial that writes no ref and touches neither the index nor the working tree; a failed one names the conflicted paths. Refuses MISSING_FIELD with fewer than two subjects in all, or a work item id not shaped like WK-####; FILE_NOT_FOUND naming a missing work-item record; PARSE_ERROR naming a record whose ## Slices table does not parse; LOOKUP_FAILED naming a branch ref git cannot resolve. None of this is a refusal: the result is always ok. The result\'s passed is false only when a depends_on/blocks link is found, or a trial merge conflicts — a shared or stale write path is reported, never a failure. Writes nothing and starts nothing.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      work_items: z.array(z.string()).optional().describe('Work item ids (e.g. WK-####) to check against each other; empty when omitted'),
      branches: z.array(z.string()).optional().describe('Branch refs to trial-merge with HEAD and with each other; empty when omitted'),
    }),
    handler: async (input) =>
      parallelCheck({
        dir: input.dir as string,
        workItems: (input.work_items as string[] | undefined) ?? [],
        branches: input.branches as string[] | undefined,
      }),
  },
  {
    name: 'merge-delivery',
    description:
      "Merge a work item's chain end (its last unmerged delivery branch) into the target branch. Finds the chain end itself, the same way dispatch with mode: code_review does. Gates on test evidence (host validation, from a code_review run) and on one judgment per review finding. A review advises; it does not veto. When the merge is not a fast-forward, it also validates the merge result before main moves, unless main changed only wiki record files; a red merge result or a text conflict refuses with nothing committed, naming dispatch with work_item and resolve_conflicts: true as the next step for a text conflict. Missing, failing, or stale-registry evidence, or no registered validation command (NO_VALIDATION_REGISTRY), refuses unless override_reason and override_actor are both given; an override commits a provenance record first and never replaces a judgment. The judgments are committed as a record before the merge. No remote push. A work item with no unmerged delivery refuses BAD_RECORD, naming the work item; while an implement run of the work item is active, it refuses ACTIVE_RUN_EXISTS, naming the run and its handoff. Refuses SLICES_UNDELIVERED while a slice row of the work item has no delivery in the chain; no override clears it. A merge that leaves out a slice row (a closed status) commits the list in its judgments record. After the merge it writes done into each slice row the chain delivered and commits it; when a row's status must be written, it refuses DIRTY_REPO first while that record has uncommitted edits. It refuses SLICE_NOT_READY (detail.reason evidence_unmet) while a named test of any slice of the chain is missing or failing; override_reason and override_actor merge past that too, on an operator\'s instruction, and the override record names the tests.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      work_item: z.string().describe('Work item id (WK-####) whose chain end to merge; the chain end is found automatically, never passed'),
      override_reason: z.string().optional().describe('OPERATOR-AUTHORIZED ONLY: pass only on an explicit operator instruction in this session, never on your own judgment. Overrides the host validation gate; states why merging without passing evidence is acceptable.'),
      override_actor: z.string().optional().describe('OPERATOR-AUTHORIZED ONLY (see override_reason): the operator who authorized the override. Self-reported and recorded as unauthenticated.'),
      judgments: z
        .array(
          z.object({
            review: z.string().optional().describe('The review handoff id; optional only when exactly one review on the chain has findings. Omit judgments when no finished review on the chain has a finding.'),
            finding: z.string().describe('The finding id from the review.'),
            judgment: z.enum(FINDING_JUDGMENTS).describe('fix: a delivery after the review fixes it. Which judgment a finding gets follows the judgment rule in the orchestrator role.'),
            reason: z.string().optional().describe('Required for dismiss and defer.'),
          }),
        )
        .optional()
        .describe('One judgment per review finding on the chain. Omit only when no review has findings.'),
    }),
    handler: async (input) =>
      mergeDelivery({
        dir: input.dir as string,
        work_item: input.work_item as string,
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
      "Drop a work item's kept work. By default drops only the unfinished tail at the end of " +
      'dispatch/<work item> (moves it back to its newest delivery, keeping the dropped commits reachable as ' +
      'abandoned/<work item>/<sha>); the delivered slices stay. A branch that ends in a delivery refuses, naming ' +
      "the next step. whole_branch: true gives up the whole branch instead, delivered slices included -- on the " +
      "operator's own ruling (a conflict with HEAD is resolved on the chain instead, with dispatch's " +
      'resolve_conflicts: true, never abandoned). No commit is ever lost. Refuses a missing branch, a merged branch, and any active implement ' +
      'run of the work item.',
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      work_item: z.string().describe('Work item id (WK-####) whose kept work to drop'),
      whole_branch: z.boolean().optional().describe("Give up the whole branch, delivered slices included, rather than only its unfinished tail. On the operator's ruling."),
    }),
    handler: async (input) =>
      abandonDelivery({
        dir: input.dir as string,
        work_item: input.work_item as string,
        ...(input.whole_branch !== undefined ? { whole_branch: input.whole_branch as boolean } : {}),
      }),
  },
  {
    name: 'commit-record',
    description: "Commit one work-item record (wiki/issues/<work_item>.md) by exact path, in the repository that holds the wiki. Never pushes and never commits another path. When the server's environment sets KB_SEAT_WORK_ITEM, only that work item.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      work_item: z.string().describe('Work item id (WK-NNNN) whose wiki/issues/<work_item>.md to commit'),
      message: z.string().describe('One-line commit message, 1 to 200 characters; rendered as "record: <work_item>: <message>"'),
    }),
    handler: async (input) =>
      commitWorkItemRecord({
        dir: input.dir as string,
        work_item: input.work_item as string,
        message: input.message as string,
        boundWorkItem: process.env.KB_SEAT_WORK_ITEM || undefined,
      }),
  },
  {
    name: 'stop-run',
    description: "Stop a run's worker, keeping its work as a commit on the work item's branch, and wait up to a minute for the result. Already-terminal runs return ok with a note, not an error.",
    inputSchema: z.object({
      dir: z.string().describe('Target repo directory'),
      run_id: z.string().describe('The run id to stop, e.g. RUN-<uuid>'),
    }),
    handler: async (input) => stopRun(input.dir as string, input.run_id as string),
  },
  ];
}

export const tools: ToolDef[] = buildTools();
