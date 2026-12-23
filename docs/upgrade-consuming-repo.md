# Upgrading an Existing Consuming Repo

Use this runbook when a repo already adopted `kb` and you pull a newer `kb` checkout.

This is not the first-time bootstrap path. For existing repos, `sync-contract` is the safe upgrade
command: it syncs templates, ensures required wiki directories exist, and merges missing allocator
entries into `wiki/.id-state.json` without resetting existing IDs.

## Short Version

Run from the `kb` checkout:

```bash
git pull
npm ci
npm run typecheck
npm test
npm run wiki -- sync-contract --dir /path/to/consuming-repo
npm run wiki -- lint --dir /path/to/consuming-repo
npm run wiki -- generate --dir /path/to/consuming-repo
```

Before the first sync after the install-layer change (WK-0261), read "Migrating to install layers"
below. If the repo also uses dispatch, see "Dispatch Config Tables" below.

## Migrating to install layers

kb ships three install layers: wiki, planning, and dispatch ([adoption.md](./adoption.md)). Each sync
writes the surfaces of the repo's active layers and removes kb-owned surfaces of inactive ones. Nothing
changes in a repo until you run `sync-contract` there.

- **A dispatch repo** (it has `wiki/.dispatch/`) keeps everything it has today: dispatch implies
  planning. Sync removes only the templates no layer ships (`plan.md`,
  `plan-execution-tracker.md`, `value.md`). `chain-doc.md` ships with the planning layer, so
  sync writes it when it is missing.
- **A wiki-only repo that should keep the planning surfaces** (engineering rules, `/resolve`, the
  escalation and chain templates, the dashboard pages): run `init-planning` once before the next sync, and commit
  `wiki/.wiki-contract.json`:

  ```bash
  npm run wiki -- init-planning --dir /path/to/consuming-repo
  npm run wiki -- sync-contract --dir /path/to/consuming-repo
  ```

- **A wiki-only repo that wants the wiki layer only:** run `sync-contract`. It removes the planning and
  dispatch surfaces and lists each one under `Removed:`.

What the removal pass touches:

- It deletes a kb template or skill file only when its content still matches the kb source (line
  endings ignored). A file you edited stays, and sync prints a warning for it.
- It never deletes record directories (`wiki/plans/`, `wiki/value-reports/`, `wiki/handoffs/`) or the
  records in them, any file kb did not ship, or text outside the managed-block markers.
- It never reads, writes, or deletes anything in `wiki/.dispatch/`.

The bootstrap docs (`wiki/schema.md`, `wiki/conventions.md`, `wiki/index.md`) are yours after bootstrap,
and sync never rewrites them. Sync reports old PLN, VAL, and dispatch text in them as `drift`. To take
the current kb text for one doc, review the drift, then adopt it:

```bash
npm run wiki -- sync-contract --dir /path/to/consuming-repo --check
npm run wiki -- sync-contract --dir /path/to/consuming-repo --adopt schema.md
```

`--adopt` overwrites that one doc with the kb text for your repo's layers. Copy any of your own edits
back in after.

## Rules: what the block carries, what the repo owns

The managed block carries the kb-wiki section always. While the planning layer is active
(`init-planning`, or `wiki/.dispatch/` present), the block carries a pointer to
`docs/engineering_guidelines.md` — the engineering rules themselves live in that doc — plus the roles
section. The kb-dispatch section appears on the next sync after `init-dispatch` has created
`wiki/.dispatch/` — removing that directory removes the section (and the `.mcp.json` `kb-dispatch` entry)
on the next sync.

kb owns only the marked block of `docs/engineering_guidelines.md`. The repo's own engineering rules go in
that file after the end marker, where sync never writes. Do not quote the marker lines themselves in your
own text there, since a quoted marker turns the file into a conflict that sync leaves unchanged and
reports as a warning.

The repo's own rules, its environment registry, and its where-code-goes map live outside the markers, in
the repo's own `AGENTS.md`/`CLAUDE.md` content. kb never reads or writes that text.

## What `sync-contract` Upgrades

`sync-contract` now handles repo-local contract drift that is safe to update automatically:

- creates missing wiki directories of the active layers (`wiki/handoffs/` only with dispatch)
- syncs the record templates of the active layers, and removes unedited kb templates of inactive
  layers (see "Migrating to install layers" above)
- with the planning layer active, renders every shipped agent `agents/<name>/` (`prompt.md` as `SKILL.md`) and
  every shipped skill `skills/<name>/` (`SKILL.md`), each with its `references/`, into `.claude/skills/<name>/` and `.agents/skills/<name>/`, whole-file overwrite (same pattern as record
  templates — see "Agent Delivery" below)
- with the planning layer active, writes kb's block of `docs/engineering_guidelines.md` and leaves the
  rest of the file alone; an unmarked copy that differs from kb's text, or a file with unmatched markers,
  is left unchanged and reported as a warning
- with the dispatch layer active, writes `docs/parallel_tests.md`, whole-file overwrite (same pattern)
- preserves existing `wiki/.id-state.json` counters and allocations
- adds missing allocator entries
- updates `wiki/.wiki-contract.json` with the current contract version and `lastSyncedAt`
- reports drift in consumer-owned bootstrap docs without overwriting them
- refreshes the managed block in `AGENTS.md` and `CLAUDE.md` (between `<!-- BEGIN kb-managed -->` / `<!-- END kb-managed -->` markers; content outside the markers is never touched)
- merges `kb-wiki` into `.mcp.json` (Claude) always, preserving existing servers; merges `kb-dispatch` only
  when `wiki/.dispatch/` exists, and removes it if that directory is absent

Note: `wiki/conventions.md` stays consumer-owned (not rewritten by sync), but the `AGENTS.md`/`CLAUDE.md` managed block is now authoritative for retrieval instructions.

It does not update:

- project-specific docs
- repo-local dispatch config tables (`wiki/.dispatch/models.json`, `backends.json`, `profiles.json` — see "Dispatch Config Tables" below)

## Bootstrap Versus Upgrade

Use `bootstrap` for first-time adoption:

```bash
npm run wiki -- bootstrap --dir /path/to/new-repo --repo org/name
```

For an existing consuming repo, use `sync-contract` instead:

```bash
npm run wiki -- sync-contract --dir /path/to/consuming-repo
```

`bootstrap` is idempotent and no longer resets existing `.id-state.json`, but `sync-contract` is the
intended upgrade command because it updates templates and records `lastSyncedAt`.

## Dispatch Config Tables (`init-dispatch`)

v2 dispatch config is repo-local under `wiki/.dispatch/` (`models.json`, `backends.json`,
`profiles.json`, plus a write-once `README.md`) — there is no user-global dispatch registry.

Scaffold a consuming repo's tables by calling the `init-dispatch` MCP tool (`kb-dispatch` server) or the
CLI subcommand (`npm run dispatch -- init-dispatch --dir /path/to/consuming-repo`), both pointed at the
consuming repo path. Every file, including the README, is written only if absent — a re-run never
overwrites existing content.

**Removed: `init-config`.** The old user-global dispatch config layer (`init-config`,
`~/.config/kb-dispatch/token.key`, `~/.config/kb-dispatch/launchers.v1.json`) is retired (WK-0133
ruling 1). Credential secrets are operator-owned files at any path; the
host-local `host.json` (also under `~/.config/kb-dispatch/`, one file per host) names where they
live — never a repo-tracked table.

**Migrating a repo whose tables still carry `secrets_file`/path-shaped `inject` (pre-cutover):** for
each `backends.json` entry's `secrets_file` and each `profiles.json` profile's `inject` name → path
map, move the path into `host.json` under the same backend/profile name, then delete the path from the
repo table — `backends.json` keeps only the `api_key_env` name, and `profiles.json`'s `inject` becomes
an array of variable names. A table that still carries a path refuses `BAD_RECORD` at load, naming the
file and the field.

## Agent Delivery (`.claude/skills/`, `.agents/skills/`)

Every agent kb ships is one folder under `agents/` in the kb checkout: `agents/<name>/prompt.md`, and any
files under `agents/<name>/references/`. Every skill kb ships is one folder under `skills/`:
`skills/<name>/SKILL.md`, and any files under `skills/<name>/references/`. A skill is text loaded into the
caller's own session; an agent runs as its own session or worker. `sync-contract` renders each shipped agent
and skill into two skill folders
of the consuming repo, byte-identical to the source: `prompt.md` as `SKILL.md`, and each reference at its
own relative path. Claude Code reads `.claude/skills/<name>/` (`/<name>`) and Codex reads
`.agents/skills/<name>/` (`$<name>`). The planning layer ships `planner` and `resolve`; the dispatch layer
adds `orchestrator` and `overseer`. Which agents ship, and with which layer, is `agentLayers` in
`contract/manifest.json`; which skills ship is `skillLayers`. The workers (implement, code review, redteam, research, explore-code) never
ship: dispatch reads them from kb's own checkout.

`bootstrap` writes the folders once (write-if-absent, like record templates on first-time adoption);
`sync-contract` overwrites them on drift on every run, and removes them when their layer is off (an
edited copy stays, with a warning). Both copies are managed by kb and should be committed, the same as
`wiki/templates/`. Delivery never depends on `--no-agent-instructions`.

**Older kb versions wrote each seat as a Claude command**, `.claude/commands/<seat>.md`. The first sync
after this change removes that file for `planner`, `orchestrator` and `overseer` where the seat's layer is
active, when its frontmatter `name` is the seat's name (whatever its body), and lists it under `Removed:`.
A file there without that `name` line stays. The removal is by name, so a hand-written command file that
carries a seat's name goes too; this rule is marked for removal once every repository has synced.

**Removed: `install-roles`.** Agents no longer install user-global. Remove old user-global copies once, so
they do not shadow the repo copies:

```bash
rm -f ~/.claude/commands/{planner,orchestrator,overseer}.md
rm -f ~/.codex/prompts/{planner,orchestrator,overseer}.md
```

Codex no longer reads `~/.codex/prompts/` at all, so those copies are dead files.

There is no user-global agent install. `sync-contract` warns (and changes nothing under `$HOME`) when a
user-global copy exists for an agent this repo ships: `~/.claude/skills/<name>` or
`~/.claude/commands/<name>.md` shadows the repo copy in Claude, and `~/.agents/skills/<name>` duplicates
it in Codex. Remedy: remove it. Claude resolves a same-name duplicate "Enterprise over personal, and
personal over project", so a stale personal copy silently hides the fresh repo copy; Codex shows both in
its skill selectors instead of merging them.

The warning prints under a `Warnings: <n>` count line in the CLI output; it never changes the command's
exit code.

## Migrating off the removed start calls

`create-handoff`, `derive-review` and `restamp` — as MCP tools or CLI subcommands — and the `handoff`
input of `dispatch` are removed, not aliased: a consuming repo's own scripts, prompts or notes that
still name one of them, or the CLI's `--handoff` flag, stop working on the next kb upgrade. `dispatch`
alone starts every kind of run now. This table maps each removed call or input to its replacement:

| Removed call or input | Replaces with |
|---|---|
| `create-handoff` for a slice (MCP or CLI) | `dispatch` with `work_item` + `slice` — writes the handoff and starts the run in one call |
| `create-handoff` for a fix-up | `dispatch` with `work_item` + `fixup_context` — the chain end it repairs is found automatically, never passed |
| `create-handoff` for a job (`redteam`, `research`, `explore_code`) | `dispatch` with a job `mode` and `title`, `acceptance`, `validation` |
| `derive-review` | `dispatch` with `work_item` and `mode: code_review` — derives the review handoff and starts it in one call |
| `restamp` | none: every start stamps its handoff |
| `dispatch` with `handoff` | `dispatch` with `work_item` (or a job `mode`) — there is no caller-supplied handoff path left |
| CLI `--handoff` flag | CLI `--work-item` (or the job-mode flags: `--mode`, `--title`, `--acceptance`, `--validation`) |

A handoff file written before the upgrade and never dispatched is not run by any of these forms: there
is no call left that takes an existing handoff's path. Start that slice again with `dispatch --work-item
--slice`, which writes a fresh handoff and starts the run in the same call.

Run `sync-contract` in every consuming repository after this upgrade, not only in `kb` itself — the
managed block it writes is what tells an agent session in that repo which forms exist now.

## Migrating to the renamed inputs and fields

`wk`, `--wk`, `timeout_secs`, `--timeout-secs`, and every `_secs`-suffixed handoff, config, state and
result name are not aliased either: a consuming repo's own scripts, prompts, or stored config and state
that still name one of them does not get a free ride on the next kb upgrade. This table maps each old
name to its new one:

| Old name | New name | Where it lives |
|---|---|---|
| `dispatch` input `wk` (slice, fix-up, review) and its job input `work_item` (two names for one id) | one input `work_item` | `dispatch` (MCP and CLI) |
| CLI `dispatch --wk` and its job flag `--work-item` | `--work-item` | `dispatch` CLI |
| `reading-list` input `wk`, CLI `reading-list --wk` | `work_item`, `--work-item` | `reading-list` (MCP and CLI) |
| `commit-record` input `wk` | `work_item` | `commit-record` (MCP) |
| `dispatch` input `timeout_secs`, CLI `--timeout-secs` | `worker_timeout_seconds`, `--worker-timeout-seconds` | `dispatch` (MCP and CLI) |
| Handoff field `timeout_secs` | `worker_timeout_seconds` | `wiki/handoffs/HO-*.md` |
| `limits.json` keys `max_worker_timeout_secs`, `default_worker_timeout_secs` | `max_worker_timeout_seconds`, `default_worker_timeout_seconds` | `wiki/.dispatch/limits.json` |
| `state.json` fields `worker_limit_secs`, `configured_limit_secs`, `elapsed_secs`, `heartbeat_age_secs` | `worker_limit_seconds`, `configured_limit_seconds`, `elapsed_seconds`, `heartbeat_age_seconds` | a run's `state.json` |
| `status` result fields `runtimeSecs`, `heartbeatAgeSecs`; `wait-for-run` result field `workerLimitSecs`; its progress tick's `elapsedSecs`, `heartbeatAgeSecs`, `workerLimitSecs` | `runtimeSeconds`, `heartbeatAgeSeconds`, `workerLimitSeconds`, `elapsedSeconds` | the `status` and `wait-for-run` results |

None of the old names are aliased: an old MCP input key is dropped like any unknown key, and an old CLI
flag is ignored like any unknown flag. `wk` alone on `dispatch` leaves no form and is refused
`MISSING_FIELD`; `reading-list` with `wk` returns the list without the work item's docs; a stray
`timeout_secs` leaves the run on the default worker limit instead of raising it.

Rename the `limits.json` keys before the first `dispatch` after the upgrade: a file that carries only
the old keys (`max_worker_timeout_secs`, `default_worker_timeout_secs`) refuses every dispatch
`BAD_RECORD`, because the renamed required cap key is missing. Update the lines of
`wiki/.dispatch/README.md` that name the old keys at the same time, then run `sync-contract`.

A handoff written before the upgrade keeps its `timeout_secs` field, which nothing reads after the
upgrade: a fix-up of a chain whose last delivery was written before the upgrade gives
`worker_timeout_seconds` itself when it needs more than the default worker limit. A run started before
the upgrade reports no worker limit to the new `status` and `wait-for-run`.

## Migrating off per-handoff dispatch branches
<!-- one-branch-text: migration section starts -->

Before this upgrade, every implement delivery landed on its own branch, `dispatch/HO-NNNN`. After it,
a work item builds on one branch, `dispatch/` followed by the work item id, and `dispatch` neither reads
nor builds on a per-handoff branch any more. Before updating kb, merge or abandon every unmerged
`dispatch/HO-NNNN` branch in the repo: `git for-each-ref --no-merged=HEAD 'refs/heads/dispatch/HO-*'`
lists them, and each one is either `merge-delivery`-ready or given up with `abandon-delivery`. After the
update, a `dispatch/HO-NNNN` branch left behind is not read, not built on, and not deleted by anything
here: build its slice again with `dispatch` (`work_item` and `slice`), which starts a fresh chain on the
work item's new one branch, and dispose of the old branch by hand.

Before this upgrade, a stopped run's kept work landed on its own per-run branch,
`salvage/<handoff id>/<run id>`, and a later dispatch of the same handoff restored it into a fresh
clone. After it, kept work lands directly as an `unfinished:` commit on the work item's one branch, and
nothing reads a `salvage/` branch any more: not a resume, not `abandon-delivery`, not the kept-clone
recovery, nothing. So finish kept work before updating kb: `git for-each-ref 'refs/heads/salvage/*'`
lists the `salvage/` branches. For each one whose slice has not yet reached a delivery, run the same
`dispatch` call again on the old kb (`work_item` and `slice`, or with `fixup_context` for a fix-up) and
take it to a delivery; the old kb restores a `salvage/` branch only when its parent is the new run's
base, so when the base has moved since the stop, rebuild the kept tree on the current base first. Do not
split or rewrite a slice row that has kept work: its work then falls outside the slice's write scope.
After the update, a slice whose kept work sat only on a `salvage/` branch starts over from the work
item's chain end; a `salvage/` branch left behind is not read and not deleted by anything here; dispose
of it by hand.

<!-- one-branch-text: migration section ends -->

## MCP Client Setup

If the consuming repo uses native MCP clients, verify the client registration still points to the
chosen `kb` checkout:

```bash
claude mcp list
codex mcp list
```

For strict stdio clients, use direct `node --import ... server.ts` registrations instead of
`npm run wiki:mcp` or `npm run dispatch:mcp`.

## Common Gotchas

- Pulling `kb` is not enough; run `sync-contract` for each consuming repo.
- Do not run `bootstrap` as the normal upgrade step.
- `sync-contract` now refreshes the managed block in `AGENTS.md`/`CLAUDE.md` and merges `.mcp.json`. Content outside the `<!-- BEGIN kb-managed -->` / `<!-- END kb-managed -->` markers is never touched. `kb-dispatch` (block section and `.mcp.json` entry) only appears once `wiki/.dispatch/` exists.
- `wiki create` does not create `HO-*`; handoffs remain dispatch-owned.
- If `sync-contract --check` reports `wiki/.id-state.json`, it means a new prefix will be merged in
  normal mode without resetting existing allocations.
- Use `--mcp-client codex` to get `codex mcp add` commands instead of writing `.mcp.json`.
- Use `--no-agent-instructions` to skip the managed block entirely.
- `merge-delivery`, `abandon-delivery`, `commit-record`, and `stop-run` are MCP-only today —
  `dispatch-cli` does not expose them as subcommands. Use the corresponding `kb-dispatch` MCP tool.
