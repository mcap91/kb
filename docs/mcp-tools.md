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
- **Stale server** — each server fingerprints the kb source trees it loaded when its client
  session connected and checks them again before every tool call; kb-wiki fingerprints
  `packages/wiki-mcp/src` and `packages/wiki-core/src`, and while they differ from disk, or a
  file in them cannot be read, every kb-wiki tool returns
  `{ ok: false, error: "SERVER_STALE", message }` without running; kb-dispatch does the same
  over its own trees, except `status` and `stop-run` (see `dispatch-protocol.md`); any change
  counts, a merge or an uncommitted edit in the kb checkout; the fix is to reconnect the server
  (`/mcp` in Claude Code) or restart the session; until then the kb CLI, run from the kb
  checkout, runs the code on disk.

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

## kb-dispatch (11 tools)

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
| `status` | Show repo-wide dispatch run status (active + recent terminal runs) | `dir` | — | read-only |
| `cleanup` | Clean up stale dispatch reviews, runs, and tokens | — | `dir`, `maxAgeDays`, `verbose` | destructive |
| `dispatch` | Run the v2 dispatch pipeline (admission → clone → jail → worker → delivery → capture). Always backgrounds; returns a `watch` command. `dispatch` takes one of four forms: `work_item` alone for a slice; `work_item` with `fixup_context` for a fix-up; `work_item` with `mode: code_review` for a review; or a job `mode` (`redteam`, `research` or `explore_code`) with `title`, `acceptance` and `validation` for a job with no work item of its own. `work_item` alone writes the handoff from the work item's `## Slices` row first — the table's one row when `slice` is omitted, a direct build in one call — then starts the run the same way; every refusal writing that row can give is given here too (`MISSING_FIELD` on a several-row table with no `slice`, listing the rows), and a refusal after the write, before a controller was spawned, removes the handoff file (once a controller was spawned, the file stays instead, as that run's own record, and the refusal names the handoff id and the run id and says the run may still be live — `status`, `stop-run`). A job-only field (`title`, `acceptance`, `validation`, `objective`, `context`, `constraints`, `expected_output`, `read_first`) given on `work_item` or `mode: code_review` is refused `INVALID_HANDOFF`, naming every one given. `work_item` with `fixup_context` is a fix-up of the work item's last unmerged delivery instead of a new slice build: the `base_ref` it repairs is found automatically (the work item's chain end), never passed; a work item with no unmerged delivery is refused `INVALID_HANDOFF`, and `fixup_context` without `work_item` is refused `INVALID_HANDOFF` naming both. Every other fix-up refusal is given here too, with the same code (`FIXUP_LIMIT`; `SLICE_NOT_READY`, including `conflicts_with_head`); `vars`, like the grants, is written into a slice or fix-up handoff when given (a fix-up copies it from the handoff it repairs when omitted). `resume: true`, with `work_item` alone or with `fixup_context`, turns the chain end's delivery back into kept work (one `unfinished:` commit carrying its own tree and parent) and then goes on as a plain dispatch of that slice and kind, resuming it through the existing kept-work path; refuses `SLICE_NOT_READY` (`nothing_to_resume`) with nothing changed when there is no unmerged branch, the branch already ends in unfinished work, or the chain end delivers another slice or kind. A refusal that follows the reopen, before a controller is spawned, undoes it and says so in the message (`detail.reopen`); once a controller is spawned nothing is undone, and the message gains a "stays" sentence instead. A successful result then also carries `reopened: { handoff, sha }` naming the delivery that was turned back into kept work. Without `resume`, a dispatch of the chain end's own already-delivered slice names `resume: true` as the way to continue it; `resume` given with `mode: code_review` or a job `mode` is refused `INVALID_HANDOFF`. `work_item` with `mode: code_review` starts a code review of the work item's own chain end instead: it finds the chain end itself, derives the review handoff for it (one call where writing the review and starting it took two before this slice), waits for its own validation run (bounded by the registered commands' own `timeout_ms`), then starts that run; after a finished review, a new one covers only the commits that review did not see (refused when it already covers the head). Its only other inputs are `work_item`, `model`, `backend`, `effort`, `preflight` and `verbose`; `slice`, `fixup_context`, `vars` or a grant given with it is refused `INVALID_HANDOFF`, naming every one given; no `work_item` is refused `MISSING_FIELD`, naming `work_item`. The next slice and `mode: code_review` are refused `SLICE_NOT_READY` (`evidence_unmet`) while a named test of the chain end's slice is missing or failing in its host validation evidence; the next step is `resume: true` on the chain end's slice. A work item with no unmerged delivery is refused `BAD_RECORD`, naming the work item. A job `mode` (`redteam`, `research` or `explore_code`) writes the handoff for the same `title`, `acceptance`, `validation` and optional fields, then starts it the same way; it takes no `slice` or `fixup_context` — any given is refused `INVALID_HANDOFF`, naming every one given, and a job names a linked work item, if any, with `work_item`. A job `mode` missing `title`, `acceptance` or `validation` is refused `MISSING_FIELD`, naming the missing inputs; every other refusal admission gives for it (for example `ENVELOPE_EXCEEDS_MODE` for `web: true` on `explore_code`, or for `runtime_envs`) is given here too, with the same code, and a refusal after the write, before a controller was spawned, removes the file (once a controller was spawned, the file stays instead, as that run's own record). Refuses `SLICE_NOT_READY` when an implement handoff's base is no longer the end of its work item's chain, `SLICE_NOT_READY` with `detail.reason` `conflicts_with_head` when a handoff's `base_ref` and `work_item` are both set and the base no longer merges with `HEAD`, and `ACTIVE_RUN_EXISTS` while another implement handoff of the same work item is running. A successful result carries `handoffRelativePath`, the handoff this run uses, and `writeScope`, the write scope written into it — when that scope overlaps a source directory this server loaded, the result also carries a `warnings` array; a `mode: code_review` result instead carries `review: { hostValidation, evidenceRelativePath, kind, range, earlierReviewId?, droppedReadFirst }` in place of `writeScope` | `dir`; `work_item` or a job `mode` with `title`, `acceptance` and `validation` | `slice`, `fixup_context`, `mode`, `title`, `acceptance`, `validation`, `objective`, `context`, `constraints`, `expected_output`, `read_first`, `work_item`, `model`, `backend`, `effort`, `preflight`, `verbose`, `credentials`, `web`, `runtime_envs`, `data_mounts`, `export_mounts`, `worker_timeout_seconds`, `vars`, `resume` | operator, destructive; `model`/`backend` optional — resolved by HO mode from `models.json` `use_for` defaults when omitted |
| `init-dispatch` | Scaffold `wiki/.dispatch/` config tables (`models.json`, `backends.json`, `profiles.json`) + write-once README, and write the host-local `host.json` config (empty skeleton) when absent | `dir` | — | operator |
| `reading-list` | Read-only: the reading list a handoff or a seat of `kind` would carry — kb's default standing doc, the repository's standing docs for the kind (`wiki/.dispatch/reading.json`), and, with `work_item`, the work item's `docs` entries — looked up in the working tree at `HEAD`, with the same `MISSING_READ_FIRST`/`BAD_RECORD` refusals a slice or a fix-up gives. Also returns the repository's menu (each entry a `path` and a one-line `use_when`) for a planner or an orchestrator to pick from into a work item's `docs` field. Writes nothing and starts nothing | `dir`, `kind` | `work_item` | read-only |
| `parallel-check` | Read-only: what building two or more work items (and, optionally, branches) at the same time would touch — per pair of work items, reports whether both have a write scope to compare, any `depends_on`/`blocks` link, any shared write path, and any path one writes that the other's `repo_paths` names; per branch, a trial merge with `HEAD`; per pair of branches, a trial merge of one into the other. None of this is a refusal; the result's `passed` is false only on a `depends_on`/`blocks` link or a trial-merge conflict — a shared or stale write path is reported, never a failure. Writes nothing and starts nothing | `dir` | `work_items`, `branches` | read-only |
| `commit-record` | Commit one work-item record (`wiki/issues/<work_item>.md`) by exact path, in the repository that holds the wiki | `dir`, `work_item`, `message` | — | only the `KB_SEAT_WORK_ITEM` id when that variable is set; never pushes |
| `merge-delivery` | Merge a work item's chain end (found the same way `mode: code_review` finds it) into the target; gates on test evidence (for the chain end, and for the merge result when the merge is not a fast-forward) and one judgment per review finding (which judgment a finding gets follows the judgment rule in the orchestrator role). A work item with no unmerged delivery refuses `BAD_RECORD`, naming the work item; while an implement run of the work item is active, refuses `ACTIVE_RUN_EXISTS`, naming the run and its handoff. Refuses `SLICES_UNDELIVERED` while a slice row of the work item has no delivery in the chain; no override clears it. A merge that leaves out a slice row (a closed status) commits the list in its judgments record. After the merge it writes `done` into each slice row the chain delivered and commits it; when a row's status must be written, it refuses `DIRTY_REPO` first while that record has uncommitted edits. It also refuses `SLICE_NOT_READY` (`evidence_unmet`) while a named test of any slice of the chain is missing or failing; `override_reason`/`override_actor` merge past that too | `dir`, `work_item` | `judgments`, `override_reason`, `override_actor` | operator, destructive; `judgments` is a list of `{ review?, finding, judgment: fix\|dismiss\|defer, reason? }` |
| `abandon-delivery` | Drop a work item's kept work: by default only its unfinished tail at the end of `dispatch/<work item>` (moved back to its newest delivery; the dropped commits stay reachable as `abandoned/<work item>/<sha>`; the delivered slices stay). `whole_branch: true` gives up the whole branch instead, delivered slices included — the way out of a `SLICE_NOT_READY` `conflicts_with_head` or `FIXUP_LIMIT` refusal, on the operator's ruling. Either path also marks the work item's kept clones `kept_clone_abandoned` so a later recovery never resurrects them (`keptClonesDropped`). Refuses a missing branch, a merged branch, a held start lock, and any active implement run of the work item | `dir`, `work_item` | `whole_branch` | |
| `stop-run` | Stop a run's worker, keeping its work as a commit on the work item's branch, and wait up to a minute for the result. Already-terminal runs return `ok` with a note, not an error | `dir`, `run_id` | — | operator, destructive |

## Not applicable (by design)

These are local single-user stdio servers: no HTTP transport, sessions, auth, or multi-tenant
routing. The MCP 2026-07-28 stateless/v2 features target networked fleets and do not apply here.
