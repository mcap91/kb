# Agent Operating Guide

<!-- BEGIN kb-managed -->
Managed by kb — edits inside this block are overwritten by `kb bootstrap` / `kb sync-contract`; edit outside the markers.

## kb — wiki

This repository uses the kb toolkit. The installed kb MCP servers run from the kb checkout and are
registered with your MCP client (a `.mcp.json` entry for Claude Code, a user-level `codex mcp add`
registration for Codex); every kb tool call targets this repository via `dir`.

### Retrieval — do this before substantive work

Repository-context retrieval is a wiki/docs retrieval problem first, not a filesystem-search problem first.

1. Search the wiki with the kb wiki MCP `search` tool. This is the first retrieval step.
2. If you need a structured overview, regenerate views with the MCP `generate` tool and read them
   (`catalog`, `now`, `inbox`, `backlog`, `archive`).
3. Then read the relevant durable `docs/` pages.
4. Then check related `wiki/decisions/`, `wiki/issues/`, `wiki/initiatives/`, `wiki/areas/`, `wiki/sources/`.
5. Only then inspect implementation files.

If the kb wiki MCP server is not available this session, run the same steps via the kb CLI from the kb
checkout (`npm run wiki -- search --dir <this repo>`, `npm run wiki -- generate --dir <this repo>`). Do
not use raw `rg`, file globbing, or direct file reads as the first retrieval step. Do not parallelize
implementation search with the initial retrieval pass.

### Wiki rules

- Prefer the `kb-wiki` MCP tools (`search`, `generate`, `lint`, `create`, `allocate-id`,
  `build-search-index`, `sync-contract`, `bootstrap`); CLI fallback `npm run wiki -- … --dir <this repo>`.
- `allocate-id` is an idempotent **peek/reserve**, not a counter: repeat calls return the same id until
  `create` writes the record that claims it. Call `create` to claim an id; repeated identical ids are
  correct, not a bug.
- Always pass `dir` pointing at this repository; run kb from its own checkout, not this repo root.
- If wiki records and code/tests disagree, report the mismatch rather than trusting a grep-first conclusion.
- Graph: `npm run graph -- --dir <this repo>` extracts the deterministic import graph with the wiki-record overlay.

## kb — roles and skills

Roles arrive in this repo by `sync-contract`: `/planner` with the planning layer, `/orchestrator` and
`/overseer` with the dispatch layer (in Codex, `$planner`, `$orchestrator`, `$overseer`).
Skills arrive in this repo by `sync-contract`, never user-global. This block is managed by kb and
overwritten on sync; this repo's own rules, environment registry, and where-code-goes map live below the
end marker, where kb never writes.

## Engineering guidelines

Before you plan, write or review code, read `docs/engineering_guidelines.md`. It is how this repository
plans and builds anything: when you ask "how should I approach this?", the answer is there.

## kb — dispatch

- Dispatch is the multi-agent handoff protocol: `dispatch` writes the HO for a slice, a fix-up, a review or
  a job, then starts the run in the bwrap jail; code captures results, review and merge follow. The
  kb-dispatch server instructions carry the loop; everything else —
  tools, modes, refusal codes, credentials, the full orchestration recipe — is the server's MCP resource
  `kb-dispatch://reference`. A client that shows no kb-dispatch instructions (Codex) reads that resource
  before the first `dispatch` call. Prefer `kb-dispatch` MCP tools; CLI fallback `npm run dispatch -- …`.
- `dispatch` also takes `work_item` (+ optional `slice`): for a work item whose `## Slices`
  table has one row, it writes the handoff from that row and starts the run in the same call — a direct
  build, through the same gates as a slice chain. On a table with several rows and no `slice` it refuses
  `MISSING_FIELD` and lists the rows; a refusal after the write, before a controller spawns, removes the
  handoff file — once a controller has spawned, the file stays as that run's own record instead, whatever
  the start gate says, naming the run and saying it may still be live (`status`, `stop-run`).
- For pipeline work, delegate via kb-dispatch; do not spawn coding-agent subagents or workflows unless the
  operator explicitly approves.
- `HO-*` handoffs are dispatch-owned (`wiki/handoffs/`, excluded from wiki scans); never create them via
  `wiki create`.
- Least privilege: grant a worker only what the job needs. `write_scope`, `data_mounts`, `export_mounts`,
  `credentials`, `web` and `runtime_envs` start empty; each grant names the job step that needs it. When in
  doubt, leave it out; a refused run costs less than a leak.
- A `write_scope` entry refuses, for every family, naming only the entry, if it has a `.git` path
  segment or resolves to the repo root (`""`, `.`, `./`, `/`) — refused at authoring and again at
  dispatch. A root-level file entry (e.g. `README.md`) is fine: every family binds it as an exact file,
  never the directory around it. An entry at or under a path the jail masks (`.env`, `.claude/` at
  the repo root) refuses `WRITE_SCOPE_UNCAPTURABLE`, at authoring and again at dispatch: a worker's
  write there never reaches delivery. Make such a change as a host step in the work item, outside
  dispatch.
  An entry that ends with `/` is a directory; any other entry is one file, which a worker can edit
  in place but cannot delete, rename or move. To delete, rename or move a file, list the narrowest
  directory that holds it, with the `/`; a file at the repo root is a host step.
- Merges go through `merge-delivery` only — never by hand. After a merge, run this repo's validation command
  on the host and record the result in the WK.
- The suite runs in parallel from one setting in the repo's own test config, never from a handoff, the
  validation registry or a CI file. Setup, test rules, the slow-suite ladder, every run of a build chain and how many suites fit a host at once: `docs/parallel_tests.md`.
- Parallel work in one checkout is supported: several sessions and several dispatches run at once. Only five
  things block. One implement run per work item at a time (`ACTIVE_RUN_EXISTS`). An implement handoff whose
  base is no longer its work item's chain end
  (`SLICE_NOT_READY`, `not_on_chain_end`). A work item's chain end that no longer merges with `HEAD`, for a
  later slice, a fix-up, a review or a dispatch built on it (`SLICE_NOT_READY`, `conflicts_with_head`).
  Uncommitted changes in a handoff's own
  `write_scope` at dispatch (`DIRTY_REPO`). At merge, a staged change, or an uncommitted file that the merge
  changes (`DIRTY_REPO`). Never switch branch, stash or reset in a shared checkout.
- Before you say that dispatch cannot do something, name the refusal code or the check you read.
<!-- END kb-managed -->


This document is the primary reference for any agent session working in the `kb` repository. Read it before making changes.

## Session budget surface

**Where:** `.agent-runs/context/statusline-last.json`. **What:** the statusline hook rewrites it on every
prompt in this repo; it is the one live budget surface a session can read. The other files in
`.agent-runs/context/` are stale one-off captures; ignore them.

**How:**

```
jq '{five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day, context_pct: .context_window.used_percentage, cost_usd: .cost.total_cost_usd}' .agent-runs/context/statusline-last.json
```

- `rate_limits.five_hour` / `rate_limits.seven_day`: the operator's subscription windows —
  `used_percentage`, and `resets_at` in epoch seconds (`date -d @<n>`).
- `context_window.used_percentage`: this session's own context.
- `cost.total_cost_usd`: the session's shadow cost (subscription runs are not billed per token; OpenRouter
  runs are).

**Why:** headless seats and dispatch chains spend from the same windows as the session. Read this surface
before a launch and whenever the operator asks where the budget stands, and report the numbers. The
thresholds — when to stop launching, when to checkpoint — are the operator's call, set in session, never
recorded here. The file reflects the last prompt render, so it can lag by minutes. `.agent-runs/` stays
runtime state: never commit it; durable numbers go to the live capture records per the rules above.

## Project Summary

`kb` is a TypeScript monorepo toolkit providing three subsystems:

1. **Wiki** -- Structured repo-local wiki with manifest-driven record types (WK, IN, DEC, SRC, AREA, PLN, VAL). Operations: bootstrap, sync-contract, allocate-id, create, lint, generate, build-search-index, search, import-plan, validate-plan, archive-plan. Interfaces: CLI and MCP server.
2. **Dispatch Protocol** -- v2 multi-agent handoff workflow using HO-\* documents. One atomic gated pipeline (admission -> clone -> jail -> worker -> delivery -> capture). Linux-only (bwrap sandboxing). Deterministic fake-agent fixture for testing.
3. **Graph Explore** -- Deterministic code-first graph extraction at file/module level. Wiki overlay from frontmatter. Produces JSON and markdown summary.

### Sister-Repo Model

`kb` lives in its own repository. It targets consuming repos via `--dir`. Operators run commands from inside `kb/` and point at the target repo:

```
npm run wiki -- bootstrap --dir ../my-project --repo org/name
npm run graph -- --dir ../my-project
```

### Nested Wiki Repo

`wiki/` is a **separate private git repository** (`kb-wiki`, remote `github.com/mcap91/kb-wiki`) nested inside this checkout — not a subtree or subdirectory of `kb`. The parent `.gitignore` lists `wiki/` so `kb` does not embed it.

Consequences when committing:

- Wiki content — records (`WK/IN/DEC/SRC/AREA/PLN/VAL`), templates, generated views, search index — is version-controlled in `kb-wiki` and committed from inside `wiki/` (`git -C wiki …`). It never appears in `kb`'s `git status`, and a `kb`-root `git add` cannot stage it.
- `install/wiki/templates/*.md` are the source of truth in `kb`; `sync-contract` / `bootstrap` copy them into `wiki/templates/`, which is a downstream artifact committed in `kb-wiki`.
- Work that touches both sides is two commits in two repos: the code/contract change in `kb`, the wiki record/template change in `kb-wiki`.

### Agent-Native MCP Setup

If you are wiring `kb` into a native MCP client, use direct `node` launch commands rather than `npm run ...:mcp`.

- Claude: a project-scoped `.mcp.json` works.
- Codex: use `codex mcp add ...` native registration.
- Verify with `claude mcp list` and `codex mcp list`.
- For strict stdio clients, avoid `npm run wiki:mcp` and `npm run dispatch:mcp` because the npm wrapper writes to stdout before the MCP handshake.
- If the client does not preserve `cwd`, use absolute `tsx` loader and server script paths.

When you are working in `kb` itself, this checkout can self-host its own MCP tools:

- Claude can use a local `.mcp.json` created from the template below
- Codex can be pointed at this checkout with `npm run codex:mcp:register`
- in that mode, `dir` should point back at this `kb` repo

This self-hosted setup does not replace the sister-repo model:

- a consuming repo needs its own Claude `.mcp.json` that points back to the chosen `kb` checkout
- Codex MCP registration is user-level and should point at one chosen `kb` checkout per machine

Claude `.mcp.json` example. Replace:

- `<TSX-LOADER-FILE-URL>` with a file URL to `node_modules/tsx/dist/loader.mjs` (e.g. `file:///home/you/projects/kb/node_modules/tsx/dist/loader.mjs`)
- `<ABSOLUTE-PATH-TO-KB>` with the absolute path to this `kb` checkout, using forward slashes

```json
{
  "mcpServers": {
    "kb-wiki": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--import",
        "<TSX-LOADER-FILE-URL>",
        "<ABSOLUTE-PATH-TO-KB>/packages/wiki-mcp/src/server.ts"
      ],
      "env": {}
    },
    "kb-dispatch": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--import",
        "<TSX-LOADER-FILE-URL>",
        "<ABSOLUTE-PATH-TO-KB>/packages/dispatch-mcp/src/server.ts"
      ],
      "env": {}
    }
  }
}
```

Codex registration example. For this repo itself, prefer `npm run codex:mcp:register`.

Manual Codex registration example. Replace:

- `<TSX-LOADER-FILE-URL>` with a file URL to `node_modules/tsx/dist/loader.mjs`
- `<ABSOLUTE-PATH-TO-KB>` with the absolute path to this `kb` checkout, using forward slashes

```bash
codex mcp add kb-wiki -- node --import <TSX-LOADER-FILE-URL> <ABSOLUTE-PATH-TO-KB>/packages/wiki-mcp/src/server.ts
codex mcp add kb-dispatch -- node --import <TSX-LOADER-FILE-URL> <ABSOLUTE-PATH-TO-KB>/packages/dispatch-mcp/src/server.ts
codex mcp list
```

## Core Architecture

### Monorepo Layout

```
kb/
  packages/
    wiki-core/       Core wiki operations (bootstrap, sync, allocate, create, lint, generate, search)
    wiki-cli/        CLI entry point for wiki commands
    wiki-mcp/        MCP server exposing wiki operations as tools
    dispatch-core/   Core dispatch operations (admission, pipeline, credentials, cleanup, status)
    dispatch-cli/    CLI entry point for dispatch commands
    dispatch-mcp/    MCP server exposing dispatch operations as tools
    graph-explore/   Deterministic code-first graph extraction
  agents/            Every role that runs as its own session or worker, one folder each, named by its header name (<name>/prompt.md); workers are read at run time from kb's checkout; seats are copied into a repository by sync-contract
  skills/            Every skill, text loaded into the caller's own session and never run as its own session or worker, one folder each, named by its header name (<name>/SKILL.md): resolve and spec-check; copied into a repository by sync-contract
  install/           Every text kb writes into a repository that uses it, by the path it lands under
    wiki/templates/  Record templates (issue, initiative, decision, source, area, handoff)
    wiki/            Bootstrap surface docs (schema.md, conventions.md, index.md)
    docs/            Shipped docs (engineering_guidelines.md, run_metrics.md, parallel_tests.md)
    agents-md/       Sections assembled into the managed block of AGENTS.md
  contract/          What kb's code reads and never copies, and kb's reference docs on the wiki contract
    manifest.json    Record type definitions, field schemas, enum values
    schema.md        Contract schema reference
    conventions.md   Wiki conventions
    taxonomy.md      Record taxonomy
    query.md         Query patterns
    retrieval.md     Retrieval strategy
    lint.md          Lint rule reference
  tests/
    wiki-core.test.ts
    dispatch.test.ts
    graph-explore.test.ts
    interface-smoke.test.ts
    fixtures/
      fake-agent.ts
      sample-repo/
  docs/              Operator-facing documentation
```

### Package Purposes

| Package | Purpose |
|---------|---------|
| `wiki-core` | All wiki logic. No CLI, no I/O formatting. Exports typed functions. |
| `wiki-cli` | Thin CLI wrapper. Parses args, calls wiki-core, formats output. |
| `wiki-mcp` | MCP server. Registers wiki-core operations as MCP tools. |
| `dispatch-core` | Admission, pipeline (dispatch), credentials, cleanup, paths. No CLI. |
| `dispatch-cli` | Thin CLI wrapper for dispatch operations. |
| `dispatch-mcp` | MCP server. Registers dispatch-core operations as MCP tools. |
| `graph-explore` | File scanning, code import extraction, wiki overlay, graph output. |

### Contract-Driven Design

The `contract/manifest.json` file is the source of truth for wiki record types. It defines:

- Which prefixes exist (WK, IN, DEC, SRC, AREA, PLN, VAL)
- Which prefixes are excluded (HO)
- Required and optional frontmatter fields per type
- Enum values for status, priority, type fields
- ID allocation strategy per type
- Directory mapping per type

All wiki-core operations resolve behavior from the manifest. Do not hardcode record type behavior.

## Root Scripts

```
npm run wiki -- <command> [--dir <path>] [options]    Wiki CLI
npm run wiki:mcp                                       Start MCP server
npm run dispatch -- <command> [options]                 Dispatch CLI
npm run dispatch:mcp                                    Start dispatch MCP server
npm run graph -- --dir <path>                          Graph extraction
npm test                                               Run all tests (vitest)
npm run typecheck                                      Typecheck entire monorepo (tsc --build)
```

## Working Conventions

### Core Rule

Use the repo-local wiki and docs as the canonical work-and-knowledge model for this repository.

Do not treat generated views, launcher runtime artifacts, or `scratch_space/` material as canonical state.

### Canonical Layers

- `docs/` reference pages are the canonical durable knowledge layer for operator and protocol behavior.
- `wiki/issues/WK-*` and `wiki/initiatives/IN-*` are the canonical work-tracking layers.
- `wiki/decisions/DEC-*` records durable repo decisions.
- `wiki/sources/SRC-*` records provenance and evidence when needed.
- `wiki/areas/*.md` records durable repo boundaries and ownership.
- `wiki/catalog.md`, `wiki/now.md`, `wiki/backlog.md`, `wiki/archive.md`, and `wiki/inbox.md` are generated views, not canonical state.
- `.agent-runs/` is runtime state only and must never be treated as committed or canonical content.

### Live captures

Four running source records hold kb's live captures. Append rows to them. Do not create a new SRC for a
run, a session, or a failure; a new SRC is for a new outside source only.

- A failure, or a success to keep: `wiki/sources/SRC-0024.md` — feeds rules and guards.
- A dispatch run, delivery chain, or lost-time figure (this machine or the work VM): `wiki/sources/SRC-0048.md` —
  shows where dispatch time and money go.
- A plan, review, or redteam outcome, and where a defect came from: `wiki/sources/SRC-0053.md` — shows what
  planning and review are worth.
- An interactive run of the seat chain (overseer, planner, orchestrator) and its seat sessions:
  `wiki/sources/SRC-0021.md` — evidence for kb-autoshop design.

One fact goes in one record. Numbers come from logs and commands. Every row carries the capture date, the
machine, and the kb commit.

A headless seat run (planner or orchestrator launched without the operator in session) closes out with all
four, in the session that judges its hand-back: a run row and a session row in the seat record (wall time,
seat tokens, worker tokens and cost, fix-ups, operator messages, outcome); one row per handoff in the
dispatch record; a yield row per review, redteam or spec-check in the yield record, tagging where each defect
came from (spec, code, or the seat itself); any new failure class to the failure record's intake. Which
numbers a row carries, and where each comes from, is defined in kb-eval's `docs/run_metrics.md`, outside its
kb-managed block — read it before the close-out, and put a new kb-specific metric there, never in the row.

An interactive seat session (overseer, planner or orchestrator run with the operator in session, including
a fresh session launched with a pasted scope prompt) closes out the same way when its chain ends, with the
same four records. Seat token figures come from the session transcript's own usage sums — output,
cache-write, cache-read, api calls — never from the harness "subagent total", whose composition is
undocumented and matches no transcript sum. Capture at close-out, while the transcript is at hand;
backfilling older sessions is its own work item, not part of any close-out. These records are what later
evals and benchmarks read — headless against interactive, dispatch against none, seat chain against a
single agent; a session that is not captured cannot enter any of those comparisons. Link the work item and the capture records to each
other (`related`), so the next session reaches the evidence from either end. Why: these runs are the operating evidence the autoshop design is judged on — an unrecorded run
is a run that never happened, and a row that no record links to is one a future agent will not find.

### Run metrics

Every run that calls a model or an agent, and every pipeline run, records what `docs/run_metrics.md`
lists: metrics, logs, transcripts and traces. This covers dispatch runs, eval runs and the seat chain.
Read it before you spec, build or run one. A generic metric goes into `install/docs/run_metrics.md`, the source
kb ships; a kb-specific one goes into kb-eval's copy, outside the block. Never into a WK or a prompt.

### TypeScript Patterns

- TypeScript, Node.js 20+, npm workspaces
- All packages use `tsconfig.json` extending `../../tsconfig.base.json`
- Root `tsconfig.json` has project references to all packages and `tsconfig.tests.json`
- Use `.js` extensions in import specifiers (TypeScript ESM resolution)
- Run with `tsx` (no separate compile step for CLI usage)
- Test with `vitest`
- Schema validation with `zod`

### Module Boundaries

- `wiki-cli` imports from `@kb/wiki-core`. It does not import from dispatch or graph.
- `wiki-mcp` imports from `@kb/wiki-core`. It does not import from dispatch or graph.
- `dispatch-cli` imports from `@kb/dispatch-core`. It does not import from wiki or graph.
- `dispatch-mcp` imports from `@kb/dispatch-core`. It does not import from wiki or graph.
- `dispatch-core` may import `@kb/wiki-core`'s record primitives — the ONE ratified one-way exception (DEC-0007). `wiki-core` must never import from dispatch-core.
- `graph-explore` is standalone. It reads wiki files directly but does not import wiki-core or dispatch-core.
- No circular dependencies between packages.

### Result Types

Both wiki-core and dispatch-core use typed Result types:

- `wiki-core`: `Result<T>` with `ok(data)` / `fail(errorCode, message)`
- `dispatch-core`: `DispatchResult<T>` with `ok(data)` / `fail(errorCode, message)`

All public functions return Result types. Never throw from public API functions.

## Wiki Conventions

### Manifest-Driven Records

The six manifest-driven record types:

| Prefix | Type | Directory | ID Strategy |
|--------|------|-----------|-------------|
| WK | Work item (issue) | `wiki/issues/` | Allocated sequential |
| IN | Initiative | `wiki/initiatives/` | Allocated sequential |
| DEC | Decision | `wiki/decisions/` | Allocated sequential |
| SRC | Source | `wiki/sources/` | Allocated sequential |
| AREA | Area | `wiki/areas/` | Slug-based |
| PLN | Plan | `wiki/plans/` | Allocated sequential |

### HO-\* Ownership

- `HO` is listed in `manifest.json` under `excludedPrefixes`
- `wiki create` rejects the `HO` prefix with `INVALID_PREFIX`
- Handoff template (`install/wiki/templates/handoff.md`) is synced as a shared template surface
- HO-\* files are written by `dispatch`, one file per run

### Handoffs Exclusion Rules

- `lint` does not scan `wiki/handoffs/`
- `generate` does not include handoffs in generated views
- `search` / `build-search-index` does not index handoffs
- Graph scanning excludes `wiki/handoffs/`

### Generated Views

The following files are generated by `wiki generate` and are not canonical:

- `wiki/catalog.md`
- `wiki/now.md`
- `wiki/inbox.md`
- `wiki/backlog.md`
- `wiki/archive.md`

These are excluded from lint and graph scanning.

## Graph Conventions

### Deterministic Only

Graph extraction is fully deterministic:

- No semantic inference
- No heuristic clustering
- No function-level / symbol-level graphs
- File/module level only

### Code-First

Graph extracts import relationships from:

- TypeScript/JavaScript: `import`, `export ... from`, `require()`
- Python: `import`, `from ... import ...`

Only repo-local references are resolved. External/unresolved modules are ignored.

### Wiki Overlay

Graph reads explicit frontmatter fields from wiki records:

- `repo_paths` -> `repo_path` edges
- `docs` -> `doc` edges
- `depends_on` -> `depends_on` edges
- `blocks` -> `blocks` edges
- `related` -> `related` edges
- `area` -> `area` edges
- `initiative` -> `initiative` edges
- Markdown links in body -> `markdown_link` edges

### Node Kinds

- `code_file` -- source code files
- `doc_file` -- documentation files (.md, .txt, .rst)
- `wiki_record` -- manifest-driven wiki records

### Exclusions

Graph excludes:

- `wiki/handoffs/`
- Generated views (catalog.md, now.md, inbox.md, backlog.md, archive.md)
- `.agent-runs/`
- `scratch_space/`
- `node_modules/`
- `dist/`
- Runtime files (`.wiki-contract.json`, `.id-state.json`, `.search-index.json`, `.graph.json`)
- `graph-summary.md`

### Output

- `wiki/.graph.json` -- full graph as JSON
- `wiki/graph-summary.md` -- deterministic markdown summary with node/edge counts, orphans, missing nodes, highest in-degree

## Validation

Before declaring any work complete, run:

```
npm run check:lockfile && npm run typecheck && npm test
```

All three must pass. The gate must be green on Linux (WSL2 ext4). A dispatch worker runs the focused tests its handoff names while it edits and `npm test` once on its final diff before it delivers, not this whole command: `check:lockfile` and `typecheck` cannot run in its jail, and the host runs this gate on every delivery.

## Test Consuming Repo

`/home/mcap91/projects/test_kb` is the test consuming repo and the only fixture repo. Use it for smoke tests (dispatch, bootstrap, sync-contract, any feature that targets a consuming repo via `--dir`). It can be cleared and re-bootstrapped at any time; recreate it with `npm run setup:test-kb -- <owner>/test_kb` (or `TEST_KB_REPO=<owner>/test_kb`). Do not treat its contents as durable.

`/home/mcap91/projects/test_kb_data` is its sister dir and the durable file store: keep anything that must survive a test_kb reset there (run logs, metrics and artifacts). See `docs/verify-dispatch.md` for the generic live smoke-test runbook (scratch-repo setup, golden fixture, review chain, Pi fixture, redteam, mount traversal).

## What Not To Do

- **Do not add HO to the manifest.**
- **Do not add semantic or heuristic graph features.** Graph is deterministic, code-first, file/module level only.
- **Do not modify `contract/manifest.json` to add new record types without a design decision.** The seven types (WK, IN, DEC, SRC, AREA, PLN, VAL) are the current set.
- **Do not throw from public API functions.** Use the Result type pattern.
- **Do not import across subsystem boundaries.** wiki-cli uses wiki-core. dispatch-cli uses dispatch-core. graph-explore is standalone. Sole ratified exception (DEC-0007): dispatch-core may import wiki-core's record primitives, one-way, never the reverse.
- **Do not describe features that do not exist.** No semantic search, no embeddings, no function-level graphs.
- **Do not modify files under `scratch_space/`.** That directory is for planning and reference only.
- **Do not use git worktrees.** Multiple agents share this checkout, and worktrees cause branch switches, stash collisions, and lost work. Never switch branch, stash or reset here; parallel sessions are normal.
- **No wiki language outside the wiki (operator rule 2026-11-13).** Wiki record ids (WK, IN, DEC, SRC, PLN, VAL, AREA, HO) and ruling/slice references never appear in code, comments, docs, scripts, or scaffolded output. Provenance lives in git history and the wiki records — cite them in the commit message and the record, not the artifact. Exceptions: format specs (e.g. the `work_item` field documents the literal shape `WK-####`), and captured outputs quoted as evidence (never edit a capture).

## kb-autoshop Design Item Discipline (IN-0011)

These rules bind kb's own planning sessions on design items under IN-0011 (kb-autoshop and the planning contract).
They are the kb-specific forms of generic rules the planner role ships to every consuming repo; the generic forms
live in `agents/planner/prompt.md`.

- **Reference systems.** Every design item for kb-autoshop cites each of the three standing references below, or
  states "none found" for it, and says whether the item mirrors or diverges from it, and why (see IN-0011
  "Standing references"):
  - the kb-autoshop prototype — SRC-0020 (hashed manifest), SRC-0021 (run 1 evidence), `docs/scratch_space/auto-shop/`
  - AgentChassis — SRC-0022
  - the bioinfo catalog — SRC-0023
- **Full-source reads.** A sweep over the bioinfo catalog (or any other catalog-shaped source) reads each candidate
  card's body; a conclusion drawn from frontmatter or a summary alone is not evidence.
- **Needs.** Every IN-0011 addition — a new rule, role change, or piece of machinery — cites a need from IN-0011's
  Needs register (N1–N10) or a ledger failure (`wiki/sources/SRC-0024.md` Intake); an addition that cites neither
  does not belong in IN-0011.

## Interaction Contract

- Do not stop at findings. If you identify a problem, propose a concrete fix in the same response.
- For non-trivial work, be approval-seeking before acting. State the recommendation, the exact change, and ask `Approve?` before editing.
- Treat non-trivial work as any multi-file edit, behavior change, architectural change, expensive run, or irreversible action.
- After approval, execute the agreed change with minimal narration.
- Use progress updates only when blocked, waiting on a command, or when new information changes the recommendation.
- If multiple approaches are possible, recommend one approach first. Mention alternatives only when they materially affect the decision.
