/**
 * Global vitest setup: isolates every test from the
 * operator's real kb-dispatch config dir (`~/.config/kb-dispatch/`, or
 * `$XDG_CONFIG_HOME/kb-dispatch`), which now holds `host.json`. Without
 * this, a test that calls `getConfigDir()`-derived code (writability
 * probes, `init-dispatch`, `check-environment`) would read or write the
 * real host config.
 *
 * A fresh temp dir per test means two tests never see each other's
 * `host.json`, and a child process a test spawns with `{ ...process.env }`
 * inherits the isolated value.
 */
import { afterEach, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let configHomeDir: string | undefined;

beforeEach(async () => {
  configHomeDir = await mkdtemp(join(tmpdir(), 'kb-dispatch-xdg-config-'));
  process.env['XDG_CONFIG_HOME'] = configHomeDir;
});

afterEach(async () => {
  if (configHomeDir) {
    await rm(configHomeDir, { recursive: true, force: true });
    configHomeDir = undefined;
  }
});
