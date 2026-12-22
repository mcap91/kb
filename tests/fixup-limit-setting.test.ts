/**
 * The fix-up limit a chain's last member check uses is a repo-owned setting
 * (`max_fixups_per_chain` in `wiki/.dispatch/limits.json`), not a hardcoded constant alone.
 * Covers the chain-size cases; the config-load cases for the key itself live in
 * dispatch-v2-config.test.ts.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { MAX_FIXUPS_PER_CHAIN } from '../packages/dispatch-core/src/work-item-chain.js';
import { makeDeliveredHead as makeDeliveredHandoffBranch, type DeliveredHead, type DeliveredHeadOpts } from './helpers/delivered-head.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd });
}

const CHAIN_WK = 'WK-9401';
const CHAIN_SLICES = [
  '## Slices',
  '',
  '| id | title | write_scope | depends_on | validation | status |',
  '|----|-------|-------------|------------|------------|--------|',
  '| s1 | First slice | src/one.ts | | npm test | todo |',
  '',
  '### Slice s1',
  '',
  'Build the first slice.',
  '',
  '#### Acceptance',
  '',
  '- [ ] The first slice is done',
  '',
].join('\n');

function chainWkText(id: string): string {
  return [
    '---',
    `id: "${id}"`,
    'title: "Chain fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${id}: Chain fixture work item`,
    '',
    '## Objective',
    '',
    'Make the fixture do the thing.',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] The thing is done',
    '',
    CHAIN_SLICES,
  ].join('\n');
}

/**
 * `makeDeliveredHead` cuts `dispatch/<hoId>`. The chain may also be read from one branch per work
 * item, so each call also points `dispatch/<workItem>` at the new head (creating it the first time)
 * and keeps the handoff branch: the chain reads the same on either branch layout.
 */
async function makeDeliveredHead(opts: DeliveredHeadOpts): Promise<DeliveredHead> {
  const head = await makeDeliveredHandoffBranch(opts);
  execFileSync('git', ['branch', '-f', `dispatch/${opts.workItem}`, head.branch], { cwd: opts.dir });
  return head;
}

describe('the repo-owned fix-up limit (max_fixups_per_chain)', () => {
  let repo: string;

  async function setupChainRepo(): Promise<void> {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${CHAIN_WK}.md`), chainWkText(CHAIN_WK));
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'one.ts'), 'export {};\n');
    for (const args of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['add', '-A'], ['commit', '-m', 'init']]) {
      git(repo, ...args);
    }
  }

  async function writeLimitsJson(data: Record<string, unknown>): Promise<void> {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(join(repo, 'wiki', '.dispatch', 'limits.json'), JSON.stringify(data));
  }

  /** Builds a chain of one slice delivery plus `fixupCount` fix-ups, newest head last. */
  async function buildChainWithFixups(fixupCount: number): Promise<{ branch: string; hoId: string }> {
    let head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
    for (let i = 0; i < fixupCount; i++) {
      const hoId = `HO-000${i + 2}`;
      head = await makeDeliveredHead({
        dir: repo, hoId, workItem: CHAIN_WK, slice: 's1', fromRef: head.branch,
        handoffExtra: { fixup_context: `F${i + 1}: fix it` },
      });
    }
    return { branch: head.branch, hoId: head.hoId };
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-fixup-limit-setting-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  describe('with max_fixups_per_chain raised to 5', () => {
    beforeEach(async () => {
      await setupChainRepo();
      await writeLimitsJson({ schema_version: 1, max_worker_timeout_seconds: 3600, max_fixups_per_chain: 5 });
    });

    it('a chain holding three fix-ups accepts the next one', async () => {
      await buildChainWithFixups(3);
      const fixup = await createHandoff({
        dir: repo, work_item: CHAIN_WK, slice: 's1',
        fixup_context: 'F4: fix it',
      });
      expect(fixup.ok).toBe(true);
    });

    it('a chain holding four fix-ups accepts the next one', async () => {
      await buildChainWithFixups(4);
      const fixup = await createHandoff({
        dir: repo, work_item: CHAIN_WK, slice: 's1',
        fixup_context: 'F5: fix it',
      });
      expect(fixup.ok).toBe(true);
    });

    it('a chain holding five fix-ups refuses FIXUP_LIMIT, naming the key and the value 5', async () => {
      await buildChainWithFixups(5);
      const fixup = await createHandoff({
        dir: repo, work_item: CHAIN_WK, slice: 's1',
        fixup_context: 'F6: fix it',
      });
      expect(fixup.ok).toBe(false);
      if (fixup.ok) return;
      expect(fixup.error).toBe('FIXUP_LIMIT');
      expect(fixup.message).toContain('5');
      expect(fixup.message).toContain('max_fixups_per_chain');
      expect(fixup.message).toContain('wiki/.dispatch/limits.json');
      expect((fixup.detail as { limit: number }).limit).toBe(5);
    });
  });

  describe('with no repo override', () => {
    it('with no limits.json, a chain at MAX_FIXUPS_PER_CHAIN refuses the next fix-up as today, with no false claim that the key set the limit', async () => {
      await setupChainRepo();
      await buildChainWithFixups(MAX_FIXUPS_PER_CHAIN);
      const fixup = await createHandoff({
        dir: repo, work_item: CHAIN_WK, slice: 's1',
        fixup_context: 'F-over: fix it',
      });
      expect(fixup.ok).toBe(false);
      if (fixup.ok) return;
      expect(fixup.error).toBe('FIXUP_LIMIT');
      expect((fixup.detail as { limit: number }).limit).toBe(MAX_FIXUPS_PER_CHAIN);
      expect(fixup.message).not.toContain('set by');
    });

    it('with a limits.json that sets no max_fixups_per_chain key, a chain at MAX_FIXUPS_PER_CHAIN refuses the next fix-up as today', async () => {
      await setupChainRepo();
      await writeLimitsJson({ schema_version: 1, max_worker_timeout_seconds: 3600 });
      await buildChainWithFixups(MAX_FIXUPS_PER_CHAIN);
      const fixup = await createHandoff({
        dir: repo, work_item: CHAIN_WK, slice: 's1',
        fixup_context: 'F-over: fix it',
      });
      expect(fixup.ok).toBe(false);
      if (fixup.ok) return;
      expect(fixup.error).toBe('FIXUP_LIMIT');
      expect((fixup.detail as { limit: number }).limit).toBe(MAX_FIXUPS_PER_CHAIN);
    });
  });
});
