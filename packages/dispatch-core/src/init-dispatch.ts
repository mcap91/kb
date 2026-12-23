/**
 * `init-dispatch` — scaffold `wiki/.dispatch/`. Creates the repo-local
 * `wiki/.dispatch/` dir, blank `models.json`/`backends.json`/
 * `profiles.json` tables, and a `README.md` — every file, including the
 * README, is written only if absent and never touched again on a re-run.
 * Does NOT stamp AGENTS.md or `.mcp.json` — those are already wiki-core
 * bootstrap/sync-contract jobs that cover kb-dispatch.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { getHostConfigPath } from './host-config.js';

export interface InitDispatchOpts {
  dir: string;
  force?: boolean;
}

export interface InitDispatchResult {
  created: string[];
  updated: string[];
  /** The host-local `host.json` write-once result. Dispatch does not read it yet. */
  hostConfig: { path: string; created: boolean };
}

const BLANK_MODELS = '{}';
const BLANK_BACKENDS = '{}';
const BLANK_PROFILES = JSON.stringify({ schema_version: 1 }, null, 2);

// README content — write-once: written only if absent, never edited again on
// a re-run.
const README_CONTENT = `# wiki/.dispatch/ — Dispatch Configuration

This directory holds the repo-local dispatch configuration tables. Edit the JSON files
to configure models and backends for your repository.

## Files

| File | Purpose | Blank default |
|------|---------|---------------|
| \`models.json\` | Model slug → available backends + provider model_id | \`{}\` |
| \`backends.json\` | Backend name → family, base_url, api_key_env | \`{}\` |
| \`profiles.json\` | Credential profiles (schema_version 1, inject variable names + optional endpoints; an endpoint is \`host\` or \`host:port\`, port 443 when none is named) | \`{"schema_version": 1}\` |
| \`validation.json\` | Optional, not scaffolded: commands the host runs against a delivery before review (docs/dispatch-protocol.md "Host Validation Evidence") | \`absent = no command; merge-delivery refuses NO_VALIDATION_REGISTRY unless an operator overrides\` |
| \`limits.json\` | Optional, not scaffolded: the operator cap on a handoff's \`worker_timeout_seconds\`, plus an optional repo default, plus an optional cap on a work item's fix-up chain, plus an optional cap on how many times a slice may resume, plus an optional wall-clock limit for one delivery step, plus an optional cap on how many conflict resolutions a chain may hold | absent = 3600s cap, no repo default, three-fix-up chain cap, three-resume cap, 900s delivery-step limit, three-resolution chain cap |
| \`reading.json\` | Optional, not scaffolded: the repository's standing reading-list docs per handoff kind and per seat, plus a menu of optional docs a planner/orchestrator may pick from (docs/dispatch-protocol.md "Reading lists") | absent = no standing docs, no menu |

Secrets paths and backend reachability live outside this directory, in the host-local host config —
see "Host config" below. None of \`models.json\`/\`backends.json\`/\`profiles.json\`/\`limits.json\`/\`reading.json\`
may carry a path: every loader refuses the first string value anywhere in the file that looks like a
host path (except under a \`base_url\` key); \`validation.json\` is not covered by this rule.

## Example models.json

\`\`\`json
{
  "deepseek": {
    "available_on": ["openrouter"],
    "model_id": "deepseek/deepseek-v4-flash-0731",
    "notes": "DeepSeek V4 Flash via OpenRouter"
  }
}
\`\`\`

## Example backends.json

Every entry needs a \`family\` (\`"pi"\` | \`"codex"\` | \`"claude"\`) naming which adapter
handles it. Set \`api_key_env\` to the env var name an API key is injected under, or leave it
\`null\` to use the CLI's own authentication (subscription seat, SSO). The file holding that key's
value is never named here — it lives in the host config (see "Host config" below), keyed by this
same backend name.
\`base_url\` may be \`null\` too — for a SaaS backend the CLI reaches on its own (the
common case for codex/claude); set it only to point at a custom endpoint (Azure
OpenAI, a proxy, a local Ollama/vLLM server).

\`\`\`json
{
  "openrouter": {
    "family": "pi",
    "base_url": "https://openrouter.ai/api/v1",
    "api_key_env": "OPENROUTER_API_KEY",
    "rate_key_prefix": "openrouter/",
    "request_params": {
      "provider": { "only": ["DeepInfra"], "data_collection": "deny" }
    }
  },
  "ollama": {
    "family": "pi",
    "base_url": "http://localhost:11434/v1",
    "api_key_env": null
  }
}
\`\`\`

## Host config

Every backend \`openrouter\`/\`ollama\` above dispatches to must also be listed in the host-local
host config (\`host.json\`, outside this repo — one file per host, shared by every repo that host
dispatches), naming where each key's value lives, or \`null\` when the backend needs no key:

\`\`\`json
{
  "schema_version": 1,
  "backends": {
    "openrouter": { "secrets_file": "~/.secrets/dispatch.env" },
    "ollama": { "secrets_file": null }
  },
  "profiles": {
    "hf": { "HF_TOKEN": "~/.secrets/hf-token.env" },
    "aws": {
      "AWS_ACCESS_KEY_ID": "~/.secrets/aws.env",
      "AWS_SECRET_ACCESS_KEY": "~/.secrets/aws.env",
      "AWS_DEFAULT_REGION": "~/.secrets/aws.env"
    }
  }
}
\`\`\`

A backend absent from \`host.json\` is not reachable from this host, even one that needs no key —
list every backend this repo dispatches to. \`check-environment\` reports this file's path and every
backend/profile this repo's tables use that it does not yet cover.

## rate_key_prefix (optional)

An optional string on a backend entry. The vendored
\`contract/token-rates.json\` rate table is keyed by LiteLLM canonical id, which for
OpenRouter is \`openrouter/<model_id>\`, not the bare \`model_id\`. The \`est_cost_usd\`
rate-table lookup key is exactly \`rate_key_prefix + model_id\` — there is no fallback
to the bare model id and no pattern or alias matching. A backend without
\`rate_key_prefix\` behaves exactly as before (empty-string default).

A lookup miss (no row at that exact key) renders \`est_cost_usd: unavailable\`, same as
today. The exact key looked up is always shown as the response doc's \`## Token
Detail\` \`rate_key\` row, so a misconfigured prefix is visible rather than silently
wrong.

Example: a backend with \`"rate_key_prefix": "openrouter/"\` running
\`deepseek/deepseek-v4.1-flash\` looks up \`openrouter/deepseek/deepseek-v4.1-flash\` in
the rate table, and the response doc shows \`| rate_key | openrouter/deepseek/deepseek-v4.1-flash |\`.

For the claude family, the id in that lookup is not the configured \`model_id\` -- a Claude CLI
alias such as \`sonnet\` has no rate-table row of its own. It is the model the CLI reports it
actually ran, read from its result line's own usage breakdown. When the CLI reports no model, the
configured \`model_id\` is used; when it reports more than one, the estimate reads
\`unavailable (several_models)\` and the \`rate_key\` row shows no key at all.

## request_params (optional)

An opaque \`Record<string, unknown>\` object on any backend entry. Its contents are passed
through verbatim into the API request body via Pi's \`samplingParams\` mechanism — kb
validates that it is an object but never inspects the contents. The backend's own API
validates the fields.

Use \`request_params\` for backend-specific features (provider pinning, data policies,
routing preferences) without writing backend-specific code in kb. To add a new backend's
extra fields: edit the JSON, no code change needed.

**OpenRouter** — provider pinning + data policy via \`request_params\`:
\`\`\`json
{
  "request_params": {
    "provider": { "only": ["DeepInfra"], "data_collection": "deny" }
  }
}
\`\`\`

**HuggingFace** — no \`request_params\` needed. Provider selection is in \`model_id\`
(e.g. \`"Qwen/Qwen2.5-Coder-32B-Instruct:nscale"\` in models.json).

**vLLM / Ollama** — no \`request_params\` needed. They ARE the provider.

**Naming hazard:** OpenRouter's \`provider.only\` and \`provider.order\` values are
inference provider names (DeepInfra, Fireworks, Relace), NOT model vendor names
(DeepSeek). A misconfigured \`"only": ["DeepSeek"]\` will 404 every request because
DeepSeek is the model vendor, not an inference provider for that model.

## limits.json (optional, not scaffolded)

A handoff may declare \`worker_timeout_seconds\` to override the pipeline's worker watchdog. The effective
bound resolves in three steps, in order: the handoff's own \`worker_timeout_seconds\`; else \`wiki/.dispatch/limits.json\`'s
\`default_worker_timeout_seconds\`; else the pipeline's built-in 3600s default. The operator caps how
high a handoff's override may go with the same file's \`max_worker_timeout_seconds\`:

\`\`\`json
{
  "schema_version": 1,
  "max_worker_timeout_seconds": 7200,
  "default_worker_timeout_seconds": 3600
}
\`\`\`

\`default_worker_timeout_seconds\` is optional and may not exceed \`max_worker_timeout_seconds\` in the same
file — a default above the cap refuses at config load, naming both keys and both values, and that
refusal blocks every dispatch in the repo, not only a handoff that declares \`worker_timeout_seconds\`. Absent
file means a cap of 3600s and no repo default — a handoff's \`worker_timeout_seconds\` above the cap is refused
at admission (\`WORKER_TIMEOUT_EXCEEDS_CAP\`), never clamped. Raise the cap, or set a repo default, by
creating this file (or editing it) and re-dispatching; this file is operator-owned config, never
written by \`init-dispatch\` or by a worker. A derived review HO carries no \`worker_timeout_seconds\` of its
own, so it takes the repo default (or the built-in default) like any other handoff that omits it.

The same file also caps how many fix-ups a work item's unmerged chain may hold, with its own key,
\`max_fixups_per_chain\`; \`max_worker_timeout_seconds\` stays required whenever the file exists, so this
key is set alongside it, not alone:

\`\`\`json
{
  "schema_version": 1,
  "max_worker_timeout_seconds": 7200,
  "max_fixups_per_chain": 5
}
\`\`\`

A fix-up call that would add one past the limit is refused (\`FIXUP_LIMIT\`), naming each fix-up
already in the chain and the limit in force. Absent file, or the key absent, the limit is 3, as
today. A value that is not a positive integer — zero, negative, a fraction, or a string — refuses at
config load, naming the file and the key.

The same file also caps how many times, in a row, a slice or a fix-up may resume from its own kept
work before a further resume refuses, with its own key, \`max_resumes_per_slice\`; \`max_worker_timeout_seconds\`
stays required whenever the file exists, so this key too is set alongside it, not alone:

\`\`\`json
{
  "schema_version": 1,
  "max_worker_timeout_seconds": 7200,
  "max_resumes_per_slice": 5
}
\`\`\`

A dispatch that would resume a slice or fix-up whose branch already ends in more \`unfinished:\` commits
of that same slice and kind than the limit is refused (\`SLICE_NOT_READY\`, \`detail.reason\`
\`resume_limit\`), naming the count and the limit in force. Absent file, or the key absent, the limit is
3 (\`MAX_RESUMES_PER_SLICE\`, work-item-chain.ts). A value that is not a positive integer refuses at
config load, naming the file and the key, the same way \`max_fixups_per_chain\` does. The way out of a
stuck resume is \`abandon-delivery\` (\`work_item\`): it drops only the unfinished tail, leaving the
work item's delivered slices in place.

The same file also caps the wall-clock limit for one delivery step (the stage step, the quarantine
diff, a land, and a kept-work land's own stage and land), with its own key,
\`delivery_step_timeout_seconds\`; \`max_worker_timeout_seconds\` stays required whenever the file exists,
so this key too is set alongside it, not alone:

\`\`\`json
{
  "schema_version": 1,
  "max_worker_timeout_seconds": 7200,
  "delivery_step_timeout_seconds": 1800
}
\`\`\`

A delivery step the limit stops fails closed, naming the step and the limit in force (for example
\`Stage step timed out after 1800 s.\`). Absent file, or the key absent, the limit is 900 s
(\`DELIVERY_STEP_TIMEOUT_SECONDS\`, delivery.ts). A value that is not a positive integer refuses at
config load, naming the file and the key, the same way \`max_fixups_per_chain\` does.

The same file also caps how many conflict resolutions one work item's unmerged chain may hold, with
its own key, \`max_conflict_resolutions_per_chain\`; \`max_worker_timeout_seconds\` stays required
whenever the file exists, so this key too is set alongside it, not alone:

\`\`\`json
{
  "schema_version": 1,
  "max_worker_timeout_seconds": 7200,
  "max_conflict_resolutions_per_chain": 5
}
\`\`\`

A \`resolve_conflicts\` call that would add one past the limit is refused (\`SLICE_NOT_READY\`,
\`detail.reason\` \`resolution_limit\`), naming the resolutions already on the chain and the limit in
force. Absent file, or the key absent, the limit is 3 (\`MAX_CONFLICT_RESOLUTIONS_PER_CHAIN\`,
work-item-chain.ts). A value that is not a positive integer refuses at config load, naming the file and
the key, the same way \`max_fixups_per_chain\` does. Resolutions never count toward
\`max_fixups_per_chain\`, and fix-ups never count toward this limit. The next step past the limit is the
operator's ruling — report to them.

## reading.json (optional, not scaffolded)

An optional \`standing\` table (handoff kind or seat kind -> repo-relative doc paths) and an optional
\`menu\` (docs a planner or orchestrator may pick into a work item's \`docs\` field). Every handoff
\`dispatch\` writes carries kb's default standing doc, this file's \`standing\` entries for its kind,
and the work item's \`docs\` entries; the read-only \`reading-list\` tool/command gives a seat the
same list, by \`kind\` (see docs/dispatch-protocol.md "Reading lists"):

\`\`\`json
{
  "schema_version": 1,
  "standing": {
    "implement": ["docs/style-guide.md"],
    "orchestrator": ["docs/style-guide.md"]
  },
  "menu": [
    { "path": "docs/migration-notes.md", "use_when": "the slice touches a field this repo is migrating" }
  ]
}
\`\`\`

Absent file, an empty \`standing\` and an empty \`menu\` are all valid and add nothing.

## Provenance (provider-usage.jsonl)

kb opportunistically records which inference provider served each run, and (for OpenRouter)
what it billed. The forwarder taps every relayed response — no configuration needed — and
writes one JSON line per response to the run dir's \`provider-usage.jsonl\` (this replaced the
older per-run provenance file, which no longer exists). Each line carries \`status\`,
\`content_type\`, \`generation_id\`, \`providers\` (distinct, first-seen order, read from every data
chunk — not just the first), \`header_provider\` (the \`x-inference-provider\` response header, kept
for the HuggingFace path below), \`cost\` (the \`usage.cost\` figure from the last data line that
carries it, or \`null\`), \`cost_details\`, \`ended\` (\`true\` only on a normal stream end), and
\`dropped_lines\`/\`parse_errors\` (never thrown, always counted).

- OpenRouter: body \`"provider"\` field (always present, even on streams that open with
  \`: OPENROUTER PROCESSING\` keepalive comments before the first data line)
- HuggingFace: \`x-inference-provider\` response header (always present)
- Local backends: \`"unknown"\` (no routing)

The pipeline derives two response-doc facts from this file, never from Pi's own reported cost:

- \`inference_provider\` (frontmatter) — the distinct providers across the run's 2xx records,
  first-seen order, joined with \`", "\`; \`"unknown"\` when no record carries either a body or
  header provider.
- \`cost_usd\` (frontmatter) and the \`## Token Detail\` table's additive \`provider_cost_coverage\`
  row (\`k/n\` 2xx responses that carried a cost; shown as \`k/n ($X billed)\` when \`0 < k < n\`) — a run
  is billed as \`cost_usd\` only when EVERY 2xx response carried a cost; otherwise \`cost_usd\` is
  \`null\` (\`incomplete_coverage\` when some but not all of the run's 2xx responses carried a
  cost, \`not_reported\` when none did), and \`est_cost_usd\` is always the rate-table estimate
  (see \`rate_key_prefix\` above), with the known partial dollars still visible in
  \`provider_cost_coverage\`.

\`## Token Detail\` also carries the \`rate_key\` row (the exact rate-table key looked up, from
\`rate_key_prefix\` above) alongside \`provider_cost_coverage\`.

## Example profiles.json

\`inject\` names the variables this profile injects — never a path; each variable's file lives in
the host config (see "Host config" above), keyed by this same profile name.

\`\`\`json
{
  "schema_version": 1,
  "hf": {
    "inject": ["HF_TOKEN"]
  },
  "aws": {
    "inject": ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION"],
    "endpoints": ["*.amazonaws.com", "*.aws.amazon.com"]
  }
}
\`\`\`

## SaaS backends (codex/claude)

SaaS backends work under \`web:false\` — each family has a built-in vendor domain
allowlist: every vendor host is a host-and-port entry too, granted port 443 when none is named, exactly like a profile endpoint.
Setting \`web: true\` on a handoff is NOT needed to make codex or claude function; use
it only when the worker itself needs to fetch external resources (research mode,
dataset downloads, etc.). \`web: true\` reaches the public internet plus the granted endpoints of the run, never a loopback, private, link-local (cloud metadata), shared, unspecified or multicast address.
`;

export async function initDispatch(opts: InitDispatchOpts): Promise<DispatchResult<InitDispatchResult>> {
  const configDir = join(opts.dir, 'wiki', '.dispatch');
  const created: string[] = [];
  const updated: string[] = [];

  try {
    await mkdir(configDir, { recursive: true });
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to create wiki/.dispatch/: ${(err as Error).message}`, err);
  }

  // Write blank JSON tables (only if absent — never overwrite user content)
  for (const [filename, content] of [
    ['models.json', BLANK_MODELS],
    ['backends.json', BLANK_BACKENDS],
    ['profiles.json', BLANK_PROFILES],
  ] as const) {
    const filePath = join(configDir, filename);
    try {
      await readFile(filePath, 'utf8');
      // File exists — skip
    } catch {
      await writeFile(filePath, content, 'utf8');
      created.push(filename);
    }
  }

  // Write README.md (write-once — same skip rule as the JSON tables above)
  const readmePath = join(configDir, 'README.md');
  try {
    await readFile(readmePath, 'utf8');
    // File exists — skip, never edited again
  } catch {
    await writeFile(readmePath, README_CONTENT, 'utf8');
    created.push('README.md');
  }

  // Write the host-local host.json skeleton, once. Dispatch
  // does not read it yet. An existing file, valid or not, is never read,
  // rewritten or touched -- `wx` refuses to clobber it.
  const hostConfigPathResult = getHostConfigPath();
  if (!hostConfigPathResult.ok) {
    return fail(
      'FILE_WRITE_ERROR',
      `Failed to resolve the host config path: ${hostConfigPathResult.message}`,
      hostConfigPathResult,
    );
  }
  const hostConfigPath = hostConfigPathResult.data;

  try {
    await mkdir(dirname(hostConfigPath), { recursive: true });
  } catch (err) {
    return fail(
      'FILE_WRITE_ERROR',
      `Failed to create the config directory for ${hostConfigPath}: ${(err as Error).message}`,
      err,
    );
  }

  let hostConfigCreated = true;
  try {
    await writeFile(
      hostConfigPath,
      `${JSON.stringify({ schema_version: 1, backends: {}, profiles: {} }, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx' },
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      hostConfigCreated = false;
    } else {
      return fail(
        'FILE_WRITE_ERROR',
        `Failed to write host config at ${hostConfigPath}: ${(err as Error).message}`,
        err,
      );
    }
  }

  return ok({ created, updated, hostConfig: { path: hostConfigPath, created: hostConfigCreated } });
}
