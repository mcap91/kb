/**
 * The assembled worker prompt of nine fixed handoffs, pinned by SHA-256. The hashes were taken
 * with the assembler before the worker prose moved out of code into agents/; a hash that
 * differs prints the assembled text. A change to a worker's wording on purpose re-takes the
 * hashes in the same change, and names the changed text.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { assemblePrompt, parseHandoffContent } from '../packages/dispatch-core/src/index.js';
import type { AssembleOpts } from '../packages/dispatch-core/src/assemble.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

function handoff(id: string, mode: string, extra: string[] = [], body = 'Do the described work.'): string {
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

interface Case {
  name: string;
  id: string;
  content: string;
  opts: AssembleOpts;
  sha256: string;
}

const EVIDENCE = {
  evidencePath: '/runs/HO-9002/RUN-1/host-validation.json',
  responsePath: '/runs/HO-9002/RUN-1/response.md',
};

const CASES: Case[] = [
  { name: 'implement pi', id: 'HO-9001', content: handoff('HO-9001', 'implement'), opts: { family: 'pi' }, sha256: 'd19bb3c2350b499f6e012671a32f610ebb35bc33d015feae4f07f753ac69f4a5' },
  { name: 'implement claude with fixup_context', id: 'HO-9002', content: handoff('HO-9002', 'implement', ['fixup']), opts: { family: 'claude' }, sha256: '16e7b044141996925ddfb93d5719057111d91d6de6f436506cbb9f15a7567c06' },
  { name: 'implement codex', id: 'HO-9003', content: handoff('HO-9003', 'implement'), opts: { family: 'codex' }, sha256: 'c0a0f250c622c7d1dc1921ee8389b51f116dd74b53ee15581ad93d554f8366f5' },
  {
    name: 'implement resumed, with a data mount and an export mount',
    id: 'HO-9004',
    content: handoff('HO-9004', 'implement', ['mounts']),
    opts: { family: 'claude', resumedFrom: { commits: ['abc1234 first', 'def5678 second'], diffBase: '0123abc' } },
    sha256: 'e997d6e3d371d01dadd4d30b67451a2acfcd4736de6554ce511b9c5f89c14fec',
  },
  { name: 'code_review with review evidence', id: 'HO-9005', content: handoff('HO-9005', 'code_review'), opts: { reviewEvidence: EVIDENCE }, sha256: 'c46716ba93dc09915a4c285ce2a710bb1e3cb3153f6dfed4cdb8d4a3effe65ae' },
  { name: 'code_review with fixup_context', id: 'HO-9006', content: handoff('HO-9006', 'code_review', ['fixup']), opts: {}, sha256: '3c19febd7a614feffa4f0af59b1e356e1dbdd7f15f70b287bdaf0da011bb5171' },
  { name: 'redteam', id: 'HO-9007', content: handoff('HO-9007', 'redteam'), opts: {}, sha256: '39f60d64adac61ea491a55b1f1bef7b914051afbb1318f3ca5453a52e7fb2139' },
  { name: 'research', id: 'HO-9008', content: handoff('HO-9008', 'research'), opts: {}, sha256: 'aedadf553998ab385f3f9dd3084f814d6b635c3eb932cddc3b0fc85fa5c027e5' },
  { name: 'explore_code', id: 'HO-9009', content: handoff('HO-9009', 'explore_code'), opts: {}, sha256: '1f6ff704753972596ab8c033fa4d01c342558c47e282ab23671bdb67b5a49b09' },
];

export async function buildPrompt(c: { id: string; content: string; opts: AssembleOpts }): Promise<string> {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'kb-assemble-hashes-'));
  tempDirs.push(repoRoot);
  await mkdir(path.join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(path.join(repoRoot, 'wiki', 'handoffs', `${c.id}.md`), c.content, 'utf8');
  const parsed = parseHandoffContent(c.content, `${c.id}.md`);
  if (!parsed.ok) throw new Error(`fixture failed to parse: ${parsed.message}`);
  const result = await assemblePrompt(parsed.data, repoRoot, c.opts);
  if (!result.ok) throw new Error(`assemblePrompt failed: ${result.message}`);
  return result.data.text;
}

describe('assembled worker prompts', () => {
  for (const c of CASES) {
    it(`${c.name}: the SHA-256 is unchanged`, async () => {
      const text = await buildPrompt(c);
      const sha = createHash('sha256').update(text).digest('hex');
      if (sha !== c.sha256) console.log(`--- ${c.name} (${sha}) ---\n${text}\n--- end ---`);
      expect(sha).toBe(c.sha256);
    });
  }
});
