/**
 * Contract resolution module.
 *
 * Locates the kb repo root (where contract/ lives) and provides helpers
 * to load the manifest, list bootstrap templates, list record templates,
 * and read individual templates.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, ok, type Result } from './errors.js';
import type { ContractLayer, WikiManifest } from './types.js';
import { debug } from './debug.js';

// ---------------------------------------------------------------------------
// Repo root resolution
// ---------------------------------------------------------------------------

/** Directory containing this source file. */
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Find the kb repo root — the directory that contains `contract/manifest.json`.
 *
 * Walks upward from the location of this source file, which is always inside
 * the kb repo at `packages/wiki-core/src/`.
 */
export function findKbRoot(): string {
  // Start from this file's directory and walk up.
  let dir = path.resolve(THIS_DIR);
  const root = path.parse(dir).root;

  while (dir !== root) {
    const candidate = path.join(dir, 'contract', 'manifest.json');
    if (fs.existsSync(candidate)) {
      debug(`kb root resolved: ${dir}`);
      return dir;
    }
    dir = path.dirname(dir);
  }

  // Fallback: three levels up from packages/wiki-core/src/
  const fallback = path.resolve(THIS_DIR, '..', '..', '..');
  debug(`kb root fallback: ${fallback}`);
  return fallback;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Resolve a path inside the contract directory. */
export function contractPath(...segments: string[]): string {
  return path.join(findKbRoot(), 'contract', ...segments);
}

/** Resolve a path inside the install directory: every text kb writes into a repository, by the path it lands under. */
export function installPath(...segments: string[]): string {
  return path.join(findKbRoot(), 'install', ...segments);
}

/** Path to the manifest file. */
export function manifestPath(): string {
  return contractPath('manifest.json');
}

/** Path to the shipped wiki folder: the bootstrap docs, and `templates/` beside them. */
export function bootstrapDir(): string {
  return installPath('wiki');
}

/** Path to the record templates directory. */
export function templatesDir(): string {
  return installPath('wiki', 'templates');
}

// ---------------------------------------------------------------------------
// Manifest loading
// ---------------------------------------------------------------------------

/**
 * Load and parse `contract/manifest.json`.
 */
export function loadManifest(): Result<WikiManifest> {
  const mp = manifestPath();
  debug(`loading manifest from ${mp}`);

  if (!fs.existsSync(mp)) {
    return fail('CONTRACT_NOT_FOUND', `Manifest not found at ${mp}`);
  }

  try {
    const raw = fs.readFileSync(mp, 'utf-8');
    const parsed = JSON.parse(raw) as WikiManifest;
    return ok(parsed);
  } catch (err) {
    return fail('MANIFEST_ERROR', `Failed to parse manifest: ${String(err)}`, err);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap template helpers
// ---------------------------------------------------------------------------

/**
 * List bootstrap template file paths (the `.md` files directly inside install/wiki/).
 */
export function getBootstrapTemplates(): Result<string[]> {
  const dir = bootstrapDir();

  if (!fs.existsSync(dir)) {
    return fail('CONTRACT_NOT_FOUND', `Bootstrap directory not found at ${dir}`);
  }

  try {
    const entries = fs.readdirSync(dir).filter(f => f.endsWith('.md'));
    const paths = entries.map(f => path.join(dir, f));
    debug(`bootstrap templates: ${paths.join(', ')}`);
    return ok(paths);
  } catch (err) {
    return fail('CONTRACT_NOT_FOUND', `Failed to read bootstrap directory: ${String(err)}`, err);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap-doc span stripping (WK-0261 Scope "Surface inventory"; HO-0204 F1)
// ---------------------------------------------------------------------------

/**
 * Marks a span in an `install/wiki/*.md` source that is emitted to a
 * consuming repo only while the dispatch layer is active (`wiki/.dispatch/`
 * present). Spans occupy whole lines so stripping never leaves a partial line.
 */
const DISPATCH_SPAN_RE = /^[^\S\n]*<!-- kb:dispatch-span -->\n([\s\S]*?)^[^\S\n]*<!-- \/kb:dispatch-span -->\n?/gm;

/**
 * Render a bootstrap-doc source for emission to a consuming repo (WK-0261):
 * strip `<!-- kb:dispatch-span -->...<!-- /kb:dispatch-span -->` markers,
 * keeping the interior text only while `opts.dispatch` is true, then collapse
 * any resulting run of 3+ blank lines to one. PLN/VAL/plans/value-reports
 * mentions carry no marker — they are never emitted, so the source text
 * itself excludes them (Resolutions row 3).
 *
 * Used identically by bootstrap (first write) and sync (drift check / --adopt)
 * so a freshly bootstrapped repo's bootstrap docs always report zero drift.
 */
export function renderBootstrapSurface(content: string, opts: { dispatch: boolean }): string {
  const stripped = content.replace(DISPATCH_SPAN_RE, (_match, inner: string) =>
    opts.dispatch ? inner : '',
  );
  return stripped.replace(/\n{3,}/g, '\n\n');
}

// ---------------------------------------------------------------------------
// Record template helpers
// ---------------------------------------------------------------------------

/**
 * List record template file paths (files inside install/wiki/templates/).
 */
export function getRecordTemplates(): Result<string[]> {
  const dir = templatesDir();

  if (!fs.existsSync(dir)) {
    return fail('CONTRACT_NOT_FOUND', `Templates directory not found at ${dir}`);
  }

  try {
    const entries = fs.readdirSync(dir).filter(f => f.endsWith('.md'));
    const paths = entries.map(f => path.join(dir, f));
    debug(`record templates: ${paths.join(', ')}`);
    return ok(paths);
  } catch (err) {
    return fail('CONTRACT_NOT_FOUND', `Failed to read templates directory: ${String(err)}`, err);
  }
}

// ---------------------------------------------------------------------------
// Agent helpers
// ---------------------------------------------------------------------------

/** Path to the agents directory: one folder per agent, each with a `prompt.md`. */
export function agentsDir(): string {
  return path.join(findKbRoot(), 'agents');
}

/** Runtime directories that receive a rendered skill folder for each shipped agent. */
export const AGENT_RUNTIME_DIRS = ['.claude/skills', '.agents/skills'] as const;

/**
 * Seats that earlier kb versions wrote as a Claude command, `.claude/commands/<name>.md`. They
 * reach Claude as a skill folder now, so a sync removes the old command file where the seat's
 * layer is active.
 *
 * shortcut: a retired seat command is removed by its frontmatter name, so a user's own file with
 * a seat's name goes too, remove once every repository has synced after this change
 */
export const RETIRED_SEAT_COMMANDS = ['planner', 'orchestrator', 'overseer'] as const;

/** One file to deliver for one agent: its name, absolute source path, and path relative to its rendered skill folder. */
export interface AgentFile {
  agent: string;
  srcPath: string;
  relPath: string;
}

/**
 * List the files of every shipped agent (a key of manifest `agentLayers`) that are delivered:
 * `agents/<name>/prompt.md`, rendered as `SKILL.md`, and every file under
 * `agents/<name>/references/`, at its own relative path. A missing `agents/` directory, or a
 * shipped name with no folder, gives no files and no error.
 */
export function getAgentSources(): Result<AgentFile[]> {
  const dir = agentsDir();

  if (!fs.existsSync(dir)) {
    return ok([]);
  }

  const manifestResult = loadManifest();
  if (!manifestResult.ok) return manifestResult;

  try {
    const files: AgentFile[] = [];
    for (const agent of Object.keys(manifestResult.data.agentLayers)) {
      const agentPath = path.join(dir, agent);
      const promptPath = path.join(agentPath, 'prompt.md');
      if (!fs.existsSync(promptPath)) continue;
      files.push({ agent, srcPath: promptPath, relPath: 'SKILL.md' });

      const refsPath = path.join(agentPath, 'references');
      if (!fs.existsSync(refsPath)) continue;
      for (const entry of fs.readdirSync(refsPath, { recursive: true }) as string[]) {
        const abs = path.join(refsPath, entry);
        if (fs.statSync(abs).isFile()) {
          files.push({ agent, srcPath: abs, relPath: `references/${entry.replace(/\\/g, '/')}` });
        }
      }
    }

    files.sort((a, b) => (a.agent + '/' + a.relPath).localeCompare(b.agent + '/' + b.relPath));
    debug(`agent sources: ${files.map(f => `${f.agent}/${f.relPath}`).join(', ')}`);
    return ok(files);
  } catch (err) {
    return fail('CONTRACT_NOT_FOUND', `Failed to read agents directory: ${String(err)}`, err);
  }
}

// ---------------------------------------------------------------------------
// Managed repo copies: agents and docs
// ---------------------------------------------------------------------------

/**
 * One kb-owned file copied byte-identical into a consuming repo, except a copy
 * with `managedBlock` set (see below), where kb owns only the marked block
 * inside the file. `kind` + `name` key the install layer (manifest
 * `agentLayers` / `docLayers`). `folder` is the repo-relative folder the copy
 * owns, pruned when empty after the delete pass.
 */
export interface ManagedCopy {
  kind: 'agent' | 'doc';
  name: string;
  srcPath: string;
  dest: string;
  folder?: string;
  /**
   * kb owns only the marked block in this file (the `<!-- BEGIN kb-managed -->`
   * / `<!-- END kb-managed -->` markers); text outside the markers belongs to
   * the repo.
   */
  managedBlock?: true;
}

/** The install layer that ships a managed copy; undefined means no layer ships it. */
export function managedCopyLayer(manifest: WikiManifest, copy: ManagedCopy): ContractLayer | undefined {
  if (copy.kind === 'doc') return manifest.docLayers[copy.name];
  return manifest.agentLayers[copy.name];
}

/**
 * Every managed copy kb can write: each shipped agent `agents/<name>/` rendered as one skill
 * folder per harness, `.claude/skills/<name>/` (Claude) and `.agents/skills/<name>/` (Codex) —
 * one source per agent, `prompt.md` as `SKILL.md` and its `references/` beside it. It also
 * writes each `install/docs/<name>.md` named in manifest `docLayers` into `docs/<name>.md`.
 */
/** Shipped docs where kb owns only the marked block and the repo owns the rest of the file. */
const MANAGED_BLOCK_DOCS: ReadonlySet<string> = new Set(['engineering_guidelines', 'run_metrics']);

export function getManagedCopies(): Result<ManagedCopy[]> {
  const agentsResult = getAgentSources();
  if (!agentsResult.ok) return agentsResult;

  const manifestResult = loadManifest();
  if (!manifestResult.ok) return manifestResult;

  const copies: ManagedCopy[] = [];
  for (const file of agentsResult.data) {
    for (const runtimeDir of AGENT_RUNTIME_DIRS) {
      copies.push({
        kind: 'agent',
        name: file.agent,
        srcPath: file.srcPath,
        dest: `${runtimeDir}/${file.agent}/${file.relPath}`,
        folder: `${runtimeDir}/${file.agent}`,
      });
    }
  }

  for (const name of Object.keys(manifestResult.data.docLayers).sort()) {
    copies.push({
      kind: 'doc',
      name,
      srcPath: installPath('docs', `${name}.md`),
      dest: `docs/${name}.md`,
      // No folder: docs/ belongs to the repo, so the delete pass removes only this file.
      ...(MANAGED_BLOCK_DOCS.has(name) ? { managedBlock: true as const } : {}),
    });
  }

  return ok(copies);
}

/**
 * A per-tool section of the managed agent-instructions block (WK-0229 ruling 14).
 * `requires: 'planning'` means the section is dropped unless the planning layer is
 * active (a `"planning"` entry in `wiki/.wiki-contract.json` or `wiki/.dispatch/`);
 * `requires: 'dispatch'` means it is dropped when `wiki/.dispatch/` is absent.
 */
export interface AgentInstructionsSection {
  id: 'wiki' | 'roles' | 'guidelines' | 'dispatch';
  requires?: 'planning' | 'dispatch';
  body: string;
}

/** Fixed emission order for managed-block sections (WK-0229 ruling 14). */
const AGENT_INSTRUCTIONS_SECTION_ORDER: Array<Pick<AgentInstructionsSection, 'id' | 'requires'>> = [
  { id: 'wiki' },
  { id: 'roles', requires: 'planning' },
  { id: 'guidelines', requires: 'planning' },
  { id: 'dispatch', requires: 'dispatch' },
];

/**
 * Read the per-tool agent-instructions sections from install/agents-md/.
 */
export function getAgentInstructionsSections(): Result<AgentInstructionsSection[]> {
  const dir = installPath('agents-md');
  const sections: AgentInstructionsSection[] = [];

  for (const { id, requires } of AGENT_INSTRUCTIONS_SECTION_ORDER) {
    const tp = path.join(dir, `${id}.md`);
    debug(`reading agent instructions section from ${tp}`);

    if (!fs.existsSync(tp)) {
      return fail('FILE_NOT_FOUND', `Agent instructions section not found at ${tp}`);
    }

    try {
      const content = fs.readFileSync(tp, 'utf-8').replace(/\n$/, '');
      sections.push({ id, requires, body: content });
    } catch (err) {
      return fail('FILE_NOT_FOUND', `Failed to read agent instructions section ${id}: ${String(err)}`, err);
    }
  }

  return ok(sections);
}

/**
 * Read a specific template by filename (e.g. `"issue.md"` or `"handoff.md"`).
 */
export function getTemplate(name: string): Result<string> {
  const tp = path.join(templatesDir(), name);

  if (!fs.existsSync(tp)) {
    return fail('FILE_NOT_FOUND', `Template not found: ${tp}`);
  }

  try {
    const content = fs.readFileSync(tp, 'utf-8');
    return ok(content);
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Failed to read template ${name}: ${String(err)}`, err);
  }
}
