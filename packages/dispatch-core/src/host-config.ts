/**
 * Host-local dispatch config (`host.json`): secrets paths
 * and backend reachability facts that belong to this host, not to the
 * repo-tracked `wiki/.dispatch/` tables. Dispatch does NOT read this file
 * yet — this slice only adds the loader, the `check-environment` coverage
 * report, and the `init-dispatch` write-once skeleton. Every code path that
 * resolves a model, a credential or a secret stays on `repo-config.ts`'s
 * tables until the cutover slice.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { getConfigDir } from './paths.js';
import { ENV_NAME, type BackendEntry } from './repo-config.js';

/** A backend's host-local entry: `null` when the backend needs no key on this host. */
export interface HostBackendEntry {
  secrets_file: string | null;
}

/**
 * A mount NAME is one path segment: it starts with a letter or digit, then
 * letters, digits, `-` or `_`. The same rule authoring enforces; `__proto__`
 * and other prototype-aliasing names pass the pattern (they are ordinary
 * identifier shapes) — lookups against a validated mounts table go through
 * `Object.hasOwn`, never `in`.
 */
export const MOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** A host-local mount root: where it lives on THIS host, and the most access any handoff may ask for. */
export interface HostMountEntry {
  path: string;
  access: 'ro' | 'rw';
}

/** `host.json` — presence of a backend/profile entry IS the reachability fact; there is no separate flag. */
export interface HostConfig {
  schema_version: 1;
  backends: Record<string, HostBackendEntry>;
  profiles: Record<string, Record<string, string>>;
  /** Mount name -> root + max access. Absent (not empty) when the file has no "mounts" key. */
  mounts?: Record<string, HostMountEntry>;
}

/** Sorted gaps between a host config and a repo's `wiki/.dispatch/` tables. */
export interface HostConfigCoverage {
  uncoveredBackends: string[];
  backendsMissingSecretsFile: string[];
  uncoveredProfiles: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Leading `~/` (or exactly `~`) expands to `os.homedir()`, once, here. Any other leading `~` (e.g. `~other/x`) is left alone and refused below by `isAbsolute`. */
function expandHostPath(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return value;
}

/**
 * Resolve the host config path (`getConfigDir()/host.json`, no new
 * resolver). Never throws: an unresolvable config dir (no `HOME`, no
 * `XDG_CONFIG_HOME`) fails `HOST_CONFIG_NOT_FOUND` naming the cause.
 */
export function getHostConfigPath(): DispatchResult<string> {
  let configDir: string;
  try {
    configDir = getConfigDir();
  } catch (err) {
    return fail(
      'HOST_CONFIG_NOT_FOUND',
      `Cannot resolve the host config path: ${(err as Error).message}`,
      err,
    );
  }
  return ok(join(configDir, 'host.json'));
}

function validateHostPath(path: string, context: string, value: string): DispatchResult<string> {
  const expanded = expandHostPath(value);
  if (!isAbsolute(expanded)) {
    return fail(
      'BAD_RECORD',
      `Host config ${path}: ${context} ("${value}") must be an absolute path, or expand to one via a leading "~/" or "~".`,
    );
  }
  return ok(expanded);
}

const HOST_CONFIG_TOP_KEYS = new Set(['schema_version', 'backends', 'profiles', 'mounts']);
const HOST_BACKEND_KEYS = new Set(['secrets_file']);

function validateHostConfig(path: string, raw: unknown): DispatchResult<HostConfig> {
  if (!isPlainObject(raw)) {
    return fail('BAD_RECORD', `Host config ${path} must be a JSON object.`);
  }

  for (const key of Object.keys(raw)) {
    if (!HOST_CONFIG_TOP_KEYS.has(key)) {
      return fail('BAD_RECORD', `Host config ${path}: unknown key "${key}".`);
    }
  }

  if (raw.schema_version !== 1) {
    return fail(
      'BAD_RECORD',
      `Host config ${path}: "schema_version" must be 1; got: ${JSON.stringify(raw.schema_version)}`,
    );
  }
  if (!isPlainObject(raw.backends)) {
    return fail('BAD_RECORD', `Host config ${path}: "backends" must be an object.`);
  }
  if (!isPlainObject(raw.profiles)) {
    return fail('BAD_RECORD', `Host config ${path}: "profiles" must be an object.`);
  }

  const backends: Record<string, HostBackendEntry> = {};
  for (const [name, rawEntry] of Object.entries(raw.backends)) {
    if (!isPlainObject(rawEntry)) {
      return fail('BAD_RECORD', `Host config ${path}: backend "${name}" must be an object.`);
    }
    for (const key of Object.keys(rawEntry)) {
      if (!HOST_BACKEND_KEYS.has(key)) {
        return fail('BAD_RECORD', `Host config ${path}: backend "${name}" has unknown key "${key}".`);
      }
    }
    if (!('secrets_file' in rawEntry)) {
      return fail('BAD_RECORD', `Host config ${path}: backend "${name}" is missing "secrets_file".`);
    }
    const rawSecretsFile = rawEntry.secrets_file;
    if (rawSecretsFile === null) {
      backends[name] = { secrets_file: null };
      continue;
    }
    if (typeof rawSecretsFile !== 'string') {
      return fail(
        'BAD_RECORD',
        `Host config ${path}: backend "${name}" "secrets_file" must be a string path or null.`,
      );
    }
    const expanded = validateHostPath(path, `backend "${name}" "secrets_file"`, rawSecretsFile);
    if (!expanded.ok) return expanded;
    backends[name] = { secrets_file: expanded.data };
  }

  const profiles: Record<string, Record<string, string>> = {};
  for (const [name, rawEntry] of Object.entries(raw.profiles)) {
    if (!isPlainObject(rawEntry)) {
      return fail('BAD_RECORD', `Host config ${path}: profile "${name}" must be an object.`);
    }
    const vars: Record<string, string> = {};
    for (const [varName, rawValue] of Object.entries(rawEntry)) {
      if (!ENV_NAME.test(varName)) {
        return fail(
          'BAD_RECORD',
          `Host config ${path}: profile "${name}" variable "${varName}" is not a valid variable name.`,
        );
      }
      if (typeof rawValue !== 'string') {
        return fail(
          'BAD_RECORD',
          `Host config ${path}: profile "${name}" variable "${varName}" must be a string path.`,
        );
      }
      const expanded = validateHostPath(path, `profile "${name}" variable "${varName}"`, rawValue);
      if (!expanded.ok) return expanded;
      vars[varName] = expanded.data;
    }
    profiles[name] = vars;
  }

  // "mounts" is optional: absent (not empty) when the file has no key at all.
  let mounts: Record<string, HostMountEntry> | undefined;
  if ('mounts' in raw) {
    if (!isPlainObject(raw.mounts)) {
      return fail('BAD_RECORD', `Host config ${path}: "mounts" must be an object.`);
    }
    mounts = {};
    for (const [name, rawEntry] of Object.entries(raw.mounts)) {
      if (!MOUNT_NAME.test(name)) {
        return fail(
          'BAD_RECORD',
          `Host config ${path}: mount name "${name}" is not a valid mount name (start with a letter or digit, then letters, digits, "-" or "_").`,
        );
      }
      if (!isPlainObject(rawEntry)) {
        return fail('BAD_RECORD', `Host config ${path}: mount "${name}" must be an object.`);
      }
      for (const key of Object.keys(rawEntry)) {
        if (key !== 'path' && key !== 'access') {
          return fail('BAD_RECORD', `Host config ${path}: mount "${name}" has unknown key "${key}".`);
        }
      }
      if (!('path' in rawEntry)) {
        return fail('BAD_RECORD', `Host config ${path}: mount "${name}" is missing "path".`);
      }
      if (!('access' in rawEntry)) {
        return fail('BAD_RECORD', `Host config ${path}: mount "${name}" is missing "access".`);
      }
      const rawPath = rawEntry.path;
      if (typeof rawPath !== 'string') {
        return fail('BAD_RECORD', `Host config ${path}: mount "${name}" "path" must be a string.`);
      }
      const expanded = validateHostPath(path, `mount "${name}" "path"`, rawPath);
      if (!expanded.ok) return expanded;
      const rawAccess = rawEntry.access;
      if (rawAccess !== 'ro' && rawAccess !== 'rw') {
        return fail(
          'BAD_RECORD',
          `Host config ${path}: mount "${name}" "access" must be exactly "ro" or "rw"; got: ${JSON.stringify(rawAccess)}`,
        );
      }
      mounts[name] = { path: expanded.data, access: rawAccess };
    }
  }

  return mounts === undefined
    ? ok({ schema_version: 1, backends, profiles })
    : ok({ schema_version: 1, backends, profiles, mounts });
}

/**
 * Load `host.json`. Absent file: `HOST_CONFIG_NOT_FOUND` naming the full
 * path. Any other read error, malformed JSON, or a validation failure:
 * `BAD_RECORD` naming the path and the offending entry. Returned paths are
 * already `~`-expanded. Never throws.
 */
export async function loadHostConfig(): Promise<DispatchResult<HostConfig>> {
  const pathResult = getHostConfigPath();
  if (!pathResult.ok) return pathResult;
  const path = pathResult.data;

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return fail('HOST_CONFIG_NOT_FOUND', `Host config not found at ${path}`);
    }
    return fail('BAD_RECORD', `Failed to read host config at ${path}: ${(err as Error).message}`, err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    return fail('BAD_RECORD', `Malformed JSON in host config at ${path}: ${(err as Error).message}`, err);
  }

  return validateHostConfig(path, parsed);
}

/**
 * Pure. `backends` is the loaded `backends.json` table; `profiles` maps each
 * `profiles.json` profile name to the variable names it injects.
 */
export function computeHostConfigCoverage(
  hostConfig: HostConfig,
  backends: Record<string, BackendEntry>,
  profiles: Record<string, string[]>,
): HostConfigCoverage {
  const uncoveredBackends: string[] = [];
  const backendsMissingSecretsFile: string[] = [];
  for (const [name, entry] of Object.entries(backends)) {
    const hostEntry = hostConfig.backends[name];
    if (hostEntry === undefined) {
      uncoveredBackends.push(name);
      continue;
    }
    if (typeof entry.api_key_env === 'string' && hostEntry.secrets_file === null) {
      backendsMissingSecretsFile.push(name);
    }
  }

  const uncoveredProfiles: string[] = [];
  for (const [name, varNames] of Object.entries(profiles)) {
    const hostProfile = hostConfig.profiles[name];
    if (hostProfile === undefined) {
      uncoveredProfiles.push(name);
      continue;
    }
    for (const varName of varNames) {
      if (!(varName in hostProfile)) {
        uncoveredProfiles.push(`${name}.${varName}`);
      }
    }
  }

  return {
    uncoveredBackends: uncoveredBackends.sort(),
    backendsMissingSecretsFile: backendsMissingSecretsFile.sort(),
    uncoveredProfiles: uncoveredProfiles.sort(),
  };
}
