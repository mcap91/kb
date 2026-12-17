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
 * Margin (seconds) added on top of the worker's own timeout when deciding
 * whether a login will outlast a run. Covers two things that eat into the
 * login's remaining life before the worker even gets to use it: each
 * client (claude, codex) starts renewing its own login about five minutes
 * before it ends, and a host session that renews in that window revokes
 * the worker's read-only copy; and about five minutes of clone and setup
 * happen before the worker starts.
 */
export const LOGIN_END_MARGIN_SECS = 600;

/**
 * One family's login-file rule: how to read its end time out of the
 * parsed file, how to build the jail's copy of it (with its renewal
 * credential removed/replaced), and how a refusal names it. Each
 * family-owning adapter exports exactly one value of this type
 * (`CLAUDE_LOGIN_RULE` in `adapters/claude.ts`, `CODEX_LOGIN_RULE` in
 * `adapters/codex.ts`) -- this module declares the shape only and never
 * names a family itself.
 */
export interface LoginFileRule {
  /** How a refusal names it: 'claude login', 'codex login'. */
  subject: string;
  /** How a refusal names the file: '~/.claude/.credentials.json', '~/.codex/auth.json'. */
  fileDisplay: string;
  /** The login's end time in ms since epoch, or `null` when the parsed value carries no usable end time. Pure, never throws. */
  endMs(parsed: unknown): number | null;
  /** A copy of the parsed value with its renewal credential removed/replaced. Pure, never throws, never mutates its argument. */
  jailCopy(parsed: unknown): unknown;
  /** The second next step of a refusal (the renewal instruction). */
  renewStep: string;
}

/**
 * Refuse a run whose login ends before the run can finish. Pure/sync, like
 * the rest of this module: takes the file's already-read bytes, never
 * reads the file itself, and the family's `rule` for reading its end time
 * and naming a refusal. Bytes that are not JSON, or whose parsed value
 * carries no usable end time per `rule.endMs`, are `ok(null)` here -- a
 * parse failure is refused later by `buildSecretValueList`, and a file
 * with no usable end time has nothing to check.
 */
export function checkLoginLifetime(opts: {
  bytes: string;
  nowMs: number;
  workerLimitSecs: number;
  limitSource: string;
  rule: LoginFileRule;
}): DispatchResult<null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(opts.bytes);
  } catch {
    return ok(null);
  }

  const expiresAt = opts.rule.endMs(parsed);
  if (expiresAt === null) {
    return ok(null);
  }
  const expiresAtDate = new Date(expiresAt);

  const neededUntilMs = opts.nowMs + (opts.workerLimitSecs + LOGIN_END_MARGIN_SECS) * 1000;
  if (expiresAt >= neededUntilMs) {
    return ok(null);
  }

  const fitSecs = Math.floor((expiresAt - opts.nowMs) / 1000) - LOGIN_END_MARGIN_SECS;
  const neededUntilDate = new Date(neededUntilMs);
  const nextStep =
    fitSecs >= 60
      ? `set timeout_secs on the handoff to at most ${fitSecs}, or ${opts.rule.renewStep}`
      : opts.rule.renewStep;

  return fail(
    'CREDENTIAL_EXPIRES_DURING_RUN',
    `The ${opts.rule.subject} in ${opts.rule.fileDisplay} ends at ${expiresAtDate.toISOString()}, before this run ` +
      `could finish: it needs the login until ${neededUntilDate.toISOString()} (worker limit ${opts.workerLimitSecs}s ` +
      `from ${opts.limitSource}, plus a ${LOGIN_END_MARGIN_SECS}s margin). A login that ends during a run stops ` +
      `the worker with a 401. Next step: ${nextStep}`,
    {
      expires_at: expiresAtDate.toISOString(),
      needed_until: neededUntilDate.toISOString(),
      worker_limit_secs: opts.workerLimitSecs,
      margin_secs: LOGIN_END_MARGIN_SECS,
      fit_timeout_secs: fitSecs,
    },
  );
}
