/**
 * Shared helper: write a host config (`host.json`) under the current test's
 * isolated `XDG_CONFIG_HOME` (`tests/helpers/config-dir-isolation.ts`). Call
 * this inside a test or in `beforeEach`, never in `beforeAll` -- `beforeAll`
 * runs before the isolation hook sets the temp `XDG_CONFIG_HOME` and would
 * write the operator's real host config.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { getHostConfigPath, type HostConfig, type HostMountEntry } from '../../packages/dispatch-core/src/host-config.js';

export interface HostConfigFixtureInput {
  /** backend name -> secrets_file path, or null for a keyless backend. */
  backends?: Record<string, string | null>;
  /** profile name -> variable name -> file path. */
  profiles?: Record<string, Record<string, string>>;
  /** Mount name -> { path, access }; written into host.json only when given. */
  mounts?: Record<string, HostMountEntry>;
}

/** Write `host.json` for this test, returning its resolved path. */
export async function writeHostConfig(input: HostConfigFixtureInput = {}): Promise<string> {
  const pathResult = getHostConfigPath();
  if (!pathResult.ok) throw new Error(`getHostConfigPath failed: ${pathResult.message}`);
  const path = pathResult.data;

  const hostConfig: HostConfig = {
    schema_version: 1,
    backends: Object.fromEntries(
      Object.entries(input.backends ?? {}).map(([name, secretsFile]) => [name, { secrets_file: secretsFile }]),
    ),
    profiles: input.profiles ?? {},
  };
  // "mounts" appears in host.json only when the test asked for it: a config
  // without the key must stay key-less so admission can tell absent from empty.
  if (input.mounts !== undefined) hostConfig.mounts = input.mounts;

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(hostConfig, null, 2), 'utf8');
  return path;
}
