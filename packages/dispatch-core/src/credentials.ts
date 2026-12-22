/**
 * §7.6/T10/T12 credential resolution (dispatch v2, PLN-0004 S3 Wave 2a). Pure
 * module: resolves HO `credentials:` profile names against the repo-local
 * `wiki/.dispatch/profiles.json` config (repo-config.ts), enforces the
 * credentials+web hard stop and the `vars` collision policy, and builds the
 * bash fragments the generated execution script needs for script-side
 * selective injection.
 *
 * Selective injection is SCRIPT-SIDE (Linux), not launcher-side (s3-rulings.md
 * freeze correction): secret values exist only Linux-side, never in Windows
 * process memory or in generated script text. Every fragment this module
 * builds reads a value from its named file IN-SHELL at run time; this module
 * itself never reads a credential file and never embeds a resolved value in
 * its output — only var names and file paths, which are not secret.
 *
 * No I/O here, and no preflight probing (S3 ruling 3: kb never executes
 * credential commands). File-existence checking is a script-side concern
 * (`existenceCheckLines`, run pre-spawn as a preflight fragment), not a
 * Node-side check performed by `resolveCredentials`. Wave 3 (`pipeline.ts`)
 * is the only caller that wires this module's output into the generated
 * script and the synchronous admission gate.
 */
import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import type { HostConfig } from './host-config.js';
import type { Handoff } from './ho.js';
import type { ProfilesConfig, ProfileEntry } from './repo-config.js';

export interface CredentialResolution {
  /** Profile names that were granted (names only, never values). */
  granted: string[];
  /** Per-profile inject var names → file paths (for script-side injection). */
  injections: Array<{ profileName: string; varName: string; filePath: string }>;
  /** The resolved backend's api_key_env (if any) — also injected script-side. */
  backendApiKeyEnv: string | null;
  backendSecretsFile: string | null;
  /** Host-and-port endpoints from all granted profiles' endpoints arrays (each entry is
   *  `<host>` or `<host>:<port>`, exact or `*.suffix`) — appended to the forwarder's granted
   *  endpoint set by pipeline.ts's buildAllowedHosts, which adds `:443` to an entry that names
   *  no port of its own. Always an array, never undefined, even when no credentials are
   *  granted. */
  credentialEndpoints: string[];
}

export interface InjectionScriptLines {
  /** Lines for the generated bash script that export injected vars by reading their files. */
  exportLines: string[];
  /** Lines for HO `vars` (non-secret literal env). */
  varsExportLines: string[];
  /** Lines for the Linux-side existence-check fragment (checked pre-spawn). */
  existenceCheckLines: string[];
}

/** Single-quote a value for safe embedding in generated bash (escapes embedded quotes). */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Split a "KEY=value" HO `vars` entry on its first `=`; malformed entries (no `=`, or a leading `=`) are dropped. */
function parseVarEntry(entry: string): { key: string; value: string } | null {
  const idx = entry.indexOf('=');
  if (idx <= 0) return null;
  return { key: entry.substring(0, idx), value: entry.substring(idx + 1) };
}

/**
 * Resolve each HO `credentials:` profile name against `profilesConfig`,
 * failing closed on the first name not present there (`UNKNOWN_PROFILE`), and
 * each of that profile's `inject` variable names against `hostConfig` --
 * failing closed (`PROFILE_NOT_CONFIGURED`) on a profile, or a variable, this
 * host's config does not cover. Pure/sync: whether an injected file actually
 * exists/holds its var is a script-side check (`buildInjectionScript`'s
 * `existenceCheckLines`), not verified here. The backend's
 * `api_key_env`/`secretsFile` pass straight through for script-side
 * injection alongside the granted profiles — model keys are backend-owned
 * infrastructure, never gated by `credentials:` (s3-rulings.md ruling 2).
 * `backend.secretsFile` is the host-config-resolved path
 * (`ResolvedModel.secretsFile`, model-registry.ts), never backends.json.
 */
export function resolveCredentials(
  handoff: Handoff,
  profilesConfig: ProfilesConfig,
  hostConfig: HostConfig,
  hostConfigPath: string,
  backend: { api_key_env: string | null; secretsFile: string | null },
): DispatchResult<CredentialResolution> {
  const granted: string[] = [];
  const injections: CredentialResolution['injections'] = [];
  const credentialEndpoints: string[] = [];

  for (const profileName of handoff.credentials) {
    const profile: ProfileEntry | undefined = profilesConfig.profiles[profileName];
    if (!profile) {
      return fail(
        'UNKNOWN_PROFILE',
        `Handoff ${handoff.id} names unknown credential profile "${profileName}" (not present in profiles.json).`,
      );
    }

    granted.push(profileName);

    const hostProfile = hostConfig.profiles[profileName];
    if (!hostProfile) {
      return fail(
        'PROFILE_NOT_CONFIGURED',
        `Handoff ${handoff.id}'s credential profile "${profileName}" is not configured in the host config at ${hostConfigPath}.`,
      );
    }
    for (const varName of profile.inject) {
      const filePath = hostProfile[varName];
      if (filePath === undefined) {
        return fail(
          'PROFILE_NOT_CONFIGURED',
          `Handoff ${handoff.id}'s credential profile "${profileName}" variable "${varName}" is not configured in the host config at ${hostConfigPath}.`,
        );
      }
      injections.push({ profileName, varName, filePath });
    }
    if (profile.endpoints) {
      credentialEndpoints.push(...profile.endpoints);
    }
  }

  return ok({
    granted,
    injections,
    backendApiKeyEnv: backend.api_key_env,
    backendSecretsFile: backend.secretsFile,
    credentialEndpoints,
  });
}

/**
 * Two policy checks over an already-resolved `CredentialResolution`, run in
 * order and failing on the first violation:
 *
 * 1. `CREDENTIALS_WITH_WEB` (spec §7.6) — `credentials:` and `web: true` are
 *    mutually exclusive: a worker must never hold both a live secret and open
 *    network access in the same run.
 * 2. Vars collision — HO `vars` is non-secret literal env (D8); a `vars` key
 *    that collides with an injected profile var or the backend's
 *    `api_key_env` would let the HO author silently shadow or masquerade as a
 *    credential value through a non-secret channel, so it refuses instead.
 */
export function checkCredentialPolicy(handoff: Handoff, resolution: CredentialResolution): DispatchResult<void> {
  if (handoff.credentials.length > 0 && handoff.web === true) {
    return fail('CREDENTIALS_WITH_WEB', 'Credentials and web access cannot be combined (spec §7.6).');
  }

  const injectedVarNames = new Set(resolution.injections.map((injection) => injection.varName));
  if (resolution.backendApiKeyEnv) {
    injectedVarNames.add(resolution.backendApiKeyEnv);
  }

  for (const entry of handoff.vars) {
    const parsed = parseVarEntry(entry);
    if (!parsed) continue;
    if (injectedVarNames.has(parsed.key)) {
      return fail('BAD_RECORD', `HO vars key "${parsed.key}" collides with injected credential var "${parsed.key}".`);
    }
  }

  return ok(undefined);
}

/**
 * Build the three bash-fragment sets the generated execution script needs
 * for script-side selective injection. `exportLines` and `existenceCheckLines`
 * read values from their named files IN-SHELL; neither this function nor its
 * output ever carries a resolved credential value.
 */
export function buildInjectionScript(resolution: CredentialResolution, handoffVars: string[]): InjectionScriptLines {
  const exportLines: string[] = [];
  for (const injection of resolution.injections) {
    exportLines.push(
      `export ${injection.varName}="$(grep -m1 '^${injection.varName}=' ${shQuote(injection.filePath)} | cut -d= -f2-)"`,
    );
  }
  if (resolution.backendApiKeyEnv && resolution.backendSecretsFile) {
    exportLines.push(
      `export ${resolution.backendApiKeyEnv}="$(grep -m1 '^${resolution.backendApiKeyEnv}=' ${shQuote(resolution.backendSecretsFile)} | cut -d= -f2-)"`,
    );
  }

  const varsExportLines: string[] = [];
  for (const entry of handoffVars) {
    const parsed = parseVarEntry(entry);
    if (!parsed) continue;
    varsExportLines.push(`export ${parsed.key}=${shQuote(parsed.value)}`);
  }

  const existenceCheckLines: string[] = [];
  for (const injection of resolution.injections) {
    existenceCheckLines.push(
      `if ! grep -q '^${injection.varName}=' ${shQuote(injection.filePath)}; then echo "CREDENTIAL_NOT_CONFIGURED:${injection.varName}"; exit 1; fi`,
    );
  }

  return { exportLines, varsExportLines, existenceCheckLines };
}

/**
 * One family's login-file rule: how to read its end time out of the
 * parsed file, how to build the jail's copy of it (with its renewal
 * credential removed/replaced), and how the login keeper (login-keeper.ts)
 * renews it on the host while a run that authenticates with it is live.
 * Each family-owning adapter exports exactly one value of this type
 * (`CLAUDE_LOGIN_RULE` in `adapters/claude.ts`, `CODEX_LOGIN_RULE` in
 * `adapters/codex.ts`) -- this module declares the shape only and never
 * names a family itself. No run is ever refused for a login's end (operator
 * ruling): there is no launch-time check here, only the keeper's renewal.
 */
export interface LoginFileRule {
  /** The login's end time in ms since epoch, or `null` when the parsed value carries no usable end time. Pure, never throws. */
  endMs(parsed: unknown): number | null;
  /** A copy of the parsed value with its renewal credential removed/replaced. Pure, never throws, never mutates its argument. */
  jailCopy(parsed: unknown): unknown;
  /**
   * How the login keeper starts the host's own CLI so that IT renews this
   * family's login (kb never sends a refresh token anywhere and never
   * writes a host login file -- only the vendor's own CLI does).
   * `leadSeconds` is the lead time, before the login's end, at which the
   * keeper starts a renewal: each CLI renews its own login only when its
   * access token ends within 300s, so 240 sits inside that window with a
   * minute to spare. `argv` builds the one small, model-less call that CLI
   * makes to trigger a renewal (the host CLI picks its own default model).
   * `envDrop` names the env vars that would make the host CLI authenticate
   * with something other than its login file, or keep its login in another
   * folder than the one kb reads -- removed from the renewal's own env so
   * the call can only touch the login file this rule reads.
   */
  renew: { leadSeconds: number; argv(cliPath: string): string[]; envDrop: readonly string[] };
}
