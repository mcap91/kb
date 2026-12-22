/**
 * Pins WK-0240 stage 1: the /resolve skill ships model-invocable, with a
 * pre-escalation opening, the T2 fix (operator-only check before search),
 * and a template pointer; and planner.md's one /resolve sentence.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const repoRoot = path.resolve(__dirname, '..');
const skillPath = path.join(repoRoot, 'contract/skills/resolve/SKILL.md');
const skillDir = path.join(repoRoot, 'contract/skills');
const plannerPath = path.join(repoRoot, 'contract/roles/planner.md');
const escalationPath = path.join(repoRoot, 'contract/templates/escalation.md');

const skillText = fs.readFileSync(skillPath, 'utf-8');
const plannerText = fs.readFileSync(plannerPath, 'utf-8');
const escalationText = fs.readFileSync(escalationPath, 'utf-8');

const ledgerCodePattern = /\b(RD|F|DEC|WK|SRC)-?\d+\b/;

describe('contract/skills/resolve/SKILL.md', () => {
  it('exists, declares name: resolve, and carries no disable-model-invocation flag (WK-0240 ruling 4 reversed: model-invocable)', () => {
    expect(fs.existsSync(skillPath)).toBe(true);
    const frontmatterMatch = skillText.match(/^---\n([\s\S]*?)\n---/);
    expect(frontmatterMatch).not.toBeNull();
    expect(frontmatterMatch![1]).toMatch(/^name:\s*resolve\s*$/m);
    expect(skillText).not.toContain('disable-model-invocation');
  });

  it('contract/skills/ contains exactly one entry, resolve/, with exactly one file, SKILL.md (no agents/openai.yaml: shape unverified)', () => {
    const skillsEntries = fs.readdirSync(skillDir);
    expect(skillsEntries).toEqual(['resolve']);

    const resolveEntries = fs.readdirSync(path.join(skillDir, 'resolve'));
    expect(resolveEntries).toEqual(['SKILL.md']);
  });

  it('opens as a pre-escalation gate, not a correction of the operator', () => {
    // First non-heading paragraph is the line right after the "# Resolve" heading.
    const bodyAfterHeading = skillText.split(/^# Resolve$/m)[1] ?? '';
    const firstParagraph = bodyAfterHeading.trimStart().split(/\n\n/)[0];
    expect(firstParagraph.replace(/\s+/g, ' ')).toMatch(
      /^Before you escalate a question to the operator, resolve it from evidence\./,
    );
  });

  it('points to wiki/templates/escalation.md and carries no inline five-line operator statement (single-copy pointer, not a duplicate)', () => {
    expect(skillText).toContain('wiki/templates/escalation.md');
    expect(skillText).not.toContain('Operator action needed: yes — <why');
  });

  it('puts the operator-only check (step 2) before the search (step 3) — the T2 fix', () => {
    const step2Idx = skillText.indexOf('### 2. Check the operator-only cases first');
    const step3Idx = skillText.indexOf('### 3. Search');
    expect(step2Idx).toBeGreaterThan(-1);
    expect(step3Idx).toBeGreaterThan(-1);
    expect(step2Idx).toBeLessThan(step3Idx);
  });

  it('contains no ledger codes (RD/F/DEC/WK/SRC)', () => {
    expect(skillText).not.toMatch(ledgerCodePattern);
  });

  it('seat bullet needs no Bash call: no CLAUDE_CODE_SESSION_ID, echo $, or printenv (WK-0240 ruling 2026-11-02: a headless seat denies that call)', () => {
    // a headless -p seat denies a Bash call that reads this env var for the session id
    expect(skillText).not.toContain('CLAUDE_CODE_SESSION_ID');
    // a headless -p seat denies a Bash call that echoes an env var to find the session id
    expect(skillText).not.toContain('echo $');
    // a headless -p seat denies a Bash call that uses printenv to find the session id
    expect(skillText).not.toContain('printenv');
  });

  it('seat bullet tells the agent not to run a command to find its session id (WK-0240 ruling 2026-11-02, option (a))', () => {
    // WK-0240 operator ruling 2026-11-02, option (a): the skill must tell the agent not to run a command to find its session id
    expect(skillText).toContain('Do not run a command to find it');
  });

  it('Rules step in step 3 names both the engineering guidelines doc and the repo\'s own rules file, with no either/or', () => {
    expect(skillText).toContain('docs/engineering_guidelines.md');
    expect(skillText).toContain("the repo's own rules file, `AGENTS.md` / `CLAUDE.md`");
    expect(skillText).not.toContain("else the repo's rules file");
  });
});

describe('contract/skills/resolve/SKILL.md - limit case', () => {
  it('lists a limit case under "What still goes to the operator", and the count in the description and step 2 is five', () => {
    const operatorSection = skillText.split('## What still goes to the operator')[1] ?? '';
    const listBlock = operatorSection.split('For each, write the statement')[0];
    const bulletCount = (listBlock.match(/^- /gm) ?? []).length;
    expect(bulletCount).toBe(5);
    expect(listBlock).toContain('work stopped at a limit');

    const frontmatterMatch = skillText.match(/^---\n([\s\S]*?)\n---/);
    expect(frontmatterMatch![1]).toContain('only the five operator-only cases');
    expect(skillText).toContain('Decide first whether the question is one of the five cases under "What still goes to the');
    expect(skillText).not.toContain('only the four operator-only cases');
    expect(skillText).not.toContain('one of the four cases under "What still goes to the');
  });
});

describe('contract/skills/resolve/SKILL.md - step 2 search line', () => {
  it('quotes the template\'s third line as it now reads, and drops the old quote', () => {
    expect(skillText).toContain('what was searched or tried, and what was found');
    expect(skillText).not.toContain('what was searched, and what was found');
  });
});

describe('contract/templates/escalation.md', () => {
  it('keeps six lines, an unchanged first line, "searched or tried" on the third line, and "plan it again" on the options line', () => {
    const lines = escalationText.split('\n').filter((line) => line.length > 0);
    expect(lines.length).toBe(6);
    expect(lines[0]).toBe('Operator action needed: yes — <the question, one plain sentence>');
    expect(lines[2]).toContain('searched or tried');
    expect(lines[3]).toContain('plan it again');
  });
});

describe('contract/skills/resolve/SKILL.md — no repo-without-kb-dispatch fallback; a headless seat\'s cold check is pending', () => {
  const normalized = skillText.replace(/\s+/g, ' ');

  const sentence1 = 'Never start an in-session subagent for them.';
  const removedSentence2 =
    'In a repository without kb-dispatch, an in-session read-only subagent may ' +
    'run them, unless a rule of the repository or of your launcher forbids it; such a rule ' +
    'always wins.';
  const removedSentence3Clause = '(in a repository without kb-dispatch, one fresh read-only subagent)';
  const removedQualifier = 'in a repository with kb-dispatch';

  it('drops the old in-session-subagent-by-default text', () => {
    expect(normalized).not.toContain('use a read-only explore subagent');
    expect(normalized).not.toContain("is the operator's approval");
    expect(normalized).not.toContain('Subagents are read-only');
  });

  it('drops every repository-without-kb-dispatch sentence and qualifier', () => {
    expect(normalized).not.toContain(removedSentence2);
    expect(normalized).not.toContain(removedSentence3Clause);
    expect(normalized).not.toContain(removedQualifier);
  });

  it('tells a seat never to start an in-session subagent, and step 5 to write pending and run the cold check as a kb-dispatch redteam handoff', () => {
    expect(normalized).toContain(sentence1);
    expect(normalized).toContain('write `pending`');
    expect(normalized).toContain('kb-dispatch `redteam` handoff');
  });

  it('step 3 tells the seat to set web: true on the research handoff it runs for a web leg', () => {
    expect(normalized).toContain('`research` for the web — set `web: true` on the `research` handoff.');
  });

  it('carries "subagent" in exactly the one allowed sentence: cutting it out of the normalized text leaves none', () => {
    const withoutAllowed = normalized.split(sentence1).join('');
    expect(withoutAllowed).not.toContain('subagent');
  });
});

describe('contract/roles/planner.md', () => {
  it('directs a stuck planner to run /resolve before escalating, and no longer says it cannot call it itself', () => {
    expect(plannerText).toContain(
      'When you are stuck on a question, run `/resolve` before you escalate it.',
    );
    expect(plannerText).not.toContain('cannot call it yourself');
  });

  it('contains no ledger codes (RD/F/DEC/WK/SRC)', () => {
    expect(plannerText).not.toMatch(ledgerCodePattern);
  });
});
