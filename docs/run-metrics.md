# Run metrics

Every run that calls a model or an agent, and every pipeline run, records all of these (operator,
2026-12-01). This covers dispatch runs, eval runs and the seat chain. "Capture the metrics" means this
page. A field that does not apply says so in the spec; a value not known is null with its reason, never
0. Values come from the CLI's or provider's own output and code's own clock, never from the agent's
report.

Read this page before you spec, build or run anything that calls a model. A spec that leaves out a row
names the row and the reason.

## The required set

| What | Grain | Where |
|---|---|---|
| Run identity: code-made run id, git commit, config hash, sha256 of each input | run | `run.json`, written atomically at the end |
| Live progress: one timestamped line per step, flushed as written | run | `run.log`; `tail -f` shows progress |
| Route, model, effort, CLI version | model call | run folder, per call |
| Tokens: input, cache read, cache write, output | call, item, run | per call; summed per item and run |
| Cost in USD and its source (rate table or CLI) | call, item, run | same |
| Turns | call, item, run | same |
| Tool calls: name, kind, arguments, error, refused | call | same |
| Wall time | call, item, run | same |
| Outcome per item, with a code from a closed list and its cause | item | the run's ledger |
| Transcripts and session files, copied into the run folder with sha256; a missing one is a failure | call | run folder |
| Wrong items: count and kind (validator codes, judge verdicts), and where they arose | item, run | run report |
| Help requests and unclassified items an agent files, with its reason | item | run report, listed for the developer |
| Traces as OpenTelemetry GenAI spans | call | |

The file names in the "Where" column are the general shape. A dispatch run maps them to its own files
below.

## Also required for a dispatch run

| What | Grain | Where | Source |
|---|---|---|---|
| Wall time per stage: `launch`, `prepare`, `clone`, `jail_build`, `deps_install`, `forwarder_start`, `worker`, `worker_exit`, `delivery`, `capture`, `cleanup`, each with status, start, end and duration | run | metrics store | WK-0245 |
| Worker share against kb overhead and time between runs | run, chain | `metrics-report` | WK-0245 |
| Reasoning tokens | run | response doc, `## Token Detail` | capture.ts |
| Cost reported by the provider and cost estimated from `contract/token-rates.json`, kept apart; provider cost coverage `k/n` | run | response doc; metrics store | capture.ts, WK-0245, WK-0266 |
| Tool calls per tool; permission denials | run | metrics store | WK-0245 |
| The worker's own `duration_ms` and `duration_api_ms` next to code's wall time | run | metrics store | WK-0245 |
| Timed out, with the configured limit, elapsed time and heartbeat age | run | `state.json`; metrics store | dispatch-controller-entry.ts, WK-0245 |
| Refusals: error code and message | refusal | metrics store | WK-0245 |
| Host validation per step: argv, exit code, signal, timed out, duration, output tails, result | run | `validation-evidence.json` | host-validation.ts |
| Merge: handoff, reviewed run, review handoff, finding judgments, merged sha | merge | metrics store | WK-0245 |
| Provider usage per relayed response: provider, generation id, cost, dropped lines, parse errors | response | `provider-usage.jsonl` | tunnel.ts |
| Isolation backend and fingerprint, credentials granted, effort requested, changed files, delivery method | run | response doc frontmatter | capture.ts |
| Context occupancy per agent | call | metrics store | WK-0223 |
| Credentials never in a log, a status tail or a commit; planted-key tests prove it | run | all run files | WK-0326 |

## How dispatch meets the required set

- **Built now:** `state.json` per run (ids, model, status, start, heartbeat, end, outcome, error); the
  response doc with tokens, cost, estimated cost and coverage, and the run's own `started_at`/
  `completed_at` (ISO 8601 UTC, code's own clock, not the agent's report); `worker-output.log`, scrubbed
  as written; `provider-usage.jsonl`; `validation-evidence.json`. `status` gives runtime and heartbeat age.
- **Not built yet:** per-stage timing, tool-call counts, the metrics store with its probes and
  `metrics-report` (WK-0245); OpenTelemetry keys (`gen_ai.usage.*`, planned in WK-0245); a run record with
  a config hash and input hashes.
- **Cost, billed and estimate kept apart:** `cost_usd` is a real billed amount only when one exists —
  today, a Pi run whose forwarder tap saw a cost on every relayed response for the run. Every other run
  writes `cost_usd: null` with one `cost_usd_reason` from a closed list: `no_usage` (no worker usage ever
  reached capture), `seat_billing` (the backend bills a subscription seat, any family), `incomplete_coverage`
  (Pi: some but not all of the run's relayed responses carried a cost), `not_reported` (every other case,
  including Codex and Claude always, since neither CLI reports a bill). `est_cost_usd` is always token counts
  times the one vendored rate table, for every family and both billing kinds, and never copies a billed
  figure even when one exists; the response doc's `rate_table` row names that table's own capture date, or
  reports it unreadable. The table's own limits: a Codex run prices at the table's base cache-write rate,
  since the stream names no tier; a long-context pricing tier that applies per request is never applied; and
  the jailed Claude worker cannot start subagents, so its usage covers only its own calls. A sum of billed
  amounts over several runs states how many of them had a known amount (`k/n`) and is never presented as the
  bill for all of them; a sum of estimates names the runs whose own estimate was unavailable.
- **The rate table itself:** `contract/token-rates.json` is the one table every `est_cost_usd` prices
  from. It is regenerated whole, never hand-edited, by `scripts/refresh-token-rates.mjs` from LiteLLM's
  `model_prices_and_context_window.json` at one named upstream commit. Its stamp (`_source`,
  `_upstream_commit`, `_upstream_sha256`, `_captured`, `_model_count`, `_notes`) names that commit, the
  sha256 of the bytes the script read, the capture date, the row count, and — in `_notes` — any
  registry-named key whose loss the refresh accepted (`--accept-lost`). A kb developer refreshes it with
  `node scripts/refresh-token-rates.mjs --commit <sha>` (add `--from <path>` to convert a local copy
  instead of fetching, `--accept-lost <key>` to accept a named, listed loss, or `--check` to report what
  would change without writing). A consuming repo gets a newer table only by pulling a newer kb; no
  dispatch run ever makes a network call for pricing.
- **Known conflict, transcripts:** `.agent-runs/` is runtime state, and `cleanup` deletes run folders
  after 7 days. A transcript that must last is copied with its sha256 to a durable data folder outside the
  repository. WK-0291 rules on one data home for metrics and run files.
- **Live captures by hand:** rows go to SRC-0048 (dispatch runs and chains) and SRC-0021 (seat chain),
  with the capture date, the machine and the kb commit. `n/r` means not recorded; a gap is never an
  estimate. A row from a machine where code did not read the logs is marked self-reported.
- **Seat-chain window bracket (kb dev machines only, never shipped):** on the operator's own machines, a
  seat-chain row may carry the operator's five-hour-window usage, read from
  `.agent-runs/context/statusline-last.json` before launch and after completion, when no other session
  shared the window. A shared window is `n/r` with the reason; the limiter weights cache reads below
  fresh output, so a tokens-to-percentage ratio holds only for a similar workload mix. This reads the
  operator's private plan data: it is not part of any shipped or consuming-repo surface, and no spec may
  require it. The shipped form of agent context awareness is undecided (WK-0223).
