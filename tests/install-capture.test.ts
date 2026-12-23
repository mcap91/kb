/**
 * Byte-identity capture of everything `bootstrap` and `sync-contract` write into a
 * repository. The expected path and SHA-256 list was taken before the tree was
 * re-laid; this test proves the move changed no shipped byte. Regenerate only with
 * INSTALL_CAPTURE_WRITE=1 on a tree known to be right.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { bootstrap } from '../packages/wiki-core/src/bootstrap.js';
import { sync } from '../packages/wiki-core/src/sync.js';

const FIXTURE = path.resolve(__dirname, 'fixtures/install-capture.json');
// Left out: it holds timestamps / the checkout's absolute path.
const UNSTABLE = new Set(['wiki/.wiki-contract.json', '.mcp.json']);

function walk(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(root, abs, out);
    else {
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (UNSTABLE.has(rel)) continue;
      out[rel] = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
  }
  return out;
}

async function capture(withDispatch: boolean): Promise<Record<string, string>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-capture-'));
  try {
    if (withDispatch) fs.mkdirSync(path.join(dir, 'wiki', '.dispatch'), { recursive: true });
    const b = await bootstrap({ dir, repo: 'test/repo' });
    expect(b.ok).toBe(true);
    const s = await sync({ dir });
    expect(s.ok).toBe(true);
    const files = walk(dir);
    return Object.fromEntries(Object.entries(files).sort(([a], [b2]) => a.localeCompare(b2)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('install capture', () => {
  it('is stable across two runs', async () => {
    expect(await capture(false)).toEqual(await capture(false));
    expect(await capture(true)).toEqual(await capture(true));
  });

  it('matches the recorded paths and hashes', async () => {
    const actual = { wikiOnly: await capture(false), dispatch: await capture(true) };
    if (process.env.INSTALL_CAPTURE_WRITE === '1') {
      fs.writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + '\n');
    }
    const expected = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    expect(actual).toEqual(expected);
  });
});
