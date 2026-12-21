/**
 * Loads a worker's framing from its one-file home, `contract/agents/<name>/prompt.md`
 * (kb's own root, never `repoRoot` — the file ships with kb, not with a consuming repo).
 * A plain-text edit to the file is then the whole change to what a worker is told, and
 * the loaded `sha256` lets a run record which version of the text it used.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { ok } from './errors.js';
import { getKbRoot } from './paths.js';

export interface AgentFile {
  /** Relative to kb's root: `contract/agents/<name>/prompt.md`. */
  path: string;
  /** Hex SHA-256 of the file's raw bytes. */
  sha256: string;
  /** Every byte after the closing `---\n` line, less the one final `\n`. */
  body: string;
}

// New error codes produced by this module; not part of the shared DispatchErrorCode
// union in errors.ts (out of this handoff's write scope). The cast below mirrors
// assemble.ts's own ASSEMBLE_FAILED pattern.
type AgentFileErrorCode = 'AGENT_FILE_MISSING' | 'AGENT_FILE_INVALID';

function fail<T = never>(error: AgentFileErrorCode, message: string): DispatchResult<T> {
  return { ok: false, error, message } as unknown as DispatchResult<T>;
}

const OPENING_MARKER = '---\n';
const CLOSING_MARKER = '\n---\n';

/**
 * Load and validate `contract/agents/<name>/prompt.md`. Never throws.
 */
export async function loadAgentFile(name: string): Promise<DispatchResult<AgentFile>> {
  const path = join('contract', 'agents', name, 'prompt.md');
  const absPath = join(getKbRoot(), path);

  let raw: Buffer;
  try {
    raw = await readFile(absPath);
  } catch {
    return fail('AGENT_FILE_MISSING', `Agent file not found: ${path}`);
  }

  const sha256 = createHash('sha256').update(raw).digest('hex');
  const text = raw.toString('utf8');

  if (text.includes('\r')) {
    return fail('AGENT_FILE_INVALID', `Agent file contains a CR byte: ${path}`);
  }

  if (!text.startsWith(OPENING_MARKER)) {
    return fail('AGENT_FILE_INVALID', `Agent file is missing its opening "---": ${path}`);
  }

  const closingIdx = text.indexOf(CLOSING_MARKER, OPENING_MARKER.length);
  if (closingIdx === -1) {
    return fail('AGENT_FILE_INVALID', `Agent file is missing its closing "---": ${path}`);
  }

  const header = text.slice(OPENING_MARKER.length, closingIdx);
  const headerLines = header.length > 0 ? header.split('\n') : [];

  const seen = new Map<string, string>();
  for (const line of headerLines) {
    const sepIdx = line.indexOf(':');
    const key = (sepIdx === -1 ? line : line.slice(0, sepIdx)).trim();
    if (key !== 'name' && key !== 'description') {
      return fail('AGENT_FILE_INVALID', `Agent file header has an unknown key "${key}": ${path}`);
    }
    if (seen.has(key)) {
      return fail('AGENT_FILE_INVALID', `Agent file header has a duplicate key "${key}": ${path}`);
    }
    seen.set(key, sepIdx === -1 ? '' : line.slice(sepIdx + 1).trim());
  }

  const nameValue = seen.get('name');
  if (nameValue === undefined) {
    return fail('AGENT_FILE_INVALID', `Agent file header is missing "name": ${path}`);
  }
  if (nameValue !== name) {
    return fail(
      'AGENT_FILE_INVALID',
      `Agent file header's "name" ("${nameValue}") does not match "${name}": ${path}`,
    );
  }
  if (!seen.has('description')) {
    return fail('AGENT_FILE_INVALID', `Agent file header is missing "description": ${path}`);
  }

  const rawBody = text.slice(closingIdx + CLOSING_MARKER.length);
  const body = rawBody.endsWith('\n') ? rawBody.slice(0, -1) : rawBody;

  return ok({ path, sha256, body });
}
