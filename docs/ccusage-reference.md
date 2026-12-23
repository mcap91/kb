# ccusage / usage-scraping — verified empirical reference

> **Verified 2026-07-10 against ccusage `20.0.17` on the operator's Windows machine.**
> Supplements spec §2.3 (which describes the *raw log* mechanism) with the actual
> **ccusage CLI output shapes** and the codex raw-log details the `value-usage` tool
> depends on. The originally-assumed shapes in the code/tests were wrong; these are real.
> Captured so the dual-cost-field work and future maintenance need not re-derive them.

## 1. Version & command forms

- Real version is **`20.0.17`** (the earlier pin `0.8.0` never existed). Pin it; never `@latest`.
- ccusage v20 is a **unified multi-agent** tool. Top-level `ccusage daily` auto-detects all
  agents (claude, codex, opencode, …); `--by-agent` adds per-agent rows. But the unified `daily`
  has **no `--instances`/project dimension**, so it can't repo-scope. Use the **per-tool
  subcommands** instead:
  - Claude family: `ccusage claude daily --json --instances --since <s> --until <u>`
  - Codex: `ccusage codex daily --json …` and `ccusage codex session --json …`
- Dates accept `YYYY-MM-DD` (dashed) **or** `YYYYMMDD`. `value-report` emits `YYYY-MM-DD`; pass through.
- `ccusage claude daily` flags: `-i/--instances` (per project/instance), `-p/--project <name>`,
  `-b/--breakdown`. `--instances` already includes `modelBreakdowns` per day entry.

## 2. `ccusage claude daily --json --instances` — repo-attributable ✅

Covers the **whole Claude family**: subscription Claude, local Ollama/OSS, and OpenRouter all
run *through* Claude Code, so they share `~/.claude` logs and appear here, identified by model
string. Shape:

```json
{
  "projects": {
    "C--Users-mcap9-projects-kb": [                     // KEY = encoded cwd (: \ / -> -)
      {
        "date": "2026-07-10",
        "project": "C--Users-mcap9-projects-kb",
        "inputTokens": 76631,
        "outputTokens": 849148,
        "cacheCreationTokens": 2134373,
        "cacheReadTokens": 63418935,
        "totalCost": 86.57,                             // ccusage LiteLLM-priced
        "totalTokens": 66479,
        "modelsUsed": ["claude-opus-4-8", "claude-fable-5", "claude-sonnet-4-6"],
        "modelBreakdowns": [
          { "modelName": "claude-opus-4-8", "inputTokens": 58905, "outputTokens": 602823,
            "cacheCreationTokens": 1515992, "cacheReadTokens": 47299863, "cost": 46.36 }
        ]
      }
    ]
  },
  "totals": { "cacheCreationTokens": …, "cacheReadTokens": …, "inputTokens": …,
              "outputTokens": …, "totalCost": …, "totalTokens": … }
}
```

- **camelCase** fields (not the snake_case the old code assumed).
- Project **key = `encodeCwd(dir)`** = replace `:` `\` `/` with `-`. `encodeCwd` is idempotent on
  an already-encoded key, so matching `encodeCwd(key) === encodeCwd(targetDir)` works.
- Per-model rows live in `modelBreakdowns[]` with `cost` (not `cost_usd`).
- **Arm by model string:** `claude-*` → subscription; slash-namespaced (`z-ai/glm-5.2`) →
  openrouter; `name:tag` (`qwen3-coder:30b`) → local; else unknown. (OSS/OR appear here because
  they run through Claude Code arms — the operator's `model-usage` skill confirms ccusage
  surfaces those model names.)

## 3. `ccusage codex daily --json` — NOT repo-attributable ✗

```json
{
  "daily": [
    { "date": "2026-07-01", "costUSD": 1.33, "inputTokens": 89709, "outputTokens": 15142,
      "cacheCreationTokens": 0, "cacheReadTokens": 861952, "reasoningOutputTokens": 8603,
      "totalTokens": 966803, "models": { "gpt-5.5": { … } } }
  ],
  "totals": { "cacheCreationTokens", "cacheReadTokens", "costUSD", "inputTokens",
              "outputTokens", "reasoningOutputTokens", "totalTokens" }
}
```

- Note `costUSD` (not `totalCost`), `reasoningOutputTokens`, `models` is a **dict** keyed by model.
- **No project/cwd dimension** — cannot repo-scope. This is why codex is scraped from raw logs (§5).

## 4. `ccusage codex session --json` — the $ source for the sessionId join (task 1)

```json
{
  "sessions": [
    { "sessionId": "2026/07/10/rollout-2026-07-10T11-38-27-019f4d52-ebe1-7381-b007-7445c17cfc72",
      "sessionFile": "rollout-2026-07-10T11-38-27-019f4d52-ebe1-7381-b007-7445c17cfc72",
      "directory": "2026/07/10",                        // the DATE folder, NOT cwd — useless for repo scope
      "costUSD": 1.921991,                               // ccusage LiteLLM-priced — the codex $ est
      "inputTokens": 128393, "outputTokens": 15971,
      "cacheCreationTokens": 0, "cacheReadTokens": 1601792,
      "reasoningOutputTokens": 9597, "totalTokens": 1746156,
      "lastActivity": "2026-07-10T18:44:58.492Z",
      "models": { "gpt-5.5": { … } } }
  ],
  "totals": { … }
}
```

- `directory` is the **date** folder, not the working dir — so `session` also can't repo-scope on
  its own. But it carries `sessionId` + `costUSD`.
- **JOIN KEY, VERIFIED against a live run (2026-07-10):** `sessionId` is **NOT** the bare UUID —
  it is the relative session path without extension (`<Y>/<M>/<D>/rollout-<ISO>-<uuid>`), and
  `sessionFile` is the extensionless basename. The bare session UUID
  (= raw `session_meta.payload.id` = the rollout filename tail) is the **tail** of both. The
  implemented join therefore normalizes BOTH sides to the trailing UUID
  (`extractSessionUuid` in value-usage.ts) before matching — exact-string join on `sessionId`
  can never hit. Verified end-to-end: repo-matched codex session priced at `costUSD: 1.921991`.

## 5. Raw codex logs — `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ISO>-<uuid>.jsonl`

The only place codex records **cwd**, so the only way to repo-attribute codex tokens. JSONL lines:

- `type: "session_meta"` → `payload.{ id (session UUID), cwd, cli_version, model_provider }`.
- `type: "turn_context"` → `payload.{ turn_id, cwd, model }` (e.g. `model: "gpt-5.5"`). Take the
  last `model` seen.
- `type: "event_msg"`, `payload.type: "token_count"` → `payload.info.total_token_usage` =
  `{ input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens }`.
  **Cumulative** — take the **last** token_count event for the session total.
- Other line types (function_call, message, reasoning, agent_message, …) are ignored.

**Token reconciliation (verified against `ccusage codex session`):** raw `input_tokens`
**includes** cached. Normalize to the Claude-family shape:
- non-cached input = `input_tokens − cached_input_tokens`  (= ccusage `inputTokens`)
- `cache_read_tokens` = `cached_input_tokens`  (= ccusage `cacheReadTokens`); cache_write = 0
- `output_tokens` = `output_tokens`  (reasoning is a **subset** already in output; `total =
  input + output`)
- Example (one session): 1,730,185 − 1,601,792 = 128,393 ✓; total 1,746,156 ✓.

**Repo attribution:** match `session_meta.cwd` (or `turn_context.cwd`) to the target repo by
**cwd prefix** (`resolve(cwd) === resolve(dir)` or `startsWith(dir + sep)`; lowercase on win32).
Interactive codex launches at the **repo root**; kb dispatch runs at
`…/kb/.agent-runs/runs/HO-xxxx/RUN-…/agent-visible` — a subdir **under** the repo. Both match.
Evidence: scanning all 164 local codex sessions, kb had 3 interactive (repo root, 24.6M tok) +
dispatch runs under the repo.

## 6. Windows exec (the real Windows bug)

`execFileSync('npx.cmd', args)` throws **`EINVAL`** — Node's CVE-2024-27980 fix bars `.cmd`/`.bat`
via execFile without a shell (this was the failure, NOT the assumed `ENOENT`). `shell: true` works
but emits DEP0190 and concatenates args. Fix used: on win32 run
`execFileSync('cmd.exe', ['/c', 'npx', '-y', ...ccArgs])` — `cmd.exe` is a real `.exe`, args pass
as argv (no shell concatenation, no injection surface). POSIX: `execFileSync('npx', ['-y', …])`.

## 7. Dollars — OpenRouter (from the operator's `model-usage` skill)

- `GET https://openrouter.ai/api/v1/credits` with the **inference** key (Bearer) →
  `{ total_credits, total_usage }`. Remaining = credits − usage.
- Per-model `$` needs `GET /api/v1/activity` + a **provisioning** key; the inference key gets 403.
  Not set here → degrade to the credits total + a ccusage-priced split (label approx).
- Key from `~/.claude/arms/secrets.env` (`OPENROUTER_API_KEY=…`), read in-process. **Never log it.**

## 8. Cost model (operator decision, 2026-07-10) — drives the dual-field task

Two fields, dollars-first (operator: "dollars are more interpretable than tokens"):
- **`cost_usd`** — real/marginal out-of-pocket: OpenRouter → authoritative API `$`; local → `$0`;
  subscription (incl. codex-on-subscription) → `$0` (flat fee, no marginal charge).
- **`cost_usd_est`** — ccusage LiteLLM **at-API-rates** estimate, populated for **every** arm incl.
  subscription + codex (e.g. kb 2026-07-10 ≈ $86.57 claude + ~$1.9 codex). This is the interpretable
  "what it would've metered" figure. value-usage currently **discards** the ccusage estimate for
  subscription — stop doing that; carry it into `cost_usd_est`.
- **Enterprise subscriptions:** ccusage reads the same `~/.claude` logs, so `cost_usd_est` works
  identically; `cost_usd` stays $0 (flat/seat plan). Open risk: Bedrock/Vertex/gateway-routed
  Claude may not land in `~/.claude` or be priced by ccusage's LiteLLM snapshot — verify → likely
  a follow-up WK.
