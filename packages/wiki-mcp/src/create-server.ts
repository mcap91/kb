import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Result } from '@kb/wiki-core';
import { DEFAULT_SRC_DIRS, fingerprintSources, type SourceFingerprint } from './code-freshness.js';
import { tools } from './tools.js';

/**
 * Shape an unexpected handler throw into a parseable error envelope.
 *
 * Mirrors the `{ ok: false, error, message }` shape wiki-core returns for handled
 * failures, so MCP callers parse expected and unexpected errors the same way instead
 * of receiving a raw `Error: <internal>` string that leaks implementation detail.
 */
export function toErrorEnvelope(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ ok: false, error: 'INTERNAL_ERROR', message }, null, 2),
      },
    ],
    isError: true as const,
  };
}

// WK-0046 T15: advertise side-effects and audience so an agent can distinguish routine
// read tools from operator-setup tools. Kept name-keyed here so the declarations in
// tools.ts stay lean; update these sets when adding a tool.
const READ_ONLY = new Set([
  'search',
  'lint',
  'validate-plan',
  'value-report',
  'value-usage',
  'allocate-id',
]);
const OPERATOR_ONLY = new Set(['bootstrap', 'sync-contract', 'init-planning']);

/**
 * The `SERVER_STALE` message for one tool call: the loaded code is older than the
 * checkout, the start time and both 12-hex-character fingerprint prefixes when they were
 * computed, and the one next step — reconnect the server or restart the session, then
 * retry — plus the CLI fallback for that same tool, run from the kb checkout. A failure
 * of `current` takes precedence over a failure of `loaded`.
 */
function staleMessage(
  startedAt: string,
  loaded: Result<SourceFingerprint>,
  current: Result<SourceFingerprint>,
  toolName: string,
): string {
  const fix = 'Reconnect the kb-wiki MCP server or restart the session, then retry.';
  const cliFallback = `Until then, the kb CLI runs the code on disk: \`npm run wiki -- ${toolName} --dir <repo>\`, from the kb checkout.`;
  if (!current.ok) {
    return `This kb-wiki MCP server's code is older than the checkout: its source fingerprint cannot be computed (${current.message}). ${fix} ${cliFallback}`;
  }
  if (!loaded.ok) {
    return `This kb-wiki MCP server's code is older than the checkout: its source fingerprint cannot be computed (${loaded.message}). ${fix} ${cliFallback}`;
  }
  const loadedPrefix = loaded.data.fingerprint.slice(0, 12);
  const currentPrefix = current.data.fingerprint.slice(0, 12);
  return `This kb-wiki MCP server's code is older than the checkout (started ${startedAt}; loaded ${loadedPrefix}; current ${currentPrefix}). ${fix} ${cliFallback}`;
}

export function createServer(options: { srcDirs?: string[] } = {}): McpServer {
  const srcDirs = options.srcDirs ?? DEFAULT_SRC_DIRS;
  const startedAt = new Date().toISOString();
  const loaded = fingerprintSources(srcDirs);

  const server = new McpServer({
    name: 'kb-wiki',
    version: '0.0.1',
  });

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: READ_ONLY.has(tool.name) },
        ...(OPERATOR_ONLY.has(tool.name) ? { _meta: { 'io.kb/audience': 'operator' } } : {}),
      },
      async (args) => {
        // shortcut: every file is read and hashed on every tool call (about 2.3 MB);
        // upgrade to a size-and-mtime pre-check when a tool call's added latency is
        // observed above 100 ms.
        const current = fingerprintSources(srcDirs);
        const stale = !loaded.ok || !current.ok || loaded.data.fingerprint !== current.data.fingerprint;

        if (stale) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  { ok: false, error: 'SERVER_STALE', message: staleMessage(startedAt, loaded, current, tool.name) },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        try {
          const result = await tool.handler(args as Record<string, unknown>);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          };
        } catch (err) {
          return toErrorEnvelope(err);
        }
      },
    );
  }

  return server;
}
