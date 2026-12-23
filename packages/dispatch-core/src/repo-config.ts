/**
 * Loaders + strict validation for the three repo-local `wiki/.dispatch/` config
 * tables (PLN-0004 S3 ruling 1/5): `models.json`, `backends.json`, `profiles.json`.
 * All three are valid-empty when absent or when the whole `wiki/.dispatch/`
 * directory is missing — `init-dispatch` (S3 wave 3) scaffolds them, but dispatch
 * must not refuse a repo merely because that scaffold hasn't been run yet.
 * Malformed models/backends JSON is a loud refusal naming the file + parse error
 * (ruling 1); malformed profiles.json is refused HERE too — it is the caller's
 * job (credentials.ts, S3 wave 2) to only enforce that refusal for credentialed
 * dispatches, per ruling 1's "malformed profiles.json refuses credentialed
 * dispatches only".
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { getHostConfigPath } from './host-config.js';

/** Which agent CLI adapter handles a backend: Pi coding agent, Codex CLI, or Claude Code CLI. */
export type BackendFamily = 'pi' | 'codex' | 'claude';

/**
 * Per-family effort/reasoning-level CLI mapping (WK-0122). The mapping IS the
 * capability declaration — a backend with no `effort_mapping` does not
 * support effort, full stop; there is no separate boolean flag to keep in
 * sync. `flag_value` splices `<flag> <level>` (Claude: `--effort high`);
 * `key_equals_value` splices `<flag> <key>=<level>` (Codex: `-c
 * model_reasoning_effort=high`).
 */
export interface EffortMapping {
  flag: string;
  style: 'flag_value' | 'key_equals_value';
  key?: string;
}

export interface BackendEntry {
  family: BackendFamily;
  /** Custom endpoint URL; null when the family's own CLI reaches its SaaS provider directly (no operator-configured endpoint). */
  base_url: string | null;
  /** Env var name an API key is injected under; the file to read it from lives in the host config (host-config.ts), never here. */
  api_key_env: string | null;
  notes?: string;
  serving?: {
    context_window?: number;
    [key: string]: unknown;
  };
  /** Optional per-family effort/reasoning CLI mapping (WK-0122). Absent = effort not supported for this backend. */
  effort_mapping?: EffortMapping;
  request_params?: Record<string, unknown>;
  /**
   * Cost model for this backend (WK-0123): `api` backends have true
   * per-token cost; `seat` backends (Claude Max, ChatGPT Pro) are flat-rate
   * subscriptions with no per-token API cost. Absent defaults to `api` — no
   * existing backends.json entry needs to be updated for this field to work.
   */
  billing?: 'seat' | 'api';
  /**
   * Rate-table key namespace (WK-0266 ruling 5): the vendored
   * `contract/token-rates.json` is keyed by LiteLLM canonical id, and for
   * OpenRouter that id is `openrouter/<model_id>`, not the bare model id.
   * The rate lookup key is exactly `rate_key_prefix + model_id`, no fallback
   * to the bare id and no pattern matching. Absent defaults to `''`
   * (unchanged lookup for backends like claude-saas).
   */
  rate_key_prefix?: string;
}

export interface ModelTableEntry {
  available_on: string[];
  model_id: string;
  notes?: string;
  inference?: Record<string, unknown>;
  tool_call_parser?: string;
  /** HO modes (implement/code_review/redteam/research) this model is a default for (WK-0070). Absent = no default mode. */
  use_for?: string[];
  /** Per-turn output budget (tokens) for the pi-family worker (WK-0205). Absent = model-registry.ts's DEFAULT_MAX_TOKENS. Must be a positive integer below the resolved context window. */
  max_tokens?: number;
}

export interface ProfileEntry {
  /** Variable names this profile injects; each variable's file path lives in the host config (host-config.ts), never here. */
  inject: string[];
  /** Host-and-port destinations this credential grants access to: each entry is `<host>` or
   *  `<host>:<port>` (exact or `*.suffix`); an entry with no port grants port 443 only (the
   *  pipeline appends `:443` before handing it to the forwarder). Appended to the forwarder's
   *  granted endpoint set when this profile is granted. */
  endpoints?: string[];
}

export interface ProfilesConfig {
  schemaVersion: number;
  profiles: Record<string, ProfileEntry>;
}

export interface RepoDispatchConfig {
  models: Record<string, ModelTableEntry>;
  backends: Record<string, BackendEntry>;
  profiles: ProfilesConfig;
}

function dispatchConfigPath(dir: string, filename: string): string {
  return join(dir, 'wiki', '.dispatch', filename);
}

/**
 * Read + JSON.parse a `wiki/.dispatch/` table. `data: undefined` means the file
 * is absent (ENOENT) — a valid state, not a failure. Any other read error, or a
 * JSON syntax error, is a `BAD_RECORD` refusal naming the file.
 */
async function loadJsonFile(path: string, filename: string): Promise<DispatchResult<unknown>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return ok(undefined);
    }
    return fail('BAD_RECORD', `Failed to read ${filename}: ${(err as Error).message}`, err);
  }

  try {
    return ok(JSON.parse(text) as unknown);
  } catch (err) {
    return fail('BAD_RECORD', `Malformed JSON in ${filename}: ${(err as Error).message}`, err);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function warnUnknownKeys(entry: Record<string, unknown>, knownKeys: ReadonlySet<string>, context: string): void {
  for (const key of Object.keys(entry)) {
    if (!knownKeys.has(key)) {
      console.warn(`Warning: unknown key "${key}" in ${context}`);
    }
  }
}

/**
 * A value that looks like a host path -- exactly `~`, or starting with `/`,
 * `~/`, `~<name>/`, `$HOME`, `${HOME}`, or a drive prefix (`C:\` / `C:/`).
 * Secrets and other host paths belong in the host config (host-config.ts),
 * never in a repo-tracked table; prose like `~2x cheaper` must not match.
 */
const DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const TILDE_NAME_PREFIX = /^~[^/]+\//;

function looksLikeHostPath(value: string): boolean {
  if (value === '~') return true;
  if (value.startsWith('/')) return true;
  if (value.startsWith('~/')) return true;
  if (TILDE_NAME_PREFIX.test(value)) return true;
  if (value.startsWith('$HOME')) return true;
  if (value.startsWith('${HOME}')) return true;
  if (DRIVE_PREFIX.test(value)) return true;
  return false;
}

/**
 * Walk a parsed config table depth-first and refuse `BAD_RECORD` on the
 * first string value, at any depth, that looks like a host path -- secrets
 * and other host paths belong in the host config (host-config.ts), never in
 * a repo-tracked `wiki/.dispatch/` table. A value under a key named
 * `base_url` or `use_when` is skipped (URLs and free prose, not host paths
 * -- `reading.json` menu entries are not scanned for paths).
 * `validation.json` never calls this: its `runtime_paths`/`data_mounts` are
 * absolute host paths by schema (Resolutions row 7).
 */
function refuseHostPaths(filename: string, node: unknown, path = ''): DispatchResult<void> {
  if (typeof node === 'string') {
    if (looksLikeHostPath(node)) {
      return fail(
        'BAD_RECORD',
        `${filename}: ${path} (${JSON.stringify(node)}) looks like a host path; secrets and other host paths belong in the host config (getHostConfigPath()), not in ${filename}.`,
      );
    }
    return ok(undefined);
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const childPath = path.length === 0 ? `[${i}]` : `${path}[${i}]`;
      const result = refuseHostPaths(filename, node[i], childPath);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'base_url' || key === 'use_when') continue;
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      const result = refuseHostPaths(filename, child, childPath);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }
  return ok(undefined);
}

const BACKEND_ENTRY_KNOWN_KEYS = new Set(['family', 'base_url', 'api_key_env', 'notes', 'serving', 'effort_mapping', 'request_params', 'billing', 'rate_key_prefix']);

const EFFORT_MAPPING_STYLES: readonly EffortMapping['style'][] = ['flag_value', 'key_equals_value'];

const BACKEND_FAMILIES: readonly BackendFamily[] = ['pi', 'codex', 'claude'];

const BILLING_KINDS: readonly NonNullable<BackendEntry['billing']>[] = ['seat', 'api'];

function validateBackendEntry(name: string, raw: unknown): DispatchResult<BackendEntry> {
  if (!isPlainObject(raw)) {
    return fail('BAD_RECORD', `Backend "${name}" in backends.json must be an object.`);
  }

  // Cutover: secrets paths live only in the host config now
  // (host-config.ts). A `secrets_file` key here -- any value, `null` too --
  // refuses loudly rather than being silently ignored or warned about.
  if ('secrets_file' in raw) {
    const hostConfigPathResult = getHostConfigPath();
    const hostConfigPath = hostConfigPathResult.ok ? hostConfigPathResult.data : hostConfigPathResult.message;
    return fail(
      'BAD_RECORD',
      `Backend "${name}" in backends.json has a "secrets_file" field; that path belongs in the host config at ${hostConfigPath}, not in backends.json.`,
    );
  }

  warnUnknownKeys(raw, BACKEND_ENTRY_KNOWN_KEYS, `backend "${name}" in backends.json`);

  if (typeof raw.family !== 'string' || !BACKEND_FAMILIES.includes(raw.family as BackendFamily)) {
    return fail(
      'BAD_RECORD',
      `Backend "${name}" in backends.json must have "family" as one of: ${BACKEND_FAMILIES.join(', ')}.`,
    );
  }
  if (raw.base_url !== null && typeof raw.base_url !== 'string') {
    return fail('BAD_RECORD', `Backend "${name}" in backends.json must have "base_url" as a string or null.`);
  }
  if (raw.api_key_env !== null && typeof raw.api_key_env !== 'string') {
    return fail('BAD_RECORD', `Backend "${name}" in backends.json must have "api_key_env" as a string or null.`);
  }

  if (raw.serving !== undefined) {
    if (!isPlainObject(raw.serving)) {
      return fail('BAD_RECORD', `Backend "${name}" in backends.json: "serving" must be an object.`);
    }
    if (raw.serving.context_window !== undefined && typeof raw.serving.context_window !== 'number') {
      return fail('BAD_RECORD', `Backend "${name}" in backends.json: "serving.context_window" must be a number when present.`);
    }
  }

  let effortMapping: EffortMapping | undefined;
  if (raw.effort_mapping !== undefined) {
    if (!isPlainObject(raw.effort_mapping)) {
      return fail('BAD_RECORD', `Backend "${name}" in backends.json: "effort_mapping" must be an object.`);
    }
    const { flag, style, key } = raw.effort_mapping;
    if (typeof flag !== 'string' || flag.length === 0) {
      return fail('BAD_RECORD', `Backend "${name}" in backends.json: "effort_mapping.flag" must be a non-empty string.`);
    }
    if (typeof style !== 'string' || !EFFORT_MAPPING_STYLES.includes(style as EffortMapping['style'])) {
      return fail(
        'BAD_RECORD',
        `Backend "${name}" in backends.json: "effort_mapping.style" must be one of: ${EFFORT_MAPPING_STYLES.join(', ')}.`,
      );
    }
    if (key !== undefined && typeof key !== 'string') {
      return fail('BAD_RECORD', `Backend "${name}" in backends.json: "effort_mapping.key" must be a string when present.`);
    }
    if (style === 'key_equals_value' && (typeof key !== 'string' || key.length === 0)) {
      return fail(
        'BAD_RECORD',
        `Backend "${name}" in backends.json: "effort_mapping.key" is required (non-empty string) when "effort_mapping.style" is "key_equals_value".`,
      );
    }
    effortMapping = { flag, style: style as EffortMapping['style'], ...(key !== undefined ? { key } : {}) };
  }

  if (raw.request_params !== undefined && !isPlainObject(raw.request_params)) {
    return fail('BAD_RECORD', `Backend "${name}" in backends.json: "request_params" must be an object.`);
  }

  if (raw.billing !== undefined && !BILLING_KINDS.includes(raw.billing as 'seat' | 'api')) {
    return fail(
      'BAD_RECORD',
      `Backend "${name}" in backends.json: "billing" must be one of: ${BILLING_KINDS.join(', ')}.`,
    );
  }

  if (raw.rate_key_prefix !== undefined && typeof raw.rate_key_prefix !== 'string') {
    return fail('BAD_RECORD', `Backend "${name}" in backends.json: "rate_key_prefix" must be a string when present.`);
  }

  const entry: BackendEntry = {
    family: raw.family as BackendFamily,
    base_url: raw.base_url as string | null,
    api_key_env: raw.api_key_env as string | null,
  };
  if (typeof raw.notes === 'string') entry.notes = raw.notes;
  if (isPlainObject(raw.serving)) {
    const serving: BackendEntry['serving'] = {};
    if (typeof raw.serving.context_window === 'number') serving.context_window = raw.serving.context_window;
    for (const [k, v] of Object.entries(raw.serving)) {
      if (k !== 'context_window') serving[k] = v;
    }
    entry.serving = serving;
  }
  if (effortMapping) entry.effort_mapping = effortMapping;
  if (isPlainObject(raw.request_params)) entry.request_params = raw.request_params as Record<string, unknown>;
  if (typeof raw.billing === 'string') entry.billing = raw.billing as BackendEntry['billing'];
  if (typeof raw.rate_key_prefix === 'string') entry.rate_key_prefix = raw.rate_key_prefix;
  return ok(entry);
}

const MODEL_TABLE_ENTRY_KNOWN_KEYS = new Set(['available_on', 'model_id', 'notes', 'inference', 'tool_call_parser', 'use_for', 'max_tokens']);

function validateModelTableEntry(slug: string, raw: unknown): DispatchResult<ModelTableEntry> {
  if (!isPlainObject(raw)) {
    return fail('BAD_RECORD', `Model "${slug}" in models.json must be an object.`);
  }

  warnUnknownKeys(raw, MODEL_TABLE_ENTRY_KNOWN_KEYS, `model "${slug}" in models.json`);

  if (!Array.isArray(raw.available_on) || !raw.available_on.every((entry) => typeof entry === 'string')) {
    return fail('BAD_RECORD', `Model "${slug}" in models.json must have "available_on" as an array of strings.`);
  }
  if (typeof raw.model_id !== 'string') {
    return fail('BAD_RECORD', `Model "${slug}" in models.json must have a string "model_id".`);
  }
  if (raw.inference !== undefined && !isPlainObject(raw.inference)) {
    return fail('BAD_RECORD', `Model "${slug}" in models.json: "inference" must be an object when present.`);
  }
  if (raw.tool_call_parser !== undefined) {
    if (typeof raw.tool_call_parser !== 'string' || raw.tool_call_parser.trim() === '') {
      return fail('BAD_RECORD', `Model "${slug}" in models.json: "tool_call_parser" must be a non-empty string when present.`);
    }
  }
  if (raw.use_for !== undefined) {
    if (!Array.isArray(raw.use_for) || !raw.use_for.every((entry) => typeof entry === 'string')) {
      return fail('BAD_RECORD', `Model "${slug}" in models.json: "use_for" must be an array of strings when present.`);
    }
  }
  if (raw.max_tokens !== undefined) {
    if (typeof raw.max_tokens !== 'number' || !Number.isInteger(raw.max_tokens) || raw.max_tokens <= 0) {
      return fail('BAD_RECORD', `Model "${slug}" in models.json: "max_tokens" must be a positive integer when present.`);
    }
  }

  const entry: ModelTableEntry = {
    available_on: raw.available_on as string[],
    model_id: raw.model_id,
  };
  if (typeof raw.notes === 'string') entry.notes = raw.notes;
  if (isPlainObject(raw.inference)) entry.inference = raw.inference as Record<string, unknown>;
  if (typeof raw.tool_call_parser === 'string') entry.tool_call_parser = raw.tool_call_parser;
  if (Array.isArray(raw.use_for)) entry.use_for = raw.use_for as string[];
  if (typeof raw.max_tokens === 'number') entry.max_tokens = raw.max_tokens;
  return ok(entry);
}

/**
 * Forwarder allowlist entry form: `<host>` or `<host>:<port>`.
 * `<host>` is a plain host name/IPv4 literal (labels of `[A-Za-z0-9_-]` joined
 * by single dots, no trailing dot, at most 253 chars), a bracketed IPv6
 * literal (`[` + `[0-9A-Fa-f:.]` + `]`), or `*.` followed by a host name of
 * at least two labels. `<port>` is 1-5 ASCII digits whose value is 1-65535.
 * An entry "names a port" only when it ends in `:<digits>` AND the part
 * before that colon is a bracketed IPv6 literal or holds no colon of its
 * own -- this is the same split rule the generated forwarder and
 * `buildAllowedHosts` (pipeline.ts) use, so a profile's `endpoints` entry
 * that loads here is guaranteed well-formed by the time either of those
 * reads it.
 */
const HOST_LABEL_SRC = '[A-Za-z0-9_-]+';
const PLAIN_HOST_RE = new RegExp(`^${HOST_LABEL_SRC}(\\.${HOST_LABEL_SRC})*$`);
const WILDCARD_HOST_RE = new RegExp(`^\\*\\.${HOST_LABEL_SRC}(\\.${HOST_LABEL_SRC})+$`);
const IPV6_LITERAL_RE = /^\[[0-9A-Fa-f:.]+\]$/;
const PORT_DIGITS_RE = /^[0-9]{1,5}$/;
const TRAILING_PORT_RE = /^(.*):([0-9]+)$/;

function isValidHostPart(host: string): boolean {
  if (IPV6_LITERAL_RE.test(host)) return true;
  if (host.length === 0 || host.length > 253) return false;
  return PLAIN_HOST_RE.test(host) || WILDCARD_HOST_RE.test(host);
}

/**
 * Validates one `endpoints` entry against the form above. Returns false for
 * anything outside the form -- an empty string, an out-of-range or
 * non-numeric port, an unbracketed IPv6 literal, a path, or a bare `*.`
 * wildcard with fewer than two labels.
 */
function isValidEndpointEntry(entry: string): boolean {
  if (entry.length === 0) return false;
  const match = TRAILING_PORT_RE.exec(entry);
  if (match) {
    const host = match[1];
    const portDigits = match[2];
    const hostIsBracketedV6 = IPV6_LITERAL_RE.test(host);
    if (hostIsBracketedV6 || !host.includes(':')) {
      if (!PORT_DIGITS_RE.test(portDigits)) return false;
      const port = Number(portDigits);
      if (port < 1 || port > 65535) return false;
      return isValidHostPart(host);
    }
  }
  return isValidHostPart(entry);
}

function validateProfileEntry(name: string, raw: unknown): DispatchResult<ProfileEntry> {
  if (!isPlainObject(raw)) {
    return fail('BAD_RECORD', `Profile "${name}" in profiles.json must be an object.`);
  }

  // Strict, unlike backends/models above: profiles.json IS the credential policy
  // (D8) and an unrecognized key here could silently fail to gate what it looks
  // like it gates, so this refuses instead of warning.
  for (const key of Object.keys(raw)) {
    if (key !== 'inject' && key !== 'endpoints') {
      return fail('BAD_RECORD', `Unknown key "${key}" in profile "${name}" in profiles.json`);
    }
  }

  if (isPlainObject(raw.inject)) {
    const hostConfigPathResult = getHostConfigPath();
    const hostConfigPath = hostConfigPathResult.ok ? hostConfigPathResult.data : hostConfigPathResult.message;
    return fail(
      'BAD_RECORD',
      `Profile "${name}" in profiles.json has "inject" as a name -> path object; "inject" must be an array of variable names now -- each variable's file path belongs in the host config at ${hostConfigPath}.`,
    );
  }
  if (!Array.isArray(raw.inject) || !raw.inject.every((v) => typeof v === 'string')) {
    return fail('BAD_RECORD', `Profile "${name}" in profiles.json must have "inject" as an array of variable names.`);
  }

  const inject: string[] = [];
  const seenVarNames = new Set<string>();
  for (const varName of raw.inject) {
    // An inject entry is an env var name that reaches generated bash (the
    // credential export) interpolated unquoted; validate it against the
    // shared ENV_NAME pattern rather than a copy.
    if (!ENV_NAME.test(varName)) {
      return fail('BAD_RECORD', `Profile "${name}" in profiles.json: inject entry "${varName}" is not a valid variable name.`);
    }
    if (seenVarNames.has(varName)) {
      return fail('BAD_RECORD', `Profile "${name}" in profiles.json: duplicate inject entry "${varName}".`);
    }
    seenVarNames.add(varName);
    inject.push(varName);
  }

  const profileEntry: ProfileEntry = { inject };

  if (raw.endpoints !== undefined) {
    if (!Array.isArray(raw.endpoints) || !raw.endpoints.every((host) => typeof host === 'string')) {
      return fail('BAD_RECORD', `Profile "${name}" in profiles.json: "endpoints" must be an array of strings when present.`);
    }
    for (const [i, entry] of (raw.endpoints as string[]).entries()) {
      if (!isValidEndpointEntry(entry)) {
        return fail(
          'BAD_RECORD',
          `profiles.json: ${name}.endpoints[${i}] (${JSON.stringify(entry)}) is not a valid <host> or <host>:<port> entry.`,
        );
      }
    }
    profileEntry.endpoints = raw.endpoints as string[];
  }

  return ok(profileEntry);
}

/**
 * Load `wiki/.dispatch/models.json` (slug -> available_on/model_id/notes).
 * Absent file = valid empty table.
 */
export async function loadModelsTable(dir: string): Promise<DispatchResult<Record<string, ModelTableEntry>>> {
  const loaded = await loadJsonFile(dispatchConfigPath(dir, 'models.json'), 'models.json');
  if (!loaded.ok) return loaded;
  if (loaded.data === undefined) return ok({});

  if (!isPlainObject(loaded.data)) {
    return fail('BAD_RECORD', 'models.json must be a JSON object mapping model slug to entry.');
  }

  const table: Record<string, ModelTableEntry> = {};
  for (const [slug, rawEntry] of Object.entries(loaded.data)) {
    const validated = validateModelTableEntry(slug, rawEntry);
    if (!validated.ok) return validated;
    table[slug] = validated.data;
  }

  const pathCheck = refuseHostPaths('models.json', loaded.data);
  if (!pathCheck.ok) return pathCheck;

  return ok(table);
}

/**
 * Load `wiki/.dispatch/backends.json` (name -> family/base_url/api_key_env/notes). A
 * backend's secrets_file path lives in the host config (host-config.ts), never here.
 * Absent file = valid empty table.
 */
export async function loadBackendsTable(dir: string): Promise<DispatchResult<Record<string, BackendEntry>>> {
  const loaded = await loadJsonFile(dispatchConfigPath(dir, 'backends.json'), 'backends.json');
  if (!loaded.ok) return loaded;
  if (loaded.data === undefined) return ok({});

  if (!isPlainObject(loaded.data)) {
    return fail('BAD_RECORD', 'backends.json must be a JSON object mapping backend name to entry.');
  }

  const table: Record<string, BackendEntry> = {};
  for (const [name, rawEntry] of Object.entries(loaded.data)) {
    const validated = validateBackendEntry(name, rawEntry);
    if (!validated.ok) return validated;
    table[name] = validated.data;
  }

  const pathCheck = refuseHostPaths('backends.json', loaded.data);
  if (!pathCheck.ok) return pathCheck;

  return ok(table);
}

/**
 * Load `wiki/.dispatch/profiles.json` (schema_version 1 + named `inject` profiles).
 * Absent file = valid empty config at schema_version 1.
 */
export async function loadProfilesConfig(dir: string): Promise<DispatchResult<ProfilesConfig>> {
  const loaded = await loadJsonFile(dispatchConfigPath(dir, 'profiles.json'), 'profiles.json');
  if (!loaded.ok) return loaded;
  if (loaded.data === undefined) return ok({ schemaVersion: 1, profiles: {} });

  if (!isPlainObject(loaded.data)) {
    return fail('BAD_RECORD', 'profiles.json must be a JSON object.');
  }

  const { schema_version: schemaVersion, ...profileEntries } = loaded.data;
  if (schemaVersion !== 1) {
    return fail('BAD_RECORD', `profiles.json "schema_version" must be 1; got: ${JSON.stringify(schemaVersion)}`);
  }

  const profiles: Record<string, ProfileEntry> = {};
  for (const [name, rawEntry] of Object.entries(profileEntries)) {
    const validated = validateProfileEntry(name, rawEntry);
    if (!validated.ok) return validated;
    profiles[name] = validated.data;
  }

  const pathCheck = refuseHostPaths('profiles.json', loaded.data);
  if (!pathCheck.ok) return pathCheck;

  return ok({ schemaVersion: 1, profiles });
}

// ---------------------------------------------------------------------------
// Worker timeout cap (WK-0244, Resolutions rows 2-3): wiki/.dispatch/limits.json
// ---------------------------------------------------------------------------

/**
 * Built-in worker watchdog bound (seconds), used when a handoff declares no
 * `worker_timeout_seconds` and `limits.json` sets no `default_worker_timeout_seconds`.
 */
export const DEFAULT_WORKER_TIMEOUT_SECONDS = 3600;

/**
 * Operator cap on a handoff's declared `worker_timeout_seconds`. With no `limits.json`
 * the cap equals the built-in default, so a handoff may always declare the
 * default.
 */
export const DEFAULT_MAX_WORKER_TIMEOUT_SECONDS = DEFAULT_WORKER_TIMEOUT_SECONDS;

export interface LimitsConfig {
  maxWorkerTimeoutSeconds: number;
  /**
   * Repo-owned default worker watchdog bound (seconds), applied by the
   * pipeline when a handoff declares no `worker_timeout_seconds` of its own. Absent
   * when `limits.json` is absent or the key is absent — the pipeline then
   * falls back to its own built-in default.
   */
  defaultWorkerTimeoutSeconds?: number;
  /**
   * Repo-owned cap on how many fix-ups a work item's unmerged chain may hold,
   * applied by the slice-chaining fix-up check in place of
   * `MAX_FIXUPS_PER_CHAIN` (work-item-chain.ts). Absent when `limits.json` is
   * absent or the key is absent — the caller then falls back to that constant.
   */
  maxFixupsPerChain?: number;
  /**
   * Repo-owned cap on how many consecutive `unfinished:` commits of the same
   * slice and kind a work item branch's tip may hold before a further resume
   * refuses, applied by the resume-limit check in place of
   * `MAX_RESUMES_PER_SLICE` (work-item-chain.ts). Absent when `limits.json` is
   * absent or the key is absent — the caller then falls back to that constant.
   */
  maxResumesPerSlice?: number;
  /**
   * Repo-owned wall-clock limit (seconds) for one delivery step (the stage
   * step, the quarantine diff, a land, and a kept-work land's own stage and
   * land), applied by the pipeline in place of `DELIVERY_STEP_TIMEOUT_SECONDS`
   * (delivery.ts). Absent when `limits.json` is absent or the key is absent —
   * the caller then falls back to that constant.
   */
  deliveryStepTimeoutSeconds?: number;
  /**
   * Repo-owned cap on how many conflict resolutions a work item's unmerged chain may hold,
   * applied by the resolve_conflicts authoring check in place of
   * `MAX_CONFLICT_RESOLUTIONS_PER_CHAIN` (work-item-chain.ts). Absent when `limits.json` is
   * absent or the key is absent — the caller then falls back to that constant. Resolutions
   * never count toward `maxFixupsPerChain`, and fix-ups never count toward this one.
   */
  maxConflictResolutionsPerChain?: number;
}

const LIMITS_FILE = 'limits.json';
const LIMITS_KNOWN_KEYS = new Set([
  'schema_version',
  'max_worker_timeout_seconds',
  'default_worker_timeout_seconds',
  'max_fixups_per_chain',
  'max_resumes_per_slice',
  'delivery_step_timeout_seconds',
  'max_conflict_resolutions_per_chain',
]);

/**
 * Load `wiki/.dispatch/limits.json`: the sole operator-owned cap on a
 * handoff's `worker_timeout_seconds` (`max_worker_timeout_seconds`), plus an optional
 * repo default (`default_worker_timeout_seconds`) the pipeline applies when a
 * handoff declares no `worker_timeout_seconds` of its own, plus an optional cap on a
 * work item's unmerged fix-up chain (`max_fixups_per_chain`). Absent file = valid,
 * defaulting to `DEFAULT_MAX_WORKER_TIMEOUT_SECONDS` (equal to the built-in
 * default, so a handoff may always declare the default) with no repo
 * default and no fix-up chain cap. Validated like its
 * models.json/backends.json siblings: malformed JSON or a bad value refuses
 * naming the file; an unrecognized key warns rather than refuses. A declared
 * default above the cap refuses, naming both keys and both values; a default
 * equal to the cap is valid. `max_fixups_per_chain` and `delivery_step_timeout_seconds`, when present,
 * must each be a positive integer, refused by name otherwise; absent, `delivery_step_timeout_seconds`
 * falls back to delivery.ts's `DELIVERY_STEP_TIMEOUT_SECONDS` (900).
 */
export async function loadLimitsConfig(dir: string): Promise<DispatchResult<LimitsConfig>> {
  const loaded = await loadJsonFile(dispatchConfigPath(dir, LIMITS_FILE), LIMITS_FILE);
  if (!loaded.ok) return loaded;
  if (loaded.data === undefined) return ok({ maxWorkerTimeoutSeconds: DEFAULT_MAX_WORKER_TIMEOUT_SECONDS });

  if (!isPlainObject(loaded.data)) {
    return fail('BAD_RECORD', `${LIMITS_FILE} must be a JSON object.`);
  }

  const pathCheck = refuseHostPaths(LIMITS_FILE, loaded.data);
  if (!pathCheck.ok) return pathCheck;

  warnUnknownKeys(loaded.data, LIMITS_KNOWN_KEYS, LIMITS_FILE);

  if (loaded.data.schema_version !== 1) {
    return fail('BAD_RECORD', `${LIMITS_FILE} "schema_version" must be 1; got: ${JSON.stringify(loaded.data.schema_version)}`);
  }

  const raw = loaded.data.max_worker_timeout_seconds;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    return fail('BAD_RECORD', `${LIMITS_FILE}: "max_worker_timeout_seconds" must be a positive integer.`);
  }

  const rawMaxFixups = loaded.data.max_fixups_per_chain;
  let maxFixupsPerChain: number | undefined;
  if (rawMaxFixups !== undefined) {
    if (typeof rawMaxFixups !== 'number' || !Number.isInteger(rawMaxFixups) || rawMaxFixups <= 0) {
      return fail('BAD_RECORD', `${LIMITS_FILE}: "max_fixups_per_chain" must be a positive integer.`);
    }
    maxFixupsPerChain = rawMaxFixups;
  }

  const rawMaxResumes = loaded.data.max_resumes_per_slice;
  let maxResumesPerSlice: number | undefined;
  if (rawMaxResumes !== undefined) {
    if (typeof rawMaxResumes !== 'number' || !Number.isInteger(rawMaxResumes) || rawMaxResumes <= 0) {
      return fail('BAD_RECORD', `${LIMITS_FILE}: "max_resumes_per_slice" must be a positive integer.`);
    }
    maxResumesPerSlice = rawMaxResumes;
  }

  const rawDeliveryStepTimeout = loaded.data.delivery_step_timeout_seconds;
  let deliveryStepTimeoutSeconds: number | undefined;
  if (rawDeliveryStepTimeout !== undefined) {
    if (typeof rawDeliveryStepTimeout !== 'number' || !Number.isInteger(rawDeliveryStepTimeout) || rawDeliveryStepTimeout <= 0) {
      return fail('BAD_RECORD', `${LIMITS_FILE}: "delivery_step_timeout_seconds" must be a positive integer.`);
    }
    deliveryStepTimeoutSeconds = rawDeliveryStepTimeout;
  }

  const rawMaxResolutions = loaded.data.max_conflict_resolutions_per_chain;
  let maxConflictResolutionsPerChain: number | undefined;
  if (rawMaxResolutions !== undefined) {
    if (typeof rawMaxResolutions !== 'number' || !Number.isInteger(rawMaxResolutions) || rawMaxResolutions <= 0) {
      return fail('BAD_RECORD', `${LIMITS_FILE}: "max_conflict_resolutions_per_chain" must be a positive integer.`);
    }
    maxConflictResolutionsPerChain = rawMaxResolutions;
  }

  const rawDefault = loaded.data.default_worker_timeout_seconds;
  if (rawDefault === undefined) {
    return ok({
      maxWorkerTimeoutSeconds: raw,
      ...(maxFixupsPerChain !== undefined ? { maxFixupsPerChain } : {}),
      ...(maxResumesPerSlice !== undefined ? { maxResumesPerSlice } : {}),
      ...(deliveryStepTimeoutSeconds !== undefined ? { deliveryStepTimeoutSeconds } : {}),
      ...(maxConflictResolutionsPerChain !== undefined ? { maxConflictResolutionsPerChain } : {}),
    });
  }
  if (typeof rawDefault !== 'number' || !Number.isInteger(rawDefault) || rawDefault <= 0) {
    return fail('BAD_RECORD', `${LIMITS_FILE}: "default_worker_timeout_seconds" must be a positive integer.`);
  }
  if (rawDefault > raw) {
    return fail(
      'BAD_RECORD',
      `${LIMITS_FILE}: "default_worker_timeout_seconds" (${rawDefault}) must not exceed "max_worker_timeout_seconds" (${raw}).`,
    );
  }

  return ok({
    maxWorkerTimeoutSeconds: raw,
    defaultWorkerTimeoutSeconds: rawDefault,
    ...(maxFixupsPerChain !== undefined ? { maxFixupsPerChain } : {}),
    ...(maxResumesPerSlice !== undefined ? { maxResumesPerSlice } : {}),
    ...(deliveryStepTimeoutSeconds !== undefined ? { deliveryStepTimeoutSeconds } : {}),
    ...(maxConflictResolutionsPerChain !== undefined ? { maxConflictResolutionsPerChain } : {}),
  });
}

// ---------------------------------------------------------------------------
// Host validation registry (WK-0294, DEC-0047 A1 ruling 1 / A2 R5-R6 / A4)
// ---------------------------------------------------------------------------

/** One operator-registered command the host runs against a delivery. */
export interface ValidationCommand {
  /** Stable label rendered in evidence (`[A-Za-z0-9._-]+`, unique). */
  name: string;
  /** argv array, executed directly — never a shell string. */
  argv: string[];
  timeout_ms: number;
}

/**
 * Placeholder a registered command's argv may hold (inside any string): the host
 * replaces it with the absolute path of a fresh JUnit report inside the validation clone
 * (`<clone>/.kb-junit/report.xml`) before the command runs, and keeps the placeholder text in
 * the recorded step's own `argv`. At most one registered command may hold it; `setup` may not.
 */
export const JUNIT_REPORT_PLACEHOLDER = '{junit_report}';


/**
 * `wiki/.dispatch/validation.json` — the sole source of host-run commands
 * (A2 R6). Operator-owned: HO `validation` text is never read here.
 */
export interface ValidationRegistry {
  /** Optional setup step; the only step that runs with network (A4.2). */
  setup: { argv: string[]; timeout_ms: number } | null;
  commands: ValidationCommand[];
  /** Registry-declared vars added to the allowlist env (A4.3). PATH/HOME/TMPDIR are reserved. */
  env: Record<string, string>;
  /** Absolute runtime roots ro-bound into the validation jail; each `<path>/bin` goes on PATH (A2 R5). */
  runtime_paths: string[];
  /**
   * Absolute host paths ro-bound into every validation step's jail at the
   * path as declared: read-only test/fixture data, not a
   * toolchain root — no `$HOME`/system-root requirement, no `bin/`. Shape
   * (array of absolute path strings) is checked here at load; existence and
   * location are checked in host-validation.ts, before any clone is made.
   */
  data_mounts: string[];
}

const VALIDATION_FILE = 'validation.json';
const VALIDATION_TOP_KEYS = new Set(['schema_version', 'setup', 'commands', 'env', 'runtime_paths', 'data_mounts']);
const VALIDATION_COMMAND_NAME = /^[A-Za-z0-9._-]+$/;
/**
 * A shell variable name. Exported so the profile loader
 * (`validateProfileEntry`) and the validation registry enforce one pattern on
 * every declared env-var key, rather than a copy each.
 */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Vars the runner itself constructs; a registry may not override them. */
export const VALIDATION_RESERVED_ENV: readonly string[] = ['PATH', 'HOME', 'TMPDIR'];

function validateArgvStep(
  raw: unknown,
  context: string,
  extraKeys: readonly string[],
): DispatchResult<{ argv: string[]; timeout_ms: number }> {
  if (!isPlainObject(raw)) return fail('BAD_RECORD', `${context} in ${VALIDATION_FILE} must be an object.`);
  const allowed = new Set(['argv', 'timeout_ms', ...extraKeys]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return fail('BAD_RECORD', `Unknown key "${key}" in ${context} in ${VALIDATION_FILE}.`);
  }
  if (!Array.isArray(raw.argv) || raw.argv.length === 0 || !raw.argv.every((a) => typeof a === 'string' && a.length > 0)) {
    return fail('BAD_RECORD', `${context} in ${VALIDATION_FILE}: "argv" must be a non-empty array of non-empty strings.`);
  }
  if (typeof raw.timeout_ms !== 'number' || !Number.isInteger(raw.timeout_ms) || raw.timeout_ms <= 0) {
    return fail('BAD_RECORD', `${context} in ${VALIDATION_FILE}: "timeout_ms" must be a positive integer.`);
  }
  return ok({ argv: [...(raw.argv as string[])], timeout_ms: raw.timeout_ms });
}

/**
 * Load `wiki/.dispatch/validation.json`. Absent file = `null` (no registered
 * commands). Strict like profiles.json: this file decides what the host
 * executes, so an unknown key refuses instead of warning.
 */
export async function loadValidationRegistry(dir: string): Promise<DispatchResult<ValidationRegistry | null>> {
  const loaded = await loadJsonFile(dispatchConfigPath(dir, VALIDATION_FILE), VALIDATION_FILE);
  if (!loaded.ok) return loaded;
  if (loaded.data === undefined) return ok(null);
  const raw = loaded.data;
  if (!isPlainObject(raw)) return fail('BAD_RECORD', `${VALIDATION_FILE} must be a JSON object.`);
  for (const key of Object.keys(raw)) {
    if (!VALIDATION_TOP_KEYS.has(key)) return fail('BAD_RECORD', `Unknown key "${key}" in ${VALIDATION_FILE}.`);
  }
  if (raw.schema_version !== 1) {
    return fail('BAD_RECORD', `${VALIDATION_FILE} "schema_version" must be 1; got: ${JSON.stringify(raw.schema_version)}`);
  }

  let setup: ValidationRegistry['setup'] = null;
  if (raw.setup !== undefined && raw.setup !== null) {
    const step = validateArgvStep(raw.setup, '"setup"', []);
    if (!step.ok) return step;
    setup = step.data;
  }

  if (!Array.isArray(raw.commands)) return fail('BAD_RECORD', `${VALIDATION_FILE}: "commands" must be an array.`);
  const commands: ValidationCommand[] = [];
  const names = new Set<string>();
  for (const [i, entry] of raw.commands.entries()) {
    const step = validateArgvStep(entry, `commands[${i}]`, ['name']);
    if (!step.ok) return step;
    const name = (entry as Record<string, unknown>).name;
    if (typeof name !== 'string' || !VALIDATION_COMMAND_NAME.test(name)) {
      return fail('BAD_RECORD', `commands[${i}] in ${VALIDATION_FILE}: "name" must match ${VALIDATION_COMMAND_NAME}.`);
    }
    if (names.has(name)) return fail('BAD_RECORD', `Duplicate command name "${name}" in ${VALIDATION_FILE}.`);
    names.add(name);
    commands.push({ name, ...step.data });
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) return fail('BAD_RECORD', `${VALIDATION_FILE}: "env" must be an object.`);
    for (const [key, value] of Object.entries(raw.env)) {
      if (!ENV_NAME.test(key)) return fail('BAD_RECORD', `${VALIDATION_FILE}: env name "${key}" is not a valid variable name.`);
      if (VALIDATION_RESERVED_ENV.includes(key)) {
        return fail('BAD_RECORD', `${VALIDATION_FILE}: env "${key}" is reserved; the runner constructs it.`);
      }
      if (typeof value !== 'string') return fail('BAD_RECORD', `${VALIDATION_FILE}: env "${key}" must be a string.`);
      env[key] = value;
    }
  }

  const runtimePaths: string[] = [];
  if (raw.runtime_paths !== undefined) {
    if (!Array.isArray(raw.runtime_paths) || !raw.runtime_paths.every((p) => typeof p === 'string' && p.startsWith('/'))) {
      return fail('BAD_RECORD', `${VALIDATION_FILE}: "runtime_paths" must be an array of absolute paths.`);
    }
    runtimePaths.push(...(raw.runtime_paths as string[]));
  }

  const dataMounts: string[] = [];
  if (raw.data_mounts !== undefined) {
    if (!Array.isArray(raw.data_mounts) || !raw.data_mounts.every((p) => typeof p === 'string' && p.startsWith('/'))) {
      return fail('BAD_RECORD', `${VALIDATION_FILE}: "data_mounts" must be an array of absolute paths.`);
    }
    dataMounts.push(...(raw.data_mounts as string[]));
  }

  // At most one registered command may hold the JUnit-report placeholder; `setup`
  // may never hold it (it is not a test-reporting step).
  if (setup !== null && setup.argv.some((a) => a.includes(JUNIT_REPORT_PLACEHOLDER))) {
    return fail('BAD_RECORD', `${VALIDATION_FILE}: "setup" must not use the ${JUNIT_REPORT_PLACEHOLDER} placeholder.`);
  }
  const placeholderCommands = commands.filter((c) => c.argv.some((a) => a.includes(JUNIT_REPORT_PLACEHOLDER)));
  if (placeholderCommands.length > 1) {
    return fail(
      'BAD_RECORD',
      `${VALIDATION_FILE}: more than one command uses the ${JUNIT_REPORT_PLACEHOLDER} placeholder ` +
        `(${placeholderCommands.map((c) => c.name).join(', ')}); only one is allowed.`,
    );
  }

  return ok({ setup, commands, env, runtime_paths: runtimePaths, data_mounts: dataMounts });
}

/**
 * Content hash of the effective registry (A4.5): sha256 over a canonical
 * JSON rendering, so key order and whitespace in the file do not matter but
 * any change to what runs does. `null` (no registry) has its own hash.
 */
export function validationRegistryFingerprint(registry: ValidationRegistry | null): string {
  const canonical =
    registry === null
      ? null
      : {
          setup: registry.setup === null ? null : { argv: registry.setup.argv, timeout_ms: registry.setup.timeout_ms },
          commands: registry.commands.map((c) => ({ name: c.name, argv: c.argv, timeout_ms: c.timeout_ms })),
          env: Object.fromEntries(Object.entries(registry.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
          runtime_paths: registry.runtime_paths,
          // Omitted entirely when empty, so a registry with no data_mounts
          // keeps the exact fingerprint it had before this key existed.
          ...(registry.data_mounts.length > 0 ? { data_mounts: registry.data_mounts } : {}),
        };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

// ---------------------------------------------------------------------------
// Reading list config: wiki/.dispatch/reading.json
// ---------------------------------------------------------------------------

/**
 * The eight kinds a reading list is computed for (reading-list.ts): the five
 * worker handoff modes and the three seats. Absent from `standing` is valid
 * for every kind.
 */
export type ReadingListKind =
  | 'implement'
  | 'code_review'
  | 'redteam'
  | 'research'
  | 'explore_code'
  | 'planner'
  | 'orchestrator'
  | 'overseer';

export const READING_LIST_KINDS: readonly ReadingListKind[] = [
  'implement',
  'code_review',
  'redteam',
  'research',
  'explore_code',
  'planner',
  'orchestrator',
  'overseer',
];

/** One `wiki/.dispatch/reading.json` `menu` entry: an optional doc plus its one-line "use when". */
export interface ReadingMenuEntry {
  path: string;
  use_when: string;
}

export interface ReadingConfig {
  /** Kind -> repo-relative standing doc paths. A kind absent from the table carries no repo standing docs. */
  standing: Partial<Record<ReadingListKind, string[]>>;
  /** Optional docs a planner/orchestrator may pick into a work item's `docs` field. Not read beyond validation here. */
  menu: ReadingMenuEntry[];
}

const READING_FILE = 'reading.json';
const READING_TOP_KEYS = new Set(['schema_version', 'standing', 'menu']);

/**
 * True when `value`, split on both `/` and `\`, has a segment that is exactly `..` --
 * `a/../b` and `a\..\b` match; `a..b` (no separator) does not.
 */
function hasDotDotSegment(value: string): boolean {
  return value.split(/[\\/]/).some((segment) => segment === '..');
}

/**
 * Load `wiki/.dispatch/reading.json`: an optional `standing` table (kind ->
 * repo-relative paths) and an optional `menu` (each entry a `path` and a one-line `use_when`).
 * Absent file, an empty `standing` and an empty `menu` are all valid and add nothing. Strict
 * like `profiles.json`/`validation.json`: an unknown top-level key, an unknown `standing` kind,
 * or a `menu` entry missing either field refuses `BAD_RECORD` naming the file. Each `standing`
 * path and each `menu` path is refused on a `..` path segment (`hasDotDotSegment`) and, via
 * `refuseHostPaths`, on looking like a host path; `use_when` text is skipped by that walk (not a
 * path) and is never scanned for `..` either.
 */
export async function loadReadingConfig(dir: string): Promise<DispatchResult<ReadingConfig>> {
  const loaded = await loadJsonFile(dispatchConfigPath(dir, READING_FILE), READING_FILE);
  if (!loaded.ok) return loaded;
  if (loaded.data === undefined) return ok({ standing: {}, menu: [] });

  const raw = loaded.data;
  if (!isPlainObject(raw)) return fail('BAD_RECORD', `${READING_FILE} must be a JSON object.`);
  for (const key of Object.keys(raw)) {
    if (!READING_TOP_KEYS.has(key)) return fail('BAD_RECORD', `Unknown key "${key}" in ${READING_FILE}.`);
  }
  if (raw.schema_version !== 1) {
    return fail('BAD_RECORD', `${READING_FILE} "schema_version" must be 1; got: ${JSON.stringify(raw.schema_version)}`);
  }

  const standing: Partial<Record<ReadingListKind, string[]>> = {};
  if (raw.standing !== undefined) {
    if (!isPlainObject(raw.standing)) return fail('BAD_RECORD', `${READING_FILE}: "standing" must be an object.`);
    for (const [kind, value] of Object.entries(raw.standing)) {
      if (!READING_LIST_KINDS.includes(kind as ReadingListKind)) {
        return fail(
          'BAD_RECORD',
          `${READING_FILE}: "standing" has unknown kind "${kind}"; must be one of: ${READING_LIST_KINDS.join(', ')}.`,
        );
      }
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
        return fail('BAD_RECORD', `${READING_FILE}: "standing.${kind}" must be an array of strings.`);
      }
      for (const entry of value) {
        if (hasDotDotSegment(entry)) {
          return fail('BAD_RECORD', `${READING_FILE}: "standing.${kind}" entry "${entry}" has a ".." path segment.`);
        }
      }
      standing[kind as ReadingListKind] = [...(value as string[])];
    }
  }

  const menu: ReadingMenuEntry[] = [];
  if (raw.menu !== undefined) {
    if (!Array.isArray(raw.menu)) return fail('BAD_RECORD', `${READING_FILE}: "menu" must be an array.`);
    for (const [i, entry] of raw.menu.entries()) {
      if (!isPlainObject(entry)) return fail('BAD_RECORD', `${READING_FILE}: menu[${i}] must be an object.`);
      const extraKeys = Object.keys(entry).filter((key) => key !== 'path' && key !== 'use_when');
      if (extraKeys.length > 0) {
        return fail('BAD_RECORD', `${READING_FILE}: menu[${i}] has unknown key "${extraKeys[0]}".`);
      }
      const entryPath = entry.path;
      const useWhen = entry.use_when;
      if (typeof entryPath !== 'string' || entryPath.length === 0 || typeof useWhen !== 'string' || useWhen.length === 0) {
        return fail('BAD_RECORD', `${READING_FILE}: menu[${i}] must have both "path" and "use_when" as non-empty strings.`);
      }
      if (hasDotDotSegment(entryPath)) {
        return fail('BAD_RECORD', `${READING_FILE}: menu[${i}].path "${entryPath}" has a ".." path segment.`);
      }
      menu.push({ path: entryPath, use_when: useWhen });
    }
  }

  const pathCheck = refuseHostPaths(READING_FILE, raw);
  if (!pathCheck.ok) return pathCheck;

  return ok({ standing, menu });
}
