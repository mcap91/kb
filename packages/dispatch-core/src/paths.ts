import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Operator config directory
// ---------------------------------------------------------------------------

/**
 * Resolve the operator config directory for a given platform and environment.
 *
 * - POSIX: honors a set, non-empty `XDG_CONFIG_HOME` (→ `$XDG_CONFIG_HOME/kb-dispatch`),
 *   otherwise `$HOME/.config/kb-dispatch/`. Honoring `XDG_CONFIG_HOME` lets dispatch run
 *   on hosts whose `$HOME` is mounted read-only (e.g. Saturn/Posit container pods) by
 *   redirecting the token store to a writable directory.
 * - Windows primary: `%APPDATA%\kb-dispatch\`
 * - Windows fallback: `%USERPROFILE%\.config\kb-dispatch\`
 *
 * Pure and platform-parameterized so config resolution is unit-testable on any host.
 */
export function resolveConfigDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string {
  if (platform === 'win32') {
    const appData = env['APPDATA'];
    if (appData) {
      return join(appData, 'kb-dispatch');
    }
    const userProfile = env['USERPROFILE'];
    if (userProfile) {
      return join(userProfile, '.config', 'kb-dispatch');
    }
    throw new Error(
      'Cannot resolve config directory: neither APPDATA nor USERPROFILE is set',
    );
  }

  // POSIX
  const xdgConfigHome = env['XDG_CONFIG_HOME'];
  if (xdgConfigHome !== undefined && xdgConfigHome !== '') {
    return join(xdgConfigHome, 'kb-dispatch');
  }
  const home = env['HOME'];
  if (!home) {
    throw new Error('Cannot resolve config directory: HOME is not set');
  }
  return join(home, '.config', 'kb-dispatch');
}

/**
 * Resolve the operator config directory for the current process.
 */
export function getConfigDir(): string {
  return resolveConfigDir(process.platform, process.env);
}

// ---------------------------------------------------------------------------
// Repo runtime directories
// ---------------------------------------------------------------------------

const PATHS_MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Resolve kb's own checkout root (the directory containing `contract/`), from this
 * module's own location (`packages/dispatch-core/src/paths.ts`). The three pre-existing
 * copies of this resolution (pipeline.ts, create-handoff.ts, capture.ts) each compute it
 * from their own `import.meta.url` and are unaffected by this helper.
 */
export function getKbRoot(): string {
  return resolve(PATHS_MODULE_DIR, '..', '..', '..');
}

/**
 * Resolve the review bundle directory for a given review id.
 *
 * Path: `<repoRoot>/.agent-runs/reviews/RV-<uuid>/`
 */
export function getReviewDir(repoRoot: string, reviewId: string): string {
  return join(repoRoot, '.agent-runs', 'reviews', reviewId);
}

/** The shape of every run id dispatch mints (`RUN-${randomUUID()}`): one path component, no separators or dots. */
const RUN_ID_PATTERN = /^RUN-[0-9a-f-]{36}$/i;

/** True when `value` is a dispatch-minted run id — the only run id that may name a run dir. */
export function isRunId(value: string): boolean {
  return RUN_ID_PATTERN.test(value);
}

/**
 * Resolve the run directory for a given handoff/run combination.
 *
 * Path: `<repoRoot>/.agent-runs/runs/<handoffId>/RUN-<uuid>/`
 */
export function getRunDir(
  repoRoot: string,
  handoffId: string,
  runId: string,
): string {
  return join(repoRoot, '.agent-runs', 'runs', handoffId, runId);
}

