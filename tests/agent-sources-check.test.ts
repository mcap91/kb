/**
 * The source listing refuses what it cannot ship as listed: a manifest name whose file is
 * missing, a name in both layer maps, and a copy whose source root is unknown. Isolated
 * into its own file because it mocks node:fs module-wide (vitest file-scoped).
 */
import { vi, describe, it, expect } from 'vitest';
import * as path from 'node:path';

const MISSING = path.join('skills', 'spec-check', 'SKILL.md');

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const patchedExistsSync: typeof actual.existsSync = (p) => {
    if (typeof p === 'string' && p.endsWith(MISSING)) return false;
    return actual.existsSync(p);
  };
  return { ...actual, existsSync: patchedExistsSync };
});

import {
  getAgentSources,
  layerNameCheck,
  loadManifest,
  managedCopyLayer,
} from '../packages/wiki-core/src/contract.js';

describe('the agent and skill source listing', () => {
  it('fails naming the file when a name the manifest lists has no source file', () => {
    const result = getAgentSources();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('CONTRACT_NOT_FOUND');
      expect(result.message).toContain('skills/spec-check/SKILL.md');
    }
  });

  it('refuses a name listed in both agentLayers and skillLayers', () => {
    const result = layerNameCheck({ agentLayers: { resolve: 'planning' }, skillLayers: { resolve: 'planning' } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('MANIFEST_ERROR');
      expect(result.message).toContain('resolve');
    }
    expect(layerNameCheck({ agentLayers: { planner: 'planning' }, skillLayers: { resolve: 'planning' } }).ok).toBe(true);
  });

  it('gives no layer to an agent copy with no source root, so it reads as unshipped', () => {
    const manifest = loadManifest();
    if (!manifest.ok) throw new Error(manifest.message);
    const copy = { kind: 'agent' as const, name: 'planner', srcPath: '/x', dest: '.claude/skills/planner/SKILL.md' };
    expect(managedCopyLayer(manifest.data, copy)).toBeUndefined();
    expect(managedCopyLayer(manifest.data, { ...copy, root: 'agents' })).toBe('planning');
  });
});

describe('bootstrap with a listed name that has no source file', () => {
  it('fails instead of reporting success with no skills shipped', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const { bootstrap } = await import('../packages/wiki-core/src/bootstrap.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-agent-sources-'));
    try {
      const result = await bootstrap({ dir, repo: 'test/repo' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('skills/spec-check/SKILL.md');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
