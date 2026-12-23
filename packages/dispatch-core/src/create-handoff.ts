import { execFile as execFileCb } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { allocate, readSection, readSliceSection, readSlices } from '@kb/wiki-core';

import type { CreateHandoffInput, CreateHandoffOpts, CreateHandoffResult } from './types.js';
import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { FIXUP_FINDINGS_HEADING } from './assemble.js';
import { checkWriteScopeEntryShape, readFirstEntryExists } from './admission.js';
import { checkWriteScopeEntryKind } from './write-scope-chain.js';
import { parseHandoff } from './ho.js';
import { buildReadingList } from './reading-list.js';
import { parseAcceptanceClause } from './acceptance-evidence.js';
import {
  allFailedStepsTimedOut,
  checkAcceptanceEvidenceGate,
  evidenceForDelivery,
  evidenceUnmetRefusal,
  readValidationEvidence,
  validationEvidencePath,
  type ValidationEvidence,
} from './host-validation.js';
import { loadLimitsConfig, loadValidationRegistry } from './repo-config.js';
import { checkResumeLimit, checkUnfinishedTailBlocks, checkUnfinishedTailScope, findWorkItemChainHead, latestDeliveredRun, mergedSliceDeliveries, refuseConflictsWithHead, resolveFixupLimit, resolveResolutionLimit, sliceChainState, trialMerge, walkChain, MAX_RESUMES_PER_SLICE, type WorkItemChainHead } from './work-item-chain.js';
import { checkWriteScope } from './delivery.js';
import { probeWikiSource } from './wiki-source.js';
import { getKbRoot } from './paths.js';

const execFile = promisify(execFileCb);

/**
 * A test whose assertion encodes the defect a fix-up repairs is stale: the builder migrates it
 * rather than leaving it to forbid the very change the fix-up exists to make.
 */
export const STALE_TEST_RULE =
  'A test whose assertion encodes the defect being fixed is stale, and the builder migrates it, listing each old ' +
  'and new assertion in its report, even where the findings say that test passes unchanged.';

/** How a fix-up's `fixup_context` is written; shown in the CLI help and the MCP tool description. */
export const FIXUP_AUTHORING_RULES =
  'State each fix as a property of the whole branch with the command that proves it. ' +
  'Restate each standing property the fix-up must keep as a behavior with the command that checks it: a standing ' +
  'property is a behavior, not a test name, so never write that a named test passes unchanged. ' +
  `${STALE_TEST_RULE} ` +
  'Each fix adds a test that fails before the fix and passes after it.';

/** The seven fields a fix-up copies from the handoff `base_ref` names, when the caller omits them. */
type GrantField = 'runtime_envs' | 'vars' | 'data_mounts' | 'export_mounts' | 'credentials' | 'web' | 'worker_timeout_seconds';

function quote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function listBlock(values: string[]): string[] {
  if (values.length === 0) {
    return ['[]'];
  }
  return ['', ...values.map((value) => `  - ${value}`)];
}

function writeScopeBlock(values: string[]): string[] {
  if (values.length === 0) {
    return ['write_scope: []'];
  }
  return ['write_scope:', ...values.map((value) => `  - ${value}`)];
}

function scalarField(name: string, value?: string): string {
  if (!value) return `${name}:`;
  return `${name}: ${quote(value)}`;
}

function listField(name: string, values: string[]): string[] {
  if (values.length === 0) {
    return [`${name}: []`];
  }
  return [`${name}:`, ...values.map((value) => `  - ${value}`)];
}

async function loadHandoffTemplate(targetDir: string): Promise<DispatchResult<string>> {
  const repoTemplatePath = join(targetDir, 'wiki', 'templates', 'handoff.md');
  try {
    return ok(await readFile(repoTemplatePath, 'utf-8'));
  } catch {
    const fallback = join(getKbRoot(), 'install', 'wiki', 'templates', 'handoff.md');
    try {
      return ok(await readFile(fallback, 'utf-8'));
    } catch {
      return fail('NOT_BOOTSTRAPPED', `Handoff template not found in ${repoTemplatePath}. Bootstrap the repo first.`);
    }
  }
}

/** WK-0152 authoring-time stamps; empty for chained HOs (base_ref set). */
export interface HandoffStamps {
  base_sha?: string;
  base_wiki_sha?: string;
}

/**
 * WK-0152: a fresh-HEAD HO (no base_ref) is stamped with the commit(s) it was
 * written against, so admission's base-drift gate can tell whether its
 * declared files changed before dispatch. Chained HOs run on an immutable
 * dispatch/ branch and get no stamp.
 */
async function resolveStamps(targetDir: string, opts: CreateHandoffOpts): Promise<DispatchResult<HandoffStamps>> {
  if (opts.base_ref) return ok({});

  let baseSha: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: targetDir });
    baseSha = stdout.trim();
  } catch (err) {
    return fail(
      'LOOKUP_FAILED',
      `Failed to resolve HEAD in ${targetDir}; a handoff without base_ref must be stamped with base_sha (WK-0152).`,
      err,
    );
  }

  const wiki = await probeWikiSource(targetDir);
  if (!wiki.ok) return wiki;
  return ok(wiki.data.head === null ? { base_sha: baseSha } : { base_sha: baseSha, base_wiki_sha: wiki.data.head });
}

export function renderHandoff(
  id: string,
  opts: CreateHandoffOpts,
  stamps: HandoffStamps = {},
  extra: { merge_head?: string } = {},
): string {
  const now = new Date().toISOString();
  const lines = [
    '---',
    'schema_version: 1',
    `id: ${quote(id)}`,
    `title: ${quote(opts.title)}`,
    `mode: ${opts.mode}`,
    'status: draft',
    `created: ${quote(now)}`,
    `updated: ${quote(now)}`,
    scalarField('work_item', opts.work_item),
    ...(opts.slice ? [scalarField('slice', opts.slice)] : []),
    ...(opts.worker_timeout_seconds !== undefined ? [`worker_timeout_seconds: ${opts.worker_timeout_seconds}`] : []),
    ...writeScopeBlock(opts.write_scope ?? []),
    ...listField('read_first', opts.read_first ?? []),
    ...listField('acceptance', opts.acceptance),
    ...listField('validation', opts.validation),
    scalarField('base_ref', opts.base_ref ?? ''),
    scalarField('base_sha', stamps.base_sha),
    ...(stamps.base_wiki_sha ? [scalarField('base_wiki_sha', stamps.base_wiki_sha)] : []),
    `web: ${opts.web ?? false}`,
    ...listField('credentials', opts.credentials ?? []),
    ...listField('data_mounts', opts.data_mounts ?? []),
    ...listField('export_mounts', opts.export_mounts ?? []),
    ...listField('runtime_envs', opts.runtime_envs ?? []),
    ...listField('vars', opts.vars ?? []),
    ...(opts.fixup_context?.trim() ? [`fixup_context: ${JSON.stringify(opts.fixup_context)}`] : []),
    ...(opts.reviewed_run ? [`reviewed_run: ${quote(opts.reviewed_run)}`] : []),
    ...(opts.reviewed_sha ? [`reviewed_sha: ${quote(opts.reviewed_sha)}`] : []),
    ...(extra.merge_head ? [`merge_head: ${quote(extra.merge_head)}`] : []),
    '---',
    '',
    `# ${id}: ${opts.title}`,
    '',
    '## Read First',
    ...(opts.read_first && opts.read_first.length > 0
      ? opts.read_first.map((value) => `- ${value}`)
      : []),
    '',
    '## Objective',
    opts.objective ?? '',
    '',
    '## Constraints',
    ...(opts.constraints && opts.constraints.length > 0
      ? opts.constraints.map((value) => `- ${value}`)
      : []),
    '',
    '## Expected Output',
    opts.expected_output ?? '',
    '',
    '## Context',
    opts.context ?? '',
    '',
  ];

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Refuses to author an HO whose write_scope entry fails the shared
 * entry-shape rule (`checkWriteScopeEntryShape`, admission.ts) — the same
 * `.git`-segment / root-aliasing refusal admission applies at dispatch time,
 * now also enforced at authoring time so a broken HO never even reaches
 * disk. Every family: the refusal names only the rule, never another
 * family. For a handoff with no `base_ref`, also runs
 * `checkWriteScopeEntryKind` (write-scope-chain.ts) against the repo working
 * tree: a trailing `/` must name a directory and any other entry must name a
 * file. A chained handoff's clone is cut from `base_ref`, not the working
 * tree checked here, so that case is left entirely to pipeline.ts's
 * `precreateWriteScopeSkeleton`, the authoritative clone-side check every
 * handoff gets regardless of `base_ref`.
 */
async function checkWriteScopeEntriesForAuthoring(
  targetDir: string,
  writeScope: string[],
  baseRef: string | null | undefined,
): Promise<DispatchResult<null>> {
  for (const entry of writeScope) {
    const shapeCheck = await checkWriteScopeEntryShape(targetDir, entry);
    if (!shapeCheck.ok) return shapeCheck;

    if (!baseRef) {
      const kindCheck = await checkWriteScopeEntryKind(targetDir, entry);
      if (!kindCheck.ok) return kindCheck;
    }
  }
  return ok(null);
}

const LIST_MARKER = /^(\s*)(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(\S.*?)\s*$/;
const FENCE = /^\s*(```|~~~)/;

/**
 * List items of a WK section, each as one string. An item is a top-level list
 * entry (`-`, `*`, `N.` or `N)`, optional `[ ]`/`[x]` box); every following
 * line indented deeper than its marker (wrapped text, sub-bullets, a fenced
 * block) belongs to it, marker stripped, joined with single spaces. Lines
 * inside a fence are never items. Any other non-blank line is refused, naming
 * it: the section is not parseable without guessing.
 */
function listItems(section: string, label: string): DispatchResult<string[]> {
  const items: { indent: number; parts: string[] }[] = [];
  let fence: string | null = null;
  for (const line of section.split('\n')) {
    const current = items[items.length - 1];
    if (fence !== null) {
      current.parts.push(line.trim());
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (current && indent > current.indent) {
      const fenced = FENCE.exec(line);
      if (fenced) fence = fenced[1];
      current.parts.push(LIST_MARKER.exec(line)?.[2] ?? line.trim());
      continue;
    }
    const marker = LIST_MARKER.exec(line);
    if (!marker) {
      return fail('MISSING_FIELD', `${label} has text that is neither a list item nor a continuation of one: "${line.trim()}".`);
    }
    items.push({ indent, parts: [marker[2]] });
  }
  return ok(items.map((item) => item.parts.join(' ')));
}

/** A bad `worker_timeout_seconds` stops authoring; the parser refuses the same values at dispatch. */
function checkWorkerTimeoutSeconds(workerTimeoutSeconds: number | undefined): DispatchResult<null> {
  if (workerTimeoutSeconds === undefined || (Number.isInteger(workerTimeoutSeconds) && workerTimeoutSeconds > 0)) return ok(null);
  return fail('INVALID_HANDOFF', `worker_timeout_seconds must be a positive integer; got: ${workerTimeoutSeconds}`);
}

const IMPLEMENT_FROM_SLICE =
  'An implement handoff is generated from a slice: pass work_item and slice; the work item needs a "## Slices" table, and one row is enough.';

const FIXUP_TASK_LABEL = 'Slice text, the standing spec and not a to-do list:';
const FIXUP_ACCEPTANCE_ITEM =
  'Each finding in the findings section is fixed, with a test that fails before the fix and passes after it';
/** Appended to a fix-up's acceptance right after FIXUP_ACCEPTANCE_ITEM. */
export const FIXUP_STALE_ASSERTION_ITEM =
  'Each test assertion changed because it encoded a defect being fixed is listed in the report, with its old and new text';

const SLICE_DERIVED_FIELDS = ['read_first', 'objective', 'acceptance', 'validation'] as const;

/** Message fragments for a blocked slice row: a `blocked_by` reason per entry, or its depends_on cycle. */
function describeBlockedRow(
  node: { id: string; blocked_by: { id: string; reason: string }[] },
  diagnostics: readonly { code: string; ids: string[] }[],
): string[] {
  if (node.blocked_by.length > 0) {
    return node.blocked_by.map((b) => {
      if (b.reason === 'unsatisfied') return `${b.id} has no delivery in the work item's chain`;
      if (b.reason === 'terminal_predecessor') return `${b.id} has a closed status, so it will never be delivered`;
      return `${b.id}: no such row`;
    });
  }
  const cycle = diagnostics.find((d) => d.code === 'cycle' && d.ids.includes(node.id));
  if (cycle) return [`a depends_on cycle: ${cycle.ids.join(' -> ')}`];
  return [];
}

/**
 * One next-step clause per blocking reason present on a blocked slice row: `unsatisfied` says to
 * build the blocking row first; `terminal_predecessor` says whether the row is still built is an
 * operator decision; `missing_target`, and a `depends_on` cycle (`node.blocked_by` empty), say the
 * record's `depends_on` is wrong.
 */
function nextStepsForBlockedRow(
  node: { id: string; blocked_by: { id: string; reason: string }[] },
  diagnostics: readonly { code: string; ids: string[] }[],
): string[] {
  const steps: string[] = [];
  const reasons = new Set(node.blocked_by.map((b) => b.reason));
  if (reasons.has('unsatisfied')) {
    const first = node.blocked_by.find((b) => b.reason === 'unsatisfied')!;
    steps.push(`build ${first.id} first`);
  }
  if (reasons.has('terminal_predecessor')) {
    steps.push('whether this row is still built is an operator decision: stop and report');
  }
  const hasMissingTarget = reasons.has('missing_target');
  const hasCycle = node.blocked_by.length === 0 && diagnostics.some((d) => d.code === 'cycle' && d.ids.includes(node.id));
  if (hasMissingTarget || hasCycle) {
    steps.push("the record's depends_on is wrong");
  }
  return steps;
}

/**
 * Resolves `work_item` + `slice` into full explicit options: `write_scope` and
 * `validation` from the slice row, `read_first` = the row's files that exist
 * now (a new slice's files do not exist yet and admission refuses a missing
 * read_first path) plus the work item's path, `objective` and `acceptance` from the work item's
 * body. The slice's `### Slice <id>` section is the task and the acceptance,
 * copied verbatim, with the work item's objective after it as context only; with no
 * section, a one-row table means the slice is the whole work item, and several rows
 * are refused. Supplying any derived field alongside a slice is refused, never merged.
 * A fix-up (a non-blank `fixup_context`) is built on the chain end this function finds
 * itself (`findWorkItemChainHead`) — the caller passes no `base_ref`. It swaps the
 * "build this slice" lead for one that makes the findings the task, and appends one
 * acceptance item. It also copies `runtime_envs`, `vars`, `data_mounts`,
 * `export_mounts`, `credentials`, `web` and `worker_timeout_seconds` from the chain end's handoff
 * for every one of those fields the caller left undefined; a field the caller gives,
 * including `[]` or `false`, is used whole, never merged with the original's value.
 */
async function resolveSliceOpts(
  input: CreateHandoffInput,
  targetDir: string,
): Promise<DispatchResult<{ opts: CreateHandoffOpts; resumedFrom: string[] }>> {
  const { work_item: workItem, slice } = input;
  if (!workItem || !slice) {
    return fail('MISSING_FIELD', `work_item and slice must be given together. ${IMPLEMENT_FROM_SLICE}`);
  }
  if (!/^WK-\d{4}$/.test(workItem)) {
    return fail('MISSING_FIELD', `work_item must match /^WK-\\d{4}$/; got: ${workItem}`);
  }
  const conflicts = SLICE_DERIVED_FIELDS.filter((field) => {
    const value = input[field];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
  if (conflicts.length > 0) {
    return fail('INVALID_HANDOFF', `${conflicts.join(', ')} derive from slice ${slice} of ${workItem} and cannot be given alongside it.`);
  }

  const isFixup = Boolean(input.fixup_context?.trim());

  const limitsConfig = await loadLimitsConfig(targetDir);
  if (!limitsConfig.ok) return limitsConfig;
  const resumeLimit = limitsConfig.data.maxResumesPerSlice ?? MAX_RESUMES_PER_SLICE;

  // The chain end this call finds itself: a fix-up is built on it, and a fresh slice
  // chains on it when one exists. No caller passes base_ref.
  const head = await findWorkItemChainHead(targetDir, workItem);
  if (!head.ok) return head;

  let fixupGrants: Pick<CreateHandoffOpts, GrantField> | undefined;
  let fixupHead: WorkItemChainHead | undefined;
  if (isFixup) {
    if (head.data === null || head.data.hoId === undefined) {
      return fail(
        'INVALID_HANDOFF',
        `A fix-up repairs the last unmerged delivery of ${workItem}, and it has none. Next step: stop and report ` +
          '(a change to merged work is an operator decision).',
      );
    }
    fixupHead = head.data;
    const originalRelativePath = `wiki/handoffs/${fixupHead.hoId}.md`;
    const originalParsed = await parseHandoff(join(targetDir, originalRelativePath));
    if (!originalParsed.ok) {
      return fail(
        'BAD_RECORD',
        `${workItem}'s chain end names ${originalRelativePath}, which could not be parsed: ${originalParsed.message}`,
      );
    }
    const original = originalParsed.data;
    fixupGrants = {
      runtime_envs: input.runtime_envs ?? original.runtime_envs,
      vars: input.vars ?? original.vars,
      data_mounts: input.data_mounts ?? original.data_mounts,
      export_mounts: input.export_mounts ?? original.export_mounts,
      credentials: input.credentials ?? original.credentials,
      web: input.web ?? original.web,
      worker_timeout_seconds: input.worker_timeout_seconds ?? original.worker_timeout_seconds,
    };
  }

  const workItemRelativePath = `wiki/issues/${workItem}.md`;
  let workItemText: string;
  try {
    workItemText = await readFile(join(targetDir, workItemRelativePath), 'utf-8');
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Work item ${workItemRelativePath} not found in ${targetDir}.`, err);
  }

  const slices = readSlices(workItemText);
  if (!slices.ok) return fail('PARSE_ERROR', `${workItemRelativePath}: ${slices.message}`, slices);
  if (slices.data.length === 0) {
    return fail('MISSING_FIELD', `${workItem} has no "## Slices" table. ${IMPLEMENT_FROM_SLICE}`);
  }
  const row = slices.data.find((candidate) => candidate.id === slice);
  if (!row) {
    return fail('MISSING_FIELD', `${workItem} has no slice "${slice}"; its slices are: ${slices.data.map((candidate) => candidate.id).join(', ')}.`);
  }

  let codeBaseRef: string | undefined;
  let resumedFrom: string[] = [];

  const objective = readSection(workItemText, 'Objective');
  if (!objective) {
    return fail('MISSING_FIELD', `${workItemRelativePath} has no "## Objective" text to derive the objective from.`);
  }
  const sliceHeading = `### Slice ${slice}`;
  const fixupLead =
    `This handoff is a fix-up of slice ${slice} (${row.title}) of ${workItem}, on branch \`dispatch/${workItem}\`. ` +
    `The slice is already built on that branch. Your task is to fix what this handoff's \`fixup_context\` lists, shown to you under "${FIXUP_FINDINGS_HEADING}". ` +
    `Each fix adds a test that fails before the fix and passes after it. ${STALE_TEST_RULE} The branch must still satisfy the slice text below.`;
  const section = readSliceSection(workItemText, slice);
  let sliceObjective: string;
  let acceptance: string[];
  if (section) {
    if (section.task === '') {
      return fail('MISSING_FIELD', `${workItemRelativePath} "${sliceHeading}" has no task text before its "#### Acceptance" heading.`);
    }
    if (section.acceptance === null) {
      return fail('MISSING_FIELD', `${workItemRelativePath} "${sliceHeading}" has no "#### Acceptance" heading.`);
    }
    const listed = listItems(section.acceptance, `${workItemRelativePath} "${sliceHeading}" "#### Acceptance"`);
    if (!listed.ok) return listed;
    if (listed.data.length === 0) {
      return fail('MISSING_FIELD', `${workItemRelativePath} "${sliceHeading}" has no "#### Acceptance" items.`);
    }
    acceptance = listed.data;
    const others = slices.data.filter((candidate) => candidate.id !== slice);
    const scopeClause = others.length === 0
      ? ''
      : ` These slices are out of scope: ${others.map((other) => `${other.id} (${other.title})`).join(', ')}.`;
    sliceObjective = isFixup
      ? `${fixupLead}${scopeClause}\n\n${FIXUP_TASK_LABEL}\n${section.task}\n\nWork item objective, for context only:\n${objective}`
      : `This handoff is slice ${slice} (${row.title}) of ${workItem}. Build this slice only.${scopeClause}\n\n` +
        `${section.task}\n\n` +
        `Work item objective, for context only:\n${objective}`;
  } else if (slices.data.length === 1) {
    const listed = listItems(readSection(workItemText, 'Acceptance criteria') ?? '', `${workItemRelativePath} "## Acceptance criteria"`);
    if (!listed.ok) return listed;
    if (listed.data.length === 0) {
      return fail('MISSING_FIELD', `${workItemRelativePath} has no "## Acceptance criteria" items to derive acceptance from.`);
    }
    acceptance = listed.data;
    sliceObjective = isFixup ? `${fixupLead}\n\n${FIXUP_TASK_LABEL}\n${objective}` : objective;
  } else {
    return fail(
      'MISSING_FIELD',
      `${workItemRelativePath} has no "${sliceHeading}" section. A row alone does not say which part of the work item this slice builds: ` +
        `write "${sliceHeading}" with the task text and a "#### Acceptance" list.`,
    );
  }
  if (isFixup) acceptance = [...acceptance, FIXUP_ACCEPTANCE_ITEM, FIXUP_STALE_ASSERTION_ITEM];
  if (row.validation === '') {
    return fail('MISSING_FIELD', `Slice ${slice} of ${workItem} has an empty validation cell.`);
  }

  // Every acceptance item is checked for a test-evidence clause before any handoff
  // file is written; a clause that starts but does not parse refuses here, naming the item.
  for (const item of acceptance) {
    const parsed = parseAcceptanceClause(item);
    if (!parsed.ok) return parsed;
  }

  if (!isFixup) {
    codeBaseRef = head.data ? head.data.branch : undefined;

    const chainResult = head.data ? await walkChain(targetDir, head.data.branch) : null;
    if (chainResult !== null && !chainResult.ok) return chainResult;
    const membersNewestFirst = chainResult !== null ? chainResult.data.membersNewestFirst : [];
    const unfinishedTail = chainResult !== null ? chainResult.data.unfinishedTail : [];

    const tailCheck = checkUnfinishedTailBlocks(unfinishedTail, { slice, kind: 'slice' }, `Slice ${slice} of ${workItem}`);
    if (!tailCheck.ok) return tailCheck;
    resumedFrom = unfinishedTail.map((entry) => entry.commitSha);

    const resumeCheck = checkResumeLimit(unfinishedTail, resumeLimit, `Slice ${slice} of ${workItem}`);
    if (!resumeCheck.ok) return resumeCheck;

    if (chainResult !== null) {
      const scopeCheck = await checkUnfinishedTailScope(
        targetDir,
        unfinishedTail,
        membersNewestFirst.length > 0 ? membersNewestFirst[0]!.commitSha : chainResult.data.rangeBase,
        head.data!.sha,
        row.write_scope,
        `Slice ${slice} of ${workItem}`,
      );
      if (!scopeCheck.ok) return scopeCheck;
    }

    const merged = await mergedSliceDeliveries(targetDir, workItem);
    if (!merged.ok) return merged;

    const chainState = sliceChainState(slices.data, membersNewestFirst, workItem, merged.data);

    const chainDelivery = chainState.deliveredBy.get(slice);
    const mergedDelivery = merged.data.get(slice);
    if (chainDelivery !== undefined) {
      // No unfinished tail can reach this point (one of a different slice/kind already refused
      // above with reason unfinished_work; one of this same slice would mean it is not yet a
      // chain member at all, contradicting chainDelivery being set) -- head.data.hoId is always
      // this chain's own last delivery here, so this is "the chain end delivered this slice" iff
      // the two ids match.
      const isChainEnd = head.data !== null && head.data.hoId === chainDelivery;
      return fail(
        'SLICE_NOT_READY',
        `Slice ${slice} of ${workItem} is already delivered by ${chainDelivery} in the work item's unmerged chain. A delivered row is not built again. Next step: ` +
          (isChainEnd
            ? 'dispatch it again with resume: true when the slice is unfinished; a change to finished work is a fix-up (fixup_context).'
            : 'a change to it is a fix-up (dispatch with work_item, slice and fixup_context).'),
        { reason: 'already_delivered', handoff: chainDelivery },
      );
    }
    if (mergedDelivery !== undefined) {
      return fail(
        'SLICE_NOT_READY',
        `Slice ${slice} of ${workItem} is already delivered by ${mergedDelivery}, merged into HEAD. A delivered row is not built again. The work is on the target branch, so a change to it is an operator decision: stop and report (the change becomes a new slice row in the record).`,
        { reason: 'already_delivered', handoff: mergedDelivery },
      );
    }

    const node = chainState.projection.nodes.find((candidate) => candidate.id === slice);
    if (node !== undefined && node.state === 'blocked') {
      const reasons = describeBlockedRow(node, chainState.projection.diagnostics);
      const nextSteps = nextStepsForBlockedRow(node, chainState.projection.diagnostics);
      return fail(
        'SLICE_NOT_READY',
        `Slice ${slice} of ${workItem} is not ready: ${reasons.join('; ')}. Next step: ${nextSteps.join('; ')}.`,
        { reason: 'dependency_undelivered', blocked_by: node.blocked_by },
      );
    }

    if (head.data !== null) {
      const headSha = head.data.sha;
      const headBranch = head.data.branch;

      // A non-empty tail here is always this same slice and kind (checkUnfinishedTailBlocks,
      // above, already refused any other shape) -- resuming kept work is exempt from the
      // conflict-with-HEAD check; only a fresh slice build is checked.
      if (unfinishedTail.length === 0) {
        const conflictCheck = await refuseConflictsWithHead(targetDir, headBranch, `Slice ${slice} of ${workItem}`);
        if (!conflictCheck.ok) return conflictCheck;
      }

      // A branch with no delivery yet (only unfinished: commits) runs with no head-evidence
      // check, the same as a work item with no branch at all.
      if (head.data.hoId !== undefined) {
        const headHoId = head.data.hoId;
        const headDeliverySha = head.data.deliverySha!;

        const runId = await latestDeliveredRun(targetDir, headHoId);
        if (runId === undefined) {
          return fail(
            'SLICE_NOT_READY',
            `Slice ${slice} of ${workItem} chains on ${headHoId}'s last delivery, but this machine holds no delivered run of ${headHoId}, so its host validation can be neither read nor produced. This needs the operator.`,
            { reason: 'no_head_evidence' },
          );
        }
        const pathCheck = validationEvidencePath(targetDir, headHoId, runId);
        if (!pathCheck.ok) return pathCheck;
        const stored = await readValidationEvidence(pathCheck.data);
        // A stored red for the head is read and never run again,
        // except when every one of its failed steps only timed out — a timeout claims nothing
        // about the code, so it is run again once, the same way as when nothing is stored.
        const storedForHead = stored.ok && stored.data !== null && stored.data.delivery_sha === headDeliverySha ? stored.data : null;
        const rerunNeeded = storedForHead === null || (storedForHead.outcome === 'fail' && allFailedStepsTimedOut(storedForHead));
        let evidence: ValidationEvidence;
        if (!rerunNeeded) {
          evidence = storedForHead;
        } else {
          const registry = await loadValidationRegistry(targetDir);
          if (!registry.ok) return registry;
          const produced = await evidenceForDelivery({
            dir: targetDir,
            handoffId: headHoId,
            runId,
            deliveryBranch: headBranch,
            deliverySha: headDeliverySha,
            registry: registry.data,
          });
          if (!produced.ok) {
            return fail(
              'SLICE_NOT_READY',
              `Slice ${slice} of ${workItem} chains on ${headHoId}, but its host validation evidence could not be produced: ${produced.message}`,
              { reason: 'no_head_evidence' },
            );
          }
          evidence = produced.data;
        }

        // The one evidence-unmet rule, before the timeout and head_not_green checks: only when
        // the branch has no unfinished tail -- a resume's own unmet tests are what the resume is
        // for, and the resumed prompt names them (pipeline.ts step 6c).
        if (unfinishedTail.length === 0) {
          const acceptanceGate = checkAcceptanceEvidenceGate(evidence, new Set([headHoId]));
          if (acceptanceGate !== null) {
            const chainEndMember = membersNewestFirst[0];
            // A resolution's own handoff carries no slice (it has none); naming it by its own id
            // instead of an empty string keeps the refusal's "dispatch slice ... again" text
            // pointing at something a reader can act on, rather than a blank.
            const chainEndSlice = chainEndMember?.mergeHead !== undefined ? chainEndMember.hoId : chainEndMember?.handoff.slice ?? '';
            return fail(
              'SLICE_NOT_READY',
              `Slice ${slice} of ${workItem} chains on ${headHoId}: ${evidenceUnmetRefusal(acceptanceGate, { slice: chainEndSlice, workItem })}`,
              { reason: 'evidence_unmet', entries: acceptanceGate.entries },
            );
          }
        }

        if (evidence.outcome !== 'pass') {
          if (allFailedStepsTimedOut(evidence)) {
            const timedOutNames = [...(evidence.setup === null ? [] : [evidence.setup]), ...evidence.commands]
              .filter((s) => s.result === 'fail' && s.timed_out)
              .map((s) => s.name);
            return fail(
              'SLICE_NOT_READY',
              `Slice ${slice} of ${workItem} chains on ${headHoId}, whose last delivery's host validation timed out (${timedOutNames.join(', ')}). A timeout is not a test failure. Next step: call dispatch again (work_item and slice); it runs the validation again. If it times out again, raise timeout_ms in wiki/.dispatch/validation.json, or report to the operator.`,
              { reason: 'head_not_green' },
            );
          }
          return fail(
            'SLICE_NOT_READY',
            `Slice ${slice} of ${workItem} chains on ${headHoId}, whose last delivery's host validation failed. Next step: dispatch a fix-up of it (work_item, slice and fixup_context).`,
            { reason: 'head_not_green' },
          );
        }
      }
    }
  }

  let fixupChainEnd: string | undefined;
  if (isFixup) {
    fixupChainEnd = fixupHead!.branch;
    const chainResult = await walkChain(targetDir, fixupChainEnd);
    if (!chainResult.ok) return chainResult;
    const { membersNewestFirst, unfinishedTail, rangeBase } = chainResult.data;

    const tailCheck = checkUnfinishedTailBlocks(unfinishedTail, { slice, kind: 'fixup' }, `A fix-up of slice ${slice} of ${workItem}`);
    if (!tailCheck.ok) return tailCheck;
    resumedFrom = unfinishedTail.map((entry) => entry.commitSha);

    const resumeCheck = checkResumeLimit(unfinishedTail, resumeLimit, `A fix-up of slice ${slice} of ${workItem}`);
    if (!resumeCheck.ok) return resumeCheck;

    const scopeCheck = await checkUnfinishedTailScope(
      targetDir,
      unfinishedTail,
      membersNewestFirst.length > 0 ? membersNewestFirst[0]!.commitSha : rangeBase,
      fixupHead!.sha,
      row.write_scope,
      `A fix-up of slice ${slice} of ${workItem}`,
    );
    if (!scopeCheck.ok) return scopeCheck;

    const fixups = membersNewestFirst.filter((member) => (member.handoff.fixup_context ?? '').trim() !== '');
    const fixupLimit = resolveFixupLimit(limitsConfig.data);
    if (fixups.length >= fixupLimit) {
      return fail(
        'FIXUP_LIMIT',
        `The chain of ${workItem} already holds ${fixups.length} fix-up(s) (the limit is ${fixupLimit}; raise it with "max_fixups_per_chain" in wiki/.dispatch/limits.json): ${fixups.map((m) => m.hoId).join(', ')}. ` +
          'One more is refused. Next step: report to the operator, the slice or the spec is wrong. The chain can still merge, ' +
          "on the operator's ruling, while its last delivery is green, or be given up with abandon-delivery (work_item, whole_branch: true).",
        { fixups: fixups.map((m) => m.hoId), limit: fixupLimit },
      );
    }

    // A non-empty tail here is always this same slice and kind (checkUnfinishedTailBlocks,
    // above, already refused any other shape) -- resuming kept work is exempt from the
    // conflict-with-HEAD check; only a fresh fix-up build is checked.
    if (unfinishedTail.length === 0) {
      const conflictCheck = await refuseConflictsWithHead(targetDir, fixupChainEnd, `A fix-up of ${workItem}`);
      if (!conflictCheck.ok) return conflictCheck;
    }
  }

  const effectiveBaseRef = isFixup ? (fixupChainEnd ?? null) : (codeBaseRef ?? null);
  const existing: string[] = [];
  for (const file of row.write_scope) {
    if (await readFirstEntryExists(file, effectiveBaseRef, targetDir)) existing.push(file);
  }

  const opts: CreateHandoffOpts = {
    ...input,
    title: input.title ?? row.title,
    mode: input.mode ?? 'implement',
    work_item: workItem,
    slice,
    write_scope: row.write_scope,
    read_first: [...existing, workItemRelativePath],
    objective: sliceObjective,
    acceptance,
    validation: [row.validation],
    ...fixupGrants,
    base_ref: isFixup ? fixupChainEnd : codeBaseRef,
  };
  return ok({ opts, resumedFrom });
}

/** Options `createResolutionHandoff` accepts: `work_item` plus the grants a resolution copies from the chain end (caller override wins), the way a fix-up copies them. */
export interface CreateResolutionHandoffInput {
  dir: string;
  work_item: string;
  credentials?: string[];
  web?: boolean;
  runtime_envs?: string[];
  data_mounts?: string[];
  export_mounts?: string[];
  worker_timeout_seconds?: number;
  vars?: string[];
}

/** `git log --oneline <range> -- <path>` as a list of trimmed, non-empty lines; a git failure fails the call closed. */
async function logOnelineForPath(dir: string, range: string, path: string): Promise<DispatchResult<string[]>> {
  try {
    const { stdout } = await execFile('git', ['log', '--oneline', range, '--', path], { cwd: dir });
    return ok(stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0));
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to list commits ${range} touching "${path}" in ${dir}.`, err);
  }
}

/**
 * Resolves `work_item` into a conflict-resolution handoff's options: finds the work item's chain
 * end, trial-merges `HEAD` into it (ours = chain end, theirs = `HEAD` — the spec's own point on
 * "the merge of merge_head into the chain end"), and builds `write_scope` from exactly the
 * conflicted paths. Refuses `INVALID_HANDOFF` when there is no unmerged delivery to resolve, or when
 * the trial merge is clean (nothing to resolve); refuses the unfinished-work gate
 * (`checkUnfinishedTailBlocks`, `allow: null` — any non-empty tail blocks a resolution, the same as
 * every other step) before either of those; refuses `SLICE_NOT_READY`/`resolution_limit` at the
 * chain's own cap; refuses `BAD_RECORD` when a conflicted path lies outside every slice row's
 * write_scope (a chain can only conflict on a path it changed).
 */
async function resolveResolutionOpts(
  input: CreateResolutionHandoffInput,
  targetDir: string,
): Promise<DispatchResult<{ opts: CreateHandoffOpts; mergeHead: string }>> {
  const workItem = input.work_item;
  if (!/^WK-\d{4}$/.test(workItem)) {
    return fail('MISSING_FIELD', `work_item must match /^WK-\\d{4}$/; got: ${workItem}`);
  }

  const limitsConfig = await loadLimitsConfig(targetDir);
  if (!limitsConfig.ok) return limitsConfig;

  const head = await findWorkItemChainHead(targetDir, workItem);
  if (!head.ok) return head;
  if (head.data === null) {
    return fail(
      'INVALID_HANDOFF',
      `${workItem} has no unmerged delivery; resolve_conflicts has nothing to resolve a conflict on.`,
    );
  }

  const chainResult = await walkChain(targetDir, head.data.branch);
  if (!chainResult.ok) return chainResult;
  const { membersNewestFirst, unfinishedTail } = chainResult.data;

  const tailCheck = checkUnfinishedTailBlocks(unfinishedTail, null, `A conflict resolution of ${workItem}`);
  if (!tailCheck.ok) return tailCheck;

  let headSha: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: targetDir });
    headSha = stdout.trim();
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to resolve HEAD in ${targetDir}.`, err);
  }

  const trial = await trialMerge(targetDir, head.data.sha, headSha);
  if (!trial.ok) return trial;
  if (trial.data.conflicts.length === 0) {
    return fail(
      'INVALID_HANDOFF',
      `${head.data.branch} merges clean with HEAD (${headSha}); there is nothing for resolve_conflicts to resolve.`,
    );
  }
  const conflicts = [...trial.data.conflicts].sort();

  const workItemRelativePath = `wiki/issues/${workItem}.md`;
  let workItemText: string;
  try {
    workItemText = await readFile(join(targetDir, workItemRelativePath), 'utf-8');
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Work item ${workItemRelativePath} not found in ${targetDir}.`, err);
  }
  const slices = readSlices(workItemText);
  if (!slices.ok) return fail('PARSE_ERROR', `${workItemRelativePath}: ${slices.message}`, slices);

  const unionScope = slices.data.flatMap((row) => row.write_scope);
  const scopeCheck = checkWriteScope(conflicts, unionScope);
  if (!scopeCheck.ok) {
    return fail(
      'BAD_RECORD',
      `${head.data.branch}'s trial merge with HEAD conflicts in ${scopeCheck.offendingPaths.join(', ')}, outside every ` +
        `slice row's write_scope in ${workItemRelativePath}. A chain can only conflict on a path it changed; this names a ` +
        'defect in the chain or the work item record. Next step: report to the operator.',
      { reason: 'resolution_out_of_scope', paths: scopeCheck.offendingPaths },
    );
  }

  const resolutionCount = membersNewestFirst.filter((member) => member.mergeHead !== undefined).length;
  const resolutionLimit = resolveResolutionLimit(limitsConfig.data);
  if (resolutionCount >= resolutionLimit) {
    const resolutionIds = membersNewestFirst.filter((member) => member.mergeHead !== undefined).map((member) => member.hoId);
    return fail(
      'SLICE_NOT_READY',
      `${head.data.branch} already holds ${resolutionCount} conflict resolution(s) (the limit is ${resolutionLimit}; raise it ` +
        `with "max_conflict_resolutions_per_chain" in wiki/.dispatch/limits.json): ${resolutionIds.join(', ')}. One more is ` +
        'refused. Next step: report to the operator.',
      { reason: 'resolution_limit', resolutions: resolutionIds, limit: resolutionLimit },
    );
  }

  const originalParsed = await parseHandoff(join(targetDir, 'wiki', 'handoffs', `${head.data.hoId}.md`));
  if (!originalParsed.ok) {
    return fail(
      'BAD_RECORD',
      `${workItem}'s chain end names wiki/handoffs/${head.data.hoId}.md, which could not be parsed: ${originalParsed.message}`,
    );
  }
  const original = originalParsed.data;

  const sliceSource = membersNewestFirst.find((member) => member.handoff.slice !== undefined);
  if (sliceSource === undefined) {
    return fail('BAD_RECORD', `${workItem}'s chain has no slice or fix-up delivery to read validation from.`);
  }
  const sliceRow = slices.data.find((row) => row.id === sliceSource.handoff.slice);
  if (sliceRow === undefined) {
    return fail(
      'BAD_RECORD',
      `${workItem}'s chain end delivers slice "${sliceSource.handoff.slice}", but ${workItemRelativePath} has no such row.`,
    );
  }

  let mergeBaseSha: string;
  try {
    const { stdout } = await execFile('git', ['merge-base', head.data.sha, headSha], { cwd: targetDir });
    mergeBaseSha = stdout.trim();
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to compute the merge base of ${head.data.branch} and HEAD (${headSha}) in ${targetDir}.`, err);
  }

  const existing: string[] = [];
  for (const path of conflicts) {
    if (await readFirstEntryExists(path, head.data.branch, targetDir)) existing.push(path);
  }

  const objectiveLines: string[] = [
    `This handoff resolves a conflict on ${workItem}'s chain (branch dispatch/${workItem}): git's merge of main ` +
      `commit ${headSha} into the chain end ${head.data.sha}. Keep the intent of both sides. Change nothing outside ` +
      'the conflicted paths. Leave no conflict block.',
    '',
  ];
  for (const path of conflicts) {
    const mainCommits = await logOnelineForPath(targetDir, `${mergeBaseSha}..${headSha}`, path);
    if (!mainCommits.ok) return mainCommits;
    const chainCommits = await logOnelineForPath(targetDir, `${mergeBaseSha}..${head.data.sha}`, path);
    if (!chainCommits.ok) return chainCommits;
    objectiveLines.push(
      `### ${path}`,
      `Main commits since the merge base: ${mainCommits.data.length > 0 ? mainCommits.data.join('; ') : '(none)'}`,
      `Chain deliveries that changed it: ${chainCommits.data.length > 0 ? chainCommits.data.join('; ') : '(none)'}`,
      '',
    );
  }
  const objective = objectiveLines.join('\n').trimEnd();

  const pathList = conflicts.join(', ');
  const acceptance = [
    `Keep the intent of both sides of the merge for ${pathList}`,
    `Change nothing outside the conflicted paths (${pathList})`,
    `Leave no conflict block (no "<<<<<<<"/"======="/">>>>>>>" marker git wrote) in ${pathList}`,
  ];

  const opts: CreateHandoffOpts = {
    dir: targetDir,
    title: `Resolve a conflict on ${workItem}'s chain`,
    mode: 'implement',
    work_item: workItem,
    write_scope: conflicts,
    read_first: [...existing, workItemRelativePath],
    objective,
    acceptance,
    validation: [sliceRow.validation],
    base_ref: head.data.branch,
    runtime_envs: input.runtime_envs ?? original.runtime_envs,
    vars: input.vars ?? original.vars,
    data_mounts: input.data_mounts ?? original.data_mounts,
    export_mounts: input.export_mounts ?? original.export_mounts,
    credentials: input.credentials ?? original.credentials,
    web: input.web ?? original.web,
    worker_timeout_seconds: input.worker_timeout_seconds ?? original.worker_timeout_seconds,
  };

  return ok({ opts, mergeHead: headSha });
}

/**
 * Authors a conflict-resolution handoff for `work_item` (dispatch's `resolve_conflicts: true`
 * form): `mode: implement`, `base_ref: dispatch/<work_item>`, `merge_head` the `HEAD`
 * sha read at authoring, `write_scope` exactly the conflicted paths of the trial merge, and the
 * grants copied from the chain end's handoff the way a fix-up copies them. Every refusal
 * `resolveResolutionOpts` gives is returned unchanged, before any id is allocated or any file is
 * written.
 */
export async function createResolutionHandoff(
  input: CreateResolutionHandoffInput,
): Promise<DispatchResult<CreateHandoffResult>> {
  const targetDir = resolve(input.dir);

  const resolved = await resolveResolutionOpts(input, targetDir);
  if (!resolved.ok) return resolved;
  let { opts, mergeHead } = resolved.data;

  const readingList = await buildReadingList({
    dir: targetDir,
    kind: 'implement',
    work_item: opts.work_item,
    base_ref: opts.base_ref ?? null,
    already: opts.read_first ?? [],
  });
  if (!readingList.ok) return readingList;
  opts = { ...opts, read_first: [...(opts.read_first ?? []), ...readingList.data.entries] };

  const timeoutCheck = checkWorkerTimeoutSeconds(opts.worker_timeout_seconds);
  if (!timeoutCheck.ok) return timeoutCheck;

  const writeScopeCheck = await checkWriteScopeEntriesForAuthoring(targetDir, opts.write_scope ?? [], opts.base_ref);
  if (!writeScopeCheck.ok) return writeScopeCheck;

  const templateResult = await loadHandoffTemplate(targetDir);
  if (!templateResult.ok) return templateResult;

  const allocResult = await allocate({ dir: targetDir, prefix: 'HO' });
  if (!allocResult.ok) return fail('ALLOCATION_FAILED', allocResult.message);
  const id = allocResult.data.id;
  const handoffRelativePath = `wiki/handoffs/${id}.md`;
  const handoffPath = join(targetDir, handoffRelativePath);
  const content = renderHandoff(id, opts, {}, { merge_head: mergeHead });

  try {
    await writeFile(handoffPath, content, 'utf-8');
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write handoff at ${handoffPath}.`, err);
  }

  return ok({
    handoffId: id,
    handoffPath,
    handoffRelativePath,
    writeScope: opts.write_scope ?? [],
  });
}


/** Explicit path, for every mode but implement: the fields the slice path derives must all be present. */
function requireExplicitFields(input: CreateHandoffInput): DispatchResult<CreateHandoffOpts> {
  const { title, mode, acceptance, validation } = input;
  if (title === undefined || mode === undefined || acceptance === undefined || validation === undefined) {
    return fail('MISSING_FIELD', 'title, mode, acceptance and validation are required unless work_item and slice are given.');
  }
  if (mode === 'implement') {
    return fail('MISSING_FIELD', IMPLEMENT_FROM_SLICE);
  }
  return ok({ ...input, title, mode, acceptance, validation });
}

export async function createHandoff(
  input: CreateHandoffInput,
): Promise<DispatchResult<CreateHandoffResult>> {
  const targetDir = resolve(input.dir);
  let opts: CreateHandoffOpts;
  let resumedFrom: string[] = [];
  if (input.slice !== undefined) {
    const resolved = await resolveSliceOpts(input, targetDir);
    if (!resolved.ok) return resolved;
    ({ opts, resumedFrom } = resolved.data);
  } else {
    const resolved = requireExplicitFields(input);
    if (!resolved.ok) return resolved;
    opts = resolved.data;
  }

  // Every handoff dispatch writes carries kb's default standing doc, the
  // repository's standing docs for its kind, and its work item's docs -- after its own
  // first entries, which is exactly opts.read_first at this point on every path (the
  // slice row's existing files + the work item path; the caller's own read_first on a job).
  const readingList = await buildReadingList({
    dir: targetDir,
    kind: opts.mode,
    work_item: opts.work_item,
    base_ref: opts.base_ref ?? null,
    already: opts.read_first ?? [],
  });
  if (!readingList.ok) return readingList;
  opts = { ...opts, read_first: [...(opts.read_first ?? []), ...readingList.data.entries] };

  const timeoutCheck = checkWorkerTimeoutSeconds(opts.worker_timeout_seconds);
  if (!timeoutCheck.ok) return timeoutCheck;

  const writeScopeCheck = await checkWriteScopeEntriesForAuthoring(targetDir, opts.write_scope ?? [], opts.base_ref);
  if (!writeScopeCheck.ok) return writeScopeCheck;

  const templateResult = await loadHandoffTemplate(targetDir);
  if (!templateResult.ok) return templateResult;

  const stampsResult = await resolveStamps(targetDir, opts);
  if (!stampsResult.ok) return stampsResult;

  const allocResult = await allocate({ dir: targetDir, prefix: 'HO' });
  if (!allocResult.ok) return fail('ALLOCATION_FAILED', allocResult.message);
  const id = allocResult.data.id;
  const handoffRelativePath = `wiki/handoffs/${id}.md`;
  const handoffPath = join(targetDir, handoffRelativePath);
  const content = renderHandoff(id, opts, stampsResult.data);

  try {
    await writeFile(handoffPath, content, 'utf-8');
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write handoff at ${handoffPath}.`, err);
  }

  return ok({
    handoffId: id,
    handoffPath,
    handoffRelativePath,
    writeScope: opts.write_scope ?? [],
    ...(resumedFrom.length > 0 ? { resumedFrom } : {}),
  });
}
