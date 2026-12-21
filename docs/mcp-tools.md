# kb MCP Tools Reference

The one-page contract for kb's two **local stdio** MCP servers, so the wiki-search-first
retrieval flow can confirm the tool set without calling `tools/list`. Both servers run as
single-user stdio subprocesses (`node --import tsx … server.ts`, registered in `.mcp.json`)
using the SDK's high-level `McpServer` + `registerTool` API.

## Conventions

- **`dir`** — every tool that targets a repo takes a `dir` pointing at the consuming repository.
- **Output** — tool results are the operation's JSON, serialized as a single `text` content block.
- **Errors** — handled failures return `{ ok: false, error, message, detail? }` in the content;
  an unexpected throw returns the same `{ ok: false, error: "INTERNAL_ERROR", message }` envelope
  with `isError: true`. No raw `Error: <internal>` strings are leaked.
- **Annotations** — each tool advertises `annotations.readOnlyHint`
  (and `destructiveHint` for dispatch); operator-setup / execution tools also carry
  `_meta["io.kb/audience"] = "operator"` so an agent can tell them from routine agent tools.

## kb-wiki (15 tools)

| Tool | Purpose | Required | Optional | Notes |
|------|---------|----------|----------|-------|
| `bootstrap` | Bootstrap wiki structure in a consuming repo | `dir`, `repo` | `dryRun`, `mcpClient`, `agentInstructions` | operator |
| `sync-contract` | Sync contract templates into a bootstrapped repo | `dir` | `check`, `mcpClient`, `agentInstructions`, `adopt` | operator |
| `init-planning` | Add (or remove with `remove`) the planning layer entry in `wiki/.wiki-contract.json`; run `sync-contract` next | `dir` | `remove` | operator |
| `allocate-id` | Peek/reserve the next id for a prefix (idempotent) | `dir`, `prefix` | `verbose` | read-only |
| `create` | Create a new record from a template | `dir`, `prefix`, `title` | `verbose` | |
| `lint` | Lint records for frontmatter errors | `dir` | `verbose` | read-only |
| `generate` | Generate standard views (catalog, now, inbox, backlog, archive); when the planning layer is active, also the dashboard pages under `wiki/dashboard/generated/` | `dir` | `verbose` | |
| `build-search-index` | Build the wiki search index | `dir` | `verbose` | |
| `search` | Search wiki records and docs | `dir`, `query` | `prefix`, `status`, `verbose` | read-only |
| `import-plan` | Import design/execution artifacts into a PLN bundle | `dir`, `plan`, `design` | `execution`, `sourceTool`, `overwrite` | |
| `validate-plan` | Validate a PLN record and companion bundle | `dir`, `plan` | — | read-only |
| `archive-plan` | Mark a PLN done without moving its bundle | `dir`, `plan` | — | |
| `value-report` | Compute deterministic git+graph metrics for a VAL | `dir` | `since`, `untilRef` | read-only |
| `value-usage` | Own the Claude+Codex JSONL read, price via a vendored LiteLLM table (by model+provider) for a date window | `dir`, `since`, `until` | — | read-only |
| `value-finalize` | Render the deterministic VAL body and frontmatter numerics from frozen `value-report` + `value-usage` JSON and operator-ratified per-row days | `dir`, `report`, `usage`, `ratified` | — | |

## kb-dispatch (12 tools)

v2 only — there is no review/launch token pipeline, no operator config directory, and no agent
registry. `dispatch` gates and runs the full pipeline (admission → clone → jail → worker → delivery →
capture) in one atomic call; it always backgrounds and returns a `watch` command — run that command as
a background Bash call (`run_in_background: true`) to be notified when the run reaches terminal status.
A headless seat (a subagent, or any session whose run ends when it ends its turn, so no background
notification can wake it) runs `watch` in the foreground instead: one Bash call with the longest
timeout the tool allows (600000 ms in Claude Code). It returns at terminal status. On a Bash timeout or
exit 3, the seat runs the same command again; it never waits with `sleep`. The watch's own timeout
defaults to the run's resolved worker limit plus 360s headroom (never a fixed constant), re-read on
every poll — falling back to the built-in 3600s default plus the same 360s headroom (3,960s) before
that limit is recorded (a v1 run, or a v2 run too early for the controller to have written it yet);
while the run stays non-terminal it prints a progress line to stderr every 15 minutes (run id, status,
elapsed time, worker limit, heartbeat age) and exits 3 if its own timeout elapses first — the run keeps
going; re-run the watch.

| Tool | Purpose | Required | Optional | Notes |
|------|---------|----------|----------|-------|
| `check-environment` | Probe host bwrap/container/writability facts, plus the host-local `host.json` config's coverage of the target repo's backends/profiles (stateless — no persisted record) | — | — | |
| `create-handoff` | Create a repo-local HO handoff document. An `implement` handoff is always generated from a slice: pass `wk` + `slice` to read the work item's `## Slices` row (derives `title`, `write_scope`, `read_first`, `objective`, `acceptance`, `validation`; `mode` defaults to `implement`; refuses a missing `## Objective` or unparseable acceptance list, and `work_item` that differs from `wk`). `create-handoff` sets `base_ref` for a slice: the work item's last unmerged delivery, or none for the first slice; it refuses `SLICE_NOT_READY` while a `depends_on` slice is undelivered or that delivery's host validation did not pass. A fix-up is the same call plus `base_ref` and `fixup_context`, and carries the row's write scope; a fix-up is built only on the work item's chain end, and a chain holds at most three fix-ups, a fourth refusing `FIXUP_LIMIT`. Either path also refuses `SLICE_NOT_READY` with `detail.reason` `conflicts_with_head` when the chain end no longer merges with `HEAD`, naming the conflicted paths. `redteam`, `research` and `explore_code` take explicit fields instead. The result's `writeScope` field is the write scope written into the handoff (the slice row's scope, or the given `write_scope`, in order). When that write scope overlaps a source directory this server fingerprinted, the result also carries a top-level `warnings` array naming the overlap, because merging the handoff's delivery will make every kb-dispatch server running from this checkout refuse `SERVER_STALE` until it reconnects | `dir`, `subject`, `allowed_agents`; plus `wk` + `slice` for `implement`, or `title`, `mode`, `acceptance`, `validation` for the other modes | `wk`, `slice`, `status`, `depends_on`, `area`, `initiative`, `work_item`, `write_scope`, `read_first`, `objective`, `constraints`, `expected_output`, `context`, `web`, `credentials`, `data_mounts`, `export_mounts`, `base_ref`, `fixup_context`, `vars`, `verbose` | |
| `status` | Show repo-wide dispatch run status (active + recent terminal runs) | `dir` | — | read-only |
| `cleanup` | Clean up stale dispatch reviews, runs, and tokens | — | `dir`, `maxAgeDays`, `verbose` | destructive |
| `dispatch` | Run the v2 dispatch pipeline (admission → clone → jail → worker → delivery → capture). Always backgrounds; returns a `watch` command. Exactly one of `handoff` and `wk` is given: `wk` writes the handoff from the work item's `## Slices` row first — the table's one row when `slice` is omitted, a direct build in one call — then starts the run the same way; every refusal `create-handoff` gives for that row is given here too (`MISSING_FIELD` on a several-row table with no `slice`, listing the rows), and a refusal after the write removes the handoff file. `handoff` takes no other input than `model`, `backend`, `effort`, `preflight` and `verbose`; any other field given with it (a grant included) is refused `INVALID_HANDOFF`, naming it. `wk` with `fixup_context` is a fix-up of the work item's last unmerged delivery instead of a new slice build: the `base_ref` it repairs is found automatically (the work item's chain end), never passed; a work item with no unmerged delivery is refused `INVALID_HANDOFF`, and `fixup_context` without `wk` is refused `INVALID_HANDOFF` naming both. Every other fix-up refusal `create-handoff` gives (`FIXUP_LIMIT`; `SLICE_NOT_READY`, including `conflicts_with_head` and `two_chain_heads`) is given here too, with the same code. `wk` with `mode: code_review` starts a code review of the work item's own chain end instead: it finds the chain end itself, derives the review handoff `derive-review` would write for it (one call where `derive-review` + `dispatch` takes two today), waits for `derive-review`'s own validation run (bounded by the registered commands' own `timeout_ms`), then starts that run. Its only other inputs are `wk`, `model`, `backend`, `effort`, `preflight` and `verbose`; `slice`, `fixup_context`, `vars` or a grant given with it is refused `INVALID_HANDOFF`, naming every one given; no `wk` is refused `MISSING_FIELD`, naming `wk`; `handoff` given with it is refused `INVALID_HANDOFF`, naming both. A work item with no unmerged delivery is refused `BAD_RECORD`, naming the work item; two chain ends are refused `SLICE_NOT_READY` with `detail.reason` `two_chain_heads`. Refuses `SLICE_NOT_READY` when an implement handoff's base is no longer the end of its work item's chain, `SLICE_NOT_READY` with `detail.reason` `conflicts_with_head` when a handoff's `base_ref` and `work_item` are both set and the base no longer merges with `HEAD`, and `ACTIVE_RUN_EXISTS` while another implement handoff of the same work item is running. A successful result carries `handoffRelativePath`, the handoff this run uses; a call that wrote the handoff (the `wk` form) also carries `writeScope`, the write scope written into it — when that scope overlaps a source directory this server loaded, the result also carries a `warnings` array, the same way `create-handoff`'s does; a `mode: code_review` result instead carries `review: { hostValidation, evidenceRelativePath, kind, range, earlierReviewId?, droppedReadFirst }`, what `derive-review` itself returns besides the handoff identifiers | `dir`; exactly one of `handoff`, `wk` | `slice`, `fixup_context`, `mode`, `model`, `backend`, `effort`, `preflight`, `verbose`, `credentials`, `web`, `runtime_envs`, `data_mounts`, `export_mounts`, `timeout_secs` | operator, destructive; `model`/`backend` optional — resolved by HO mode from `models.json` `use_for` defaults when omitted |
| `derive-review` | Create a `code_review` HO from a delivered `implement` HO. After a finished review it covers only the commits that review did not see (refuses when it already covers the head). Refuses `SLICE_NOT_READY` with `detail.reason` `conflicts_with_head` when the chain end no longer merges with `HEAD`, naming the conflicted paths, and writes no review handoff; checked before `SLICES_UNDELIVERED`, which it also refuses while a slice of the work item has no delivery in the chain. Its result carries `hostValidation` and `evidenceRelativePath`, never the test output. Does not dispatch it — dispatch separately | `dir`, `handoff_id` | — | operator |
| `init-dispatch` | Scaffold `wiki/.dispatch/` config tables (`models.json`, `backends.json`, `profiles.json`) + write-once README, and write the host-local `host.json` config (empty skeleton) when absent | `dir` | — | operator |
| `restamp` | Set an HO's `base_sha` (and `base_wiki_sha`, when declared) to current HEAD — the remediation for a `BASE_DRIFT` refusal. Re-read the declared files first; this does not re-read them | `dir`, `handoff` | — | |
| `commit-record` | Commit one work-item record (`wiki/issues/<wk>.md`) by exact path, in the repository that holds the wiki | `dir`, `wk`, `message` | — | only the `KB_SEAT_WORK_ITEM` id when that variable is set; never pushes |
| `merge-delivery` | Merge the chain's last delivery into the target; gates on test evidence (for the last delivery, and for the merge result when the merge is not a fast-forward) and one judgment per review finding. Refuses `SLICES_UNDELIVERED` while a slice row of the work item has no delivery in the chain; no override clears it. A merge that leaves out a slice row (a closed status) commits the list in its judgments record. After the merge it writes `done` into each slice row the chain delivered and commits it; when a row's status must be written, it refuses `DIRTY_REPO` first while that record has uncommitted edits | `dir`, `handoff_id` | `judgments`, `override_reason`, `override_actor` | operator, destructive; `judgments` is a list of `{ review?, finding, judgment: fix\|dismiss\|defer, reason? }` |
| `abandon-delivery` | Move an unmerged implement delivery branch out of its work item's chain (renamed `dispatch/<id>` → `abandoned/<id>/<sha>`, never deleted). Refuses a merged branch, a branch inside a chain, and any active implement run of the work item. The way out of a `SLICE_NOT_READY` `two_chain_heads` refusal and of a `SLICE_NOT_READY` `conflicts_with_head` refusal (abandon the chain end, one end at a time, then build its slices again from `HEAD`) | `dir`, `handoff_id` | — | |
| `stop-run` | Stop a run's worker, save its work on a salvage branch, and wait up to a minute for the result. Already-terminal runs return `ok` with a note, not an error | `dir`, `run_id` | — | operator, destructive |

## Not applicable (by design)

These are local single-user stdio servers: no HTTP transport, sessions, auth, or multi-tenant
routing. The MCP 2026-07-28 stateless/v2 features target networked fleets and do not apply here.
