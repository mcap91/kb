/**
 * A kb-wiki server whose loaded code differs from the checkout refuses every tool with
 * `SERVER_STALE`.
 *
 * Drives the real server built by `createServer` through an MCP client over the SDK's
 * in-memory transport, with the source directories pointed at a small temporary tree.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createServer } from '../packages/wiki-mcp/src/create-server.js';
import { DEFAULT_SRC_DIRS, fingerprintSources } from '../packages/wiki-mcp/src/code-freshness.js';
import { fingerprintSources as dispatchFingerprintSources } from '../packages/dispatch-mcp/src/code-freshness.js';

const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

interface SourceTree {
  root: string;
  srcDirs: string[];
  mutableFile: string;
}

async function makeSourceTree(): Promise<SourceTree> {
  const root = await makeTempDir('kb-wiki-stale-src-');
  const srcDirs = [join(root, 'packages', 'wiki-mcp', 'src'), join(root, 'packages', 'wiki-core', 'src')];
  for (const srcDir of srcDirs) await mkdir(srcDir, { recursive: true });
  await writeFile(join(srcDirs[0]!, 'one.ts'), 'export const one = 1;\n', 'utf8');
  await writeFile(join(srcDirs[1]!, 'two.ts'), 'export const two = 2;\n', 'utf8');
  return { root, srcDirs, mutableFile: join(srcDirs[0]!, 'one.ts') };
}

async function connect(srcDirs: string[]): Promise<{ server: ReturnType<typeof createServer>; client: Client }> {
  const server = createServer({ srcDirs });
  const client = new Client({ name: 'kb-wiki-stale-server-test', version: '0.0.1' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

function parseBody(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

/** A superset of the arguments every registered kb-wiki tool's input schema accepts. */
function callArgs(dir: string): Record<string, unknown> {
  return {
    dir,
    repo: 'stale-test',
    prefix: 'stale-test',
    title: 'stale-test',
    query: 'stale-test',
    plan: 'stale-test',
    design: 'stale-test',
    since: 'stale-test',
    until: 'stale-test',
    report: {},
    usage: {},
    ratified: [],
  };
}

describe('kb-wiki stale-server refusal', () => {
  // Why: the check must not block normal work when the loaded code is the code on disk.
  it('runs a tool and reports an error other than SERVER_STALE when the source tree is unchanged', async () => {
    const emptyDir = await makeTempDir('kb-wiki-stale-empty-');
    const tree = await makeSourceTree();
    const { server, client } = await connect(tree.srcDirs);
    try {
      const body = parseBody(await client.callTool({ name: 'lint', arguments: callArgs(emptyDir) }));
      expect(body.error).not.toBe('SERVER_STALE');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // Why: a merge or uncommitted edit makes the loaded code older than disk; every tool must stop.
  it('refuses every tool with SERVER_STALE once one source byte changes', async () => {
    const emptyDir = await makeTempDir('kb-wiki-stale-empty-');
    const tree = await makeSourceTree();
    const { server, client } = await connect(tree.srcDirs);
    try {
      const before = fingerprintSources(tree.srcDirs);
      expect(before.ok).toBe(true);
      await writeFile(tree.mutableFile, 'export const one = 2;\n', 'utf8');
      const after = fingerprintSources(tree.srcDirs);
      expect(after.ok).toBe(true);
      const beforePrefix = before.ok ? before.data.fingerprint.slice(0, 12) : '';
      const afterPrefix = after.ok ? after.data.fingerprint.slice(0, 12) : '';

      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      expect(names).toContain('create');
      expect(names).toContain('generate');
      expect(names).toContain('lint');
      expect(names).toContain('search');

      let generateMessage = '';
      for (const name of names) {
        const result = await client.callTool({ name, arguments: callArgs(emptyDir) });
        expect(result.isError).not.toBe(true);
        const body = parseBody(result);
        expect(body, name).toMatchObject({ ok: false, error: 'SERVER_STALE' });
        if (name === 'generate') generateMessage = String(body.message);
      }

      expect(generateMessage).toContain(beforePrefix);
      expect(generateMessage).toContain(afterPrefix);
      expect(generateMessage).toContain('restart');
      expect(generateMessage).toContain('npm run wiki -- generate');

      // The handlers never ran, so nothing was written into the otherwise-empty temp dir.
      expect(existsSync(join(emptyDir, 'wiki'))).toBe(false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // Why: a read failure must never pass silently; a dangling symlink fails for any user id.
  it('refuses with SERVER_STALE naming the path when a source file cannot be read', async () => {
    const emptyDir = await makeTempDir('kb-wiki-stale-empty-');
    const tree = await makeSourceTree();
    const { server, client } = await connect(tree.srcDirs);
    try {
      const dangling = join(tree.srcDirs[0]!, 'dangling.ts');
      await symlink(join(tree.root, 'missing-target.ts'), dangling);

      const body = parseBody(await client.callTool({ name: 'lint', arguments: callArgs(emptyDir) }));
      expect(body.error).toBe('SERVER_STALE');
      expect(String(body.message)).toContain(dangling);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // Why: with no argument the server must fingerprint the real trees it actually loaded.
  it('fingerprints the two real source directories, including create-server.ts and wiki-core/src/index.ts', () => {
    for (const dir of DEFAULT_SRC_DIRS) expect(existsSync(dir)).toBe(true);

    const result = fingerprintSources(DEFAULT_SRC_DIRS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(result.data.files).toContain('packages/wiki-mcp/src/create-server.ts');
    expect(result.data.files).toContain('packages/wiki-mcp/src/code-freshness.ts');
    expect(result.data.files).toContain('packages/wiki-core/src/index.ts');
  });

  // Why: this pin is what keeps the two copies from drifting.
  it('matches the kb-dispatch copy of fingerprintSources over the same trees', async () => {
    const root = await makeTempDir('kb-wiki-stale-pin-');
    const srcDirs = [join(root, 'packages', 'wiki-mcp', 'src'), join(root, 'packages', 'wiki-core', 'src')];
    const nested = join(srcDirs[0]!, 'nested');
    await mkdir(nested, { recursive: true });
    await mkdir(srcDirs[1]!, { recursive: true });
    await writeFile(join(srcDirs[0]!, 'one.ts'), 'export const one = 1;\n', 'utf8');
    await writeFile(join(nested, 'two.ts'), 'export const two = 2;\n', 'utf8');
    await writeFile(join(srcDirs[1]!, 'notes.txt'), 'plain text, no extension match needed\n', 'utf8');
    await symlink(join(srcDirs[0]!, 'one.ts'), join(srcDirs[1]!, 'one-link.ts'));

    const wikiResult = fingerprintSources(srcDirs);
    const dispatchData = dispatchFingerprintSources(srcDirs);
    expect(wikiResult.ok).toBe(true);
    if (wikiResult.ok) {
      expect(wikiResult.data).toStrictEqual(dispatchData);
    }

    const defaultWiki = fingerprintSources(DEFAULT_SRC_DIRS);
    const defaultDispatchData = dispatchFingerprintSources(DEFAULT_SRC_DIRS);
    expect(defaultWiki.ok).toBe(true);
    if (defaultWiki.ok) {
      expect(defaultWiki.data).toStrictEqual(defaultDispatchData);
    }
  });
});
