/**
 * Missing agents/ and skills/ directories is an empty list, not an
 * error — stage 2 ships ahead of any guaranteed skill folder. Isolated into
 * its own file because it mocks node:fs module-wide (vitest file-scoped).
 */

import { vi, describe, it, expect } from 'vitest';
import * as path from 'node:path';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const patchedExistsSync: typeof actual.existsSync = (p) => {
    if (typeof p === 'string' && (p.endsWith(`${path.sep}agents`) || p.endsWith(`${path.sep}skills`))) {
      return false;
    }
    return actual.existsSync(p);
  };
  return {
    ...actual,
    existsSync: patchedExistsSync,
  };
});

import { getAgentSources } from '../packages/wiki-core/src/contract.js';

describe('getAgentSources — missing agents/ directory', () => {
  it('returns ok([]), not a CONTRACT_NOT_FOUND error, when neither agents/ nor skills/ exists', () => {
    const result = getAgentSources();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual([]);
    }
  });
});
