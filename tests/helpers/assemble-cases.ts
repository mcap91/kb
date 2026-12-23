/**
 * Fixed handoffs for the assembler tests, and a function that assembles one into a prompt.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { assemblePrompt, parseHandoffContent } from '../../packages/dispatch-core/src/index.js';
import type { AssembleOpts, AssembledPrompt } from '../../packages/dispatch-core/src/assemble.js';

export function handoff(id: string, mode: string, extra: string[] = [], body = 'Do the described work.'): string {
  const writes = mode === 'implement' ? ['write_scope: ["src/widgets/", "docs/widgets.md"]'] : ['write_scope: []'];
  const dataMounts = extra.includes('mounts') ? 'data_mounts: ["/data/in"]' : 'data_mounts: []';
  const exportMounts = extra.includes('mounts') ? 'export_mounts: ["/data/out"]' : 'export_mounts: []';
  const fixup = extra.includes('fixup') ? 'fixup_context: "Prior review flagged a missing null-check in the parser."\n' : '';
  return `---
id: ${id}
title: "Fixed case ${id}"
mode: ${mode}
${writes[0]}
base_ref: ${mode === 'code_review' ? 'dispatch/WK-9001' : 'null'}
web: false
credentials: []
${dataMounts}
${exportMounts}
read_first: ["README.md", "docs/guide.md"]
${fixup}acceptance:
  - "AC-1: the widget renders without throwing"
  - "AC-2: empty input is refused"
validation:
  - "npm test -- widgets"
status: draft
---

${body}
`;
}

export interface Case {
  name: string;
  id: string;
  content: string;
  opts: AssembleOpts;
}

const EVIDENCE = {
  evidencePath: '/runs/HO-9002/RUN-1/host-validation.json',
  responsePath: '/runs/HO-9002/RUN-1/response.md',
};

export const CASES: Case[] = [
  { name: 'implement pi', id: 'HO-9001', content: handoff('HO-9001', 'implement'), opts: { family: 'pi' } },
  { name: 'implement claude with fixup_context', id: 'HO-9002', content: handoff('HO-9002', 'implement', ['fixup']), opts: { family: 'claude' } },
  { name: 'implement codex', id: 'HO-9003', content: handoff('HO-9003', 'implement'), opts: { family: 'codex' } },
  {
    name: 'implement resumed, with a data mount and an export mount',
    id: 'HO-9004',
    content: handoff('HO-9004', 'implement', ['mounts']),
    opts: { family: 'claude', resumedFrom: {
      commits: ['abc1234 first', 'def5678 second'],
      diffBase: '0123abc',
      reports: [
        { handoff: 'HO-9011', path: '/runs/HO-9004/RUN-1/resumed/HO-9011.response.md' },
        { handoff: 'HO-9012', path: null },
      ],
    } },
  },
  { name: 'code_review with review evidence', id: 'HO-9005', content: handoff('HO-9005', 'code_review'), opts: { reviewEvidence: EVIDENCE } },
  { name: 'code_review with fixup_context', id: 'HO-9006', content: handoff('HO-9006', 'code_review', ['fixup']), opts: {} },
  { name: 'redteam', id: 'HO-9007', content: handoff('HO-9007', 'redteam'), opts: {} },
  { name: 'research', id: 'HO-9008', content: handoff('HO-9008', 'research'), opts: {} },
  { name: 'explore_code', id: 'HO-9009', content: handoff('HO-9009', 'explore_code'), opts: {} },
];

/** Assemble one fixed case; `kbRoot` points the assembler at a copy of the agent files. */
export async function assembleCase(c: { id: string; content: string; opts: AssembleOpts }, kbRoot?: string): Promise<AssembledPrompt> {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'kb-assemble-case-'));
  await mkdir(path.join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(path.join(repoRoot, 'wiki', 'handoffs', `${c.id}.md`), c.content, 'utf8');
  const parsed = parseHandoffContent(c.content, `${c.id}.md`);
  if (!parsed.ok) throw new Error(`fixture failed to parse: ${parsed.message}`);
  try {
    const result = await assemblePrompt(parsed.data, repoRoot, { ...c.opts, ...(kbRoot ? { kbRoot } : {}) });
    if (!result.ok) throw new Error(`assemblePrompt failed: ${result.error} ${result.message}`);
    return result.data;
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

