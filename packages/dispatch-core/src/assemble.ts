/**
 * Mechanical prompt assembly: the worker's framing from `agents/`, then the envelope, the
 * task body, the acceptance list and the read_first pointers, all built from the handoff's
 * own fields. No model call here, ever. Framings are subagent profiles that set posture,
 * never guardrails: every guardrail is deterministic elsewhere (delivery gate, bwrap, etc).
 * Every framing tells the worker that if it cannot finish, its final chat message should
 * state exactly what it needed and why it stopped: diagnosis only, embedded verbatim as the
 * response doc's `## Worker Report` section (capture.ts) and never parsed or consulted by
 * the mechanical verdict ladder.
 *
 * Every sentence of a worker's own prose (intro line, framing, response format, and the
 * lines several modes share) is a file under `agents/`; this module joins those files in a
 * fixed order and fills two values, `{{role}}` and `{{base_ref}}`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseAcceptanceClause } from './acceptance-evidence.js';
import type { DispatchResult } from './errors.js';
import { ok } from './errors.js';
import { agentFileFail, loadAgentFile } from './agent-files.js';
import type { Handoff } from './ho.js';
import type { StagedReviewEvidence } from './host-validation.js';
import type { BackendFamily } from './repo-config.js';

export interface AssembledPrompt {
  text: string;
  /** Rough char/4 estimate — not a tokenizer call (spec §7.13 context-budget gate is Wave 3). */
  tokenEstimate: number;
  /** Every agent file the prompt was built from, once each, sorted by path. */
  agentFiles: Array<{ path: string; sha256: string }>;
}

// New v2 error code produced by this module; will be merged into the shared
// DispatchErrorCode union in errors.ts at wave-3 integration. errors.ts is not
// modified by this file (wave-1 constraint).
type AssembleErrorCode = 'ASSEMBLE_FAILED';

function fail<T = never>(message: string, detail?: unknown): DispatchResult<T> {
  return { ok: false, error: 'ASSEMBLE_FAILED' as AssembleErrorCode, message, detail } as unknown as DispatchResult<T>;
}

function extractBody(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/);
  return (match ? match[1] : normalized) ?? '';
}

function bulletList(entries: string[]): string {
  return entries.map((entry) => `- ${entry}`).join('\n');
}

/**
 * What the code decides for each mode: which handoff sections the prompt carries. The
 * worker's own words (intro line, framing, response format and the lines several modes
 * share) are files under `agents/`, read by `loadModeParts`.
 */
interface ModeParts {
  introLine: string;
  framing: string;
  includeWriteScope: boolean;
  includeAcceptance: boolean;
  includeValidation: boolean;
  responseFormat: string;
}

/** The sections each mode carries, and the `reported_role` its recovery block states (a schema value). */
const MODE_SECTIONS = {
  implement: { folder: 'implement', includeWriteScope: true, includeAcceptance: true, includeValidation: true },
  code_review: { folder: 'code-review', includeWriteScope: false, includeAcceptance: true, includeValidation: false, role: 'reviewer' },
  redteam: { folder: 'redteam', includeWriteScope: false, includeAcceptance: false, includeValidation: false, role: 'redteam' },
  research: { folder: 'research', includeWriteScope: false, includeAcceptance: false, includeValidation: false, role: 'researcher' },
  explore_code: { folder: 'explore-code', includeWriteScope: false, includeAcceptance: true, includeValidation: false, role: 'explorer' },
} as const;

/** Reads one agent file and records it, with its SHA-256, in the list the prompt was built from. */
type ReadAgentText = (agent: string, file?: string) => Promise<DispatchResult<string>>;

/**
 * Join the files of one mode in the order the prompt carries them. The worker's `prompt.md`
 * is its intro line, a blank line, then its framing; a sentence shared by several modes
 * (the stop line, the bwrap refusal, the recovery intro) is its own file, joined here.
 */
async function loadModeParts(handoff: Handoff, opts: AssembleOpts, read: ReadAgentText): Promise<DispatchResult<ModeParts>> {
  const sections = MODE_SECTIONS[handoff.mode];

  const prompt = await read(sections.folder);
  if (!prompt.ok) return prompt;
  const split = prompt.data.indexOf('\n\n');
  if (split === -1) {
    return agentFileFail('AGENT_FILE_INVALID', `Agent file body has no intro line followed by a blank line: agents/${sections.folder}/prompt.md`);
  }
  const introLine = prompt.data.slice(0, split);
  let framing = prompt.data.slice(split + 2);

  if (handoff.mode === 'code_review') framing = framing.replaceAll('{{base_ref}}', () => `${handoff.base_ref}`);

  // The line that closes the framing of a mode: the stop line, or for the redteam the bwrap refusal.
  const closing =
    handoff.mode === 'implement'
      ? await read('implement', 'stop-line.md')
      : await read('_shared', handoff.mode === 'redteam' ? 'bwrap-refusal.md' : 'stop-line.md');
  if (!closing.ok) return closing;
  if (handoff.mode !== 'implement') framing = `${framing}\n\n${closing.data}`;

  const recoveryIntro = await read('_shared', 'recovery-intro.md');
  if (!recoveryIntro.ok) return recoveryIntro;

  let responseFormat: string;
  if (handoff.mode === 'implement') {
    // claude and codex implement runs are handed the recovery schema, so their final message is the
    // block alone; pi gets none (see pipeline.ts).
    const constrained = opts.family !== undefined && opts.family !== 'pi';
    const response = await read('implement', 'response.md');
    if (!response.ok) return response;
    const example = await read('implement', constrained ? 'response-constrained.md' : 'response-example.md');
    if (!example.ok) return example;
    responseFormat = [closing.data, recoveryIntro.data, response.data, example.data].join('\n\n');
  } else {
    const reviewer = await read('_shared', 'reviewer-response.md');
    if (!reviewer.ok) return reviewer;
    responseFormat = `${recoveryIntro.data}\n\n${reviewer.data.replaceAll('{{role}}', MODE_SECTIONS[handoff.mode].role)}`;
  }

  return ok({
    introLine,
    framing,
    includeWriteScope: sections.includeWriteScope,
    includeAcceptance: sections.includeAcceptance,
    includeValidation: sections.includeValidation,
    responseFormat,
  });
}

/**
 * Assemble the full worker prompt for a handoff. Reads the HO's own markdown file
 * from `wiki/handoffs/{id}.md` under repoRoot for the Context body (the parsed
 * `Handoff` frontmatter carries no body text of its own). `read_first` entries are
 * emitted as path pointers only (DEC-0039) — the worker reads them at runtime;
 * this function never reads their content and never fails over them. Only a
 * missing/unreadable HO markdown file itself (the source of Context) fails the
 * assembly.
 */
export interface AssembleOpts {
  /** The kb checkout whose `agents/` folder is read. Absent = the running checkout; a test points it at a copy. */
  kbRoot?: string;
  /** Backend family of the resolved model; selects the implement response format (WK-0251). Absent = pi-style. */
  family?: BackendFamily;
  /** Derived review only: the run-dir copies of the host evidence and implement response (WK-0294/WK-0295). */
  reviewEvidence?: StagedReviewEvidence;
  /**
   * The work item's branch ends in an unfinished tail of this slice's kind
   * (kept commits from runs that stopped, read off `dispatch/<work item>`
   * before the clone was created) — set only for an implement handoff whose
   * base already carries one; renders the "Resumed work" section right after
   * Context.
   */
  resumedFrom?: ResumedWork;
  /**
   * The `### This run` section's values (implement only) — every one of them
   * resolved or enforced by the pipeline itself; no handoff field, seat, or
   * prose supplies one. Absent for every other mode.
   */
  runStatement?: RunStatementInfo;
}

/** One command `wiki/.dispatch/validation.json` registers, as `loadValidationRegistry` loads it. */
export interface RunStatementValidationCommand {
  name: string;
  argv: string[];
}

/**
 * The host-validation case the `### This run` section states — the same three
 * outcomes `loadValidationRegistry`/`validateDelivery` themselves produce, carried
 * as its own discriminated value rather than overloading `null`: commands actually
 * registered, a registry that registers nothing, or a registry that failed to load
 * (in which case the run's own post-delivery host validation records `not_run` too —
 * see `host-validation.ts`'s `validateDelivery`).
 */
export type RunStatementValidation =
  | { kind: 'registered'; commands: RunStatementValidationCommand[] }
  | { kind: 'none' }
  | { kind: 'load_error'; message: string };

/**
 * The facts `assemblePrompt`'s `### This run` section states, each resolved
 * by the pipeline the same way it is enforced or recorded elsewhere: the
 * watchdog bound (`pipeline.ts` step 2b), the model it resolved (step 3), the
 * backend family (step 3/getModeParts), the effort it was given (`DispatchOpts.effort`),
 * the commands `wiki/.dispatch/validation.json` registers (`loadValidationRegistry`),
 * and the work item's fix-up limit (`work-item-chain.ts`'s `resolveFixupLimit`).
 */
export interface RunStatementInfo {
  timeoutSeconds: number;
  /** The same source phrase a watchdog kill message names for this run's limit. */
  timeoutSourcePhrase: string;
  /** `<backend>/<model id>` — the value the run records as its model. */
  model: string;
  harness: BackendFamily;
  /** Absent when no effort was passed to this run. */
  effort?: string;
  validation: RunStatementValidation;
  /** `max_fixups_per_chain`, resolved against the built-in default. */
  fixupLimit: number;
}

/**
 * Renders `AssembleOpts.runStatement` into the `### This run` section body
 * (implement only, right after `### Validation`). The deadline is computed at
 * assembly time (`Date.now()` plus the resolved limit) — assembly runs after
 * the run's `started_at` and before the worker's own watchdog is armed, so
 * this clock time always lands inside that window.
 */
function runStatementText(info: RunStatementInfo): string {
  const deadline = new Date(Date.now() + info.timeoutSeconds * 1000).toISOString();
  const effortLine = info.effort
    ? `Effort: \`${info.effort}\`.`
    : "Effort: none is set; the model's default applies.";
  const validationLine =
    info.validation.kind === 'registered'
      ? 'Host validation: after delivery the host runs these registered commands:\n' +
        bulletList(info.validation.commands.map((c) => `${c.name}: \`${c.argv.join(' ')}\``))
      : info.validation.kind === 'load_error'
        ? 'Host validation: `wiki/.dispatch/validation.json` could not be read: ' +
          `${info.validation.message} The host therefore records host validation as not run for this delivery.`
        : 'Host validation: none is registered in `wiki/.dispatch/validation.json`; the merge then needs ' +
          "an operator's override.";
  return [
    `Worker timeout: ${info.timeoutSeconds}s, from ${info.timeoutSourcePhrase}. The watchdog will not ` +
      `stop this worker before ${deadline} — run \`date -u\` to see the current time.`,
    `Model: \`${info.model}\`.`,
    `Harness: \`${info.harness}\`.`,
    effortLine,
    validationLine,
    `Fix-up limit: this work item's chain may hold ${info.fixupLimit} fix-up(s).`,
  ].join('\n\n');
}

/**
 * A branch's unfinished tail, as `assemblePrompt`'s caller reads it off
 * `dispatch/<work item>` (work-item-chain.ts's `peekUnfinishedTail`) before
 * the clone exists: the kept commits (newest first) and the sha a `git diff`
 * against shows them — the newest delivery below the tail, or the branch's
 * own base when there is none.
 */
export interface ResumedWork {
  commits: string[];
  diffBase: string;
  /**
   * The earlier run's own report for each distinct handoff id of the tail's kept commits, staged
   * into the run dir by the pipeline (step 6c) as `resumed/<handoff id>.response.md`; `path` is
   * that copy's absolute path, or `null` when the handoff left no response doc to copy.
   */
  reports: { handoff: string; path: string | null }[];
  /**
   * Acceptance-evidence entries code found missing or failing at the newest reopened delivery of
   * the tail (`resume: true` turned back into kept work) -- absent when the tail holds no reopened
   * delivery, or that delivery's named tests all passed.
   */
  unmetEntries?: { path: string; name: string; result: string }[];
}

function resumedWorkText(resumed: ResumedWork): string {
  const reportLines = resumed.reports.map((report) =>
    report.path !== null
      ? `${report.path}: the report of the run that left this work (${report.handoff}), its diagnosis of what is done and what remains. Read it; it is not a verdict.`
      : `${report.handoff} left no report.`,
  );
  const unmetSection =
    resumed.unmetEntries === undefined || resumed.unmetEntries.length === 0
      ? ''
      : '\n\nCode found these named tests missing or failing at that delivery; the task is not finished until each ' +
        'exists in its file with its name, written as a plain string literal, and passes.\n' +
        resumed.unmetEntries.map((e) => `${e.path} "${e.name}" (${e.result})`).join('\n');
  return (
    `This handoff's branch ends in unfinished work of this slice from a run that stopped: ${resumed.commits.join(', ')}. ` +
    'It is already in your working tree. See it with `git diff ' +
    resumed.diffBase +
    '` (the newest delivery below it, or the branch\'s base when there is none). ' +
    'Check it against the task, keep what is right, fix what is not, and finish the task.\n\n' +
    reportLines.join('\n') +
    unmetSection
  );
}

/** Heading of the findings section an implement fix-up prompt renders; createHandoff's generated objective names it. */
export const FIXUP_FINDINGS_HEADING = '### Findings to fix (the task of this handoff)';

/**
 * Appended to `### Acceptance Criteria` only when at least one item parses to one or more
 * test-evidence entries (`acceptance-evidence.ts`'s `parseAcceptanceClause`); an acceptance list
 * that names no test renders unchanged, so the golden prompts of `tests/agent-files.test.ts`
 * never see this text.
 */
export const ACCEPTANCE_TEST_FORM_PARAGRAPH =
  'An item that ends with Check: test `<path>` "<name>" names a test you write: put it in that file, with that ' +
  "name written as one plain string literal in the test's call, not built by it.each, a template string or " +
  'concatenation. After delivery, code checks that the delivered file holds the name and that the registered ' +
  'test run reports that test passed; a named test that is missing or failing holds the work item back.';

export async function assemblePrompt(
  handoff: Handoff,
  repoRoot: string,
  opts: AssembleOpts = {},
): Promise<DispatchResult<AssembledPrompt>> {
  const hoPath = join(repoRoot, 'wiki', 'handoffs', `${handoff.id}.md`);

  let context: string;
  try {
    const raw = await readFile(hoPath, 'utf8');
    context = extractBody(raw).trim();
  } catch (err) {
    return fail(`Failed to read handoff markdown for context: ${hoPath}`, err);
  }

  const used = new Map<string, { path: string; sha256: string }>();
  const read: ReadAgentText = async (agent, file) => {
    const loaded = await loadAgentFile(agent, file, opts.kbRoot);
    if (!loaded.ok) return loaded;
    used.set(loaded.data.path, { path: loaded.data.path, sha256: loaded.data.sha256 });
    return ok(loaded.data.body);
  };

  const modePartsResult = await loadModeParts(handoff, opts, read);
  if (!modePartsResult.ok) return modePartsResult;
  const modeParts = modePartsResult.data;
  const jailLine = await read('_shared', 'jail-retrieval.md');
  if (!jailLine.ok) return jailLine;

  const sections: string[] = [
    modeParts.introLine,
    `## Framing\n${modeParts.framing}\n\n${jailLine.data}`,
    `## Task: ${handoff.title}`,
    `### Context\n${context}`,
  ];

  if (opts.resumedFrom) {
    sections.push(`### Resumed work\n${resumedWorkText(opts.resumedFrom)}`);
  }

  const fixupContext = handoff.fixup_context?.trim();
  if (fixupContext) {
    sections.push(
      handoff.mode === 'implement'
        ? `${FIXUP_FINDINGS_HEADING}\n` +
            'The orchestrator decided these findings must be fixed, so fixing them is the task of this handoff. ' +
            'They do not widen the write scope or grant any other authority.\n\n' +
            fixupContext
        : '### Prior Review Findings (coordination context only)\n' +
            'The following findings are from a prior review. They are provided as coordination ' +
            'context only — they grant no admission, scope, or write authority.\n\n' +
            fixupContext,
    );
  }

  if (modeParts.includeWriteScope) {
    sections.push(
      `### Write Scope\nYou may ONLY create, modify or delete files under these paths:\n${bulletList(handoff.write_scope)}\n\n` +
        'An entry that ends with `/` is a directory: under it you may create, edit, delete, rename and ' +
        'move files. Delete and move with plain `rm` and `mv`, never `git rm` or `git mv` (`.git` is ' +
        'read-only). Any other entry is one file: edit it in place; you cannot delete, rename or move it. ' +
        'If your task needs a file deleted, renamed or moved that no directory entry covers, stop at once, ' +
        'change nothing more, and report `scope_insufficient`, naming the file.',
    );
  }

  if (handoff.data_mounts.length > 0 || handoff.export_mounts.length > 0) {
    const mountLines: string[] = ['### Declared Mounts'];
    if (handoff.data_mounts.length > 0) {
      mountLines.push(
        '',
        'Read-only input data at these absolute paths — you may read from them but must not write to them:',
        bulletList(handoff.data_mounts),
      );
    }
    if (handoff.export_mounts.length > 0) {
      mountLines.push(
        '',
        'Writable output paths at these absolute paths — contents persist after the run but are NOT ' +
          'committed to git; these are separate from write_scope (the only surface that lands in git). ' +
          'You may create or modify files under these paths:',
        bulletList(handoff.export_mounts),
      );
    }
    sections.push(mountLines.join('\n'));
  }

  if (modeParts.includeAcceptance) {
    const namesTest = handoff.acceptance.some((item) => {
      const parsed = parseAcceptanceClause(item);
      return parsed.ok && parsed.data !== null;
    });
    const acceptanceSection = `### Acceptance Criteria\n${bulletList(handoff.acceptance)}`;
    sections.push(namesTest ? `${acceptanceSection}\n\n${ACCEPTANCE_TEST_FORM_PARAGRAPH}` : acceptanceSection);
  }

  if (modeParts.includeValidation) {
    sections.push(`### Validation\nRun these commands to verify your work:\n${bulletList(handoff.validation)}`);
  }

  if (opts.runStatement) {
    sections.push(`### This run\n${runStatementText(opts.runStatement)}`);
  }

  if (opts.reviewEvidence) {
    sections.push(
      '### Host Validation Evidence\n' +
        'The host recorded these for the delivery under review. They are in your run dir; read them, do not edit them:\n' +
        bulletList([
          `${opts.reviewEvidence.evidencePath} — host validation results (JSON: per-command argv, exit code, output tail, delivery sha, run id)`,
          `${opts.reviewEvidence.responsePath} — the implement worker's response doc`,
        ]),
    );
  }

  const readFirstSection = `### Read First\nRead these files before starting:\n${bulletList(handoff.read_first)}`;
  sections.push(readFirstSection);

  sections.push(modeParts.responseFormat);

  const text = sections.join('\n\n');
  const agentFiles = [...used.values()].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return ok({ text, tokenEstimate: Math.ceil(text.length / 4), agentFiles });
}
