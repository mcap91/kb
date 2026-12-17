# Install the Dispatch Layer

The dispatch layer adds kb's multi-agent handoff protocol to a repo that already has the wiki layer
([adoption.md](./adoption.md)). Dispatch implies planning: installing dispatch also installs the
[planning layer](./install-planning.md), whether or not you ran `init-planning`.

Dispatch adds:

- the kb-dispatch section of the managed block, and the `kb-dispatch` MCP server entry
- the orchestrator and overseer roles: `/orchestrator` and `/overseer` in Claude Code
  (`.claude/commands/`), `$orchestrator` and `$overseer` in Codex (`.agents/skills/`)
- the handoff template, `wiki/templates/handoff.md`, and the `wiki/handoffs/` directory
- the repo-local config tables in `wiki/.dispatch/`
- `docs/parallel_tests.md`, the parallel test playbook; the kb-dispatch section of the managed block
  points at it

Dispatch runs workers in a bubblewrap jail, so it needs Linux with user namespaces.

Run the commands from the `kb` checkout, with `MY_REPO` set to your repo's absolute path.

## Install

<!-- install-smoke: dispatch -->
```bash
npm run dispatch -- init-dispatch --dir "$MY_REPO"
npm run wiki -- sync-contract --dir "$MY_REPO"
```

`init-dispatch` creates `wiki/.dispatch/`. `sync-contract` then writes the dispatch and planning
surfaces and prints each path. For a Codex repo, add `--mcp-client codex` to the `sync-contract`
command and run the `codex mcp add kb-dispatch ...` command it prints.

`init-dispatch` writes each config file only if it is absent:

- `wiki/.dispatch/models.json` -- model slug to backend + provider `model_id` (starts blank `{}`)
- `wiki/.dispatch/backends.json` -- backend name to family/base_url/api_key_env (starts blank `{}`); no
  secrets path lives here
- `wiki/.dispatch/profiles.json` -- credential profiles: variable names only, no paths (starts
  `{"schema_version": 1}`)
- `wiki/.dispatch/README.md` -- reference docs for the tables above, including example entries

Edit `models.json` and `backends.json` to register at least one model/backend pair before dispatching
(see the generated README for the shape). A local model server (Ollama, vLLM) is just a `pi`-family
backend entry pointed at a `base_url`.

Also register at least one validation command in `wiki/.dispatch/validation.json` (shape in
docs/dispatch-protocol.md "Host Validation Evidence"): without one, `merge-delivery` refuses
`NO_VALIDATION_REGISTRY` unless an operator overrides.

### Host config (`host.json`)

Secrets paths and backend reachability live outside every repo, in one host-local `host.json`,
in the kb-dispatch config dir (`$XDG_CONFIG_HOME/kb-dispatch/`, else `~/.config/kb-dispatch/`) --
shared by every repo that host dispatches. `init-dispatch` writes it once, when absent, as an
empty, valid skeleton:

```json
{
  "schema_version": 1,
  "backends": {},
  "profiles": {}
}
```

Fill it in with where each backend's key and each profile's variables live:

```json
{
  "schema_version": 1,
  "backends": { "openrouter": { "secrets_file": "~/.secrets/dispatch.env" } },
  "profiles": { "aws": { "AWS_ACCESS_KEY_ID": "~/.secrets/aws.env" } }
}
```

A backend entry's `secrets_file` is a path, or `null` for a backend that needs no key. A leading `~/`
expands against this host's home directory; every other path must be absolute. Backend and profile
names in `host.json` are shared by every repo on this host: one name means one secrets file, for every
repo that dispatches here. Every backend a repo's `backends.json` names must be listed here too, with
`secrets_file: null` when it needs no key -- a backend absent from `host.json` refuses
`BACKEND_NOT_CONFIGURED`, even a keyless one, because presence IS the reachability fact.

The optional `mounts` table declares data roots a handoff may name instead of writing an absolute host
path (a committed handoff whose mounts live under the home folder then carries no machine-specific
bytes): `{ "dataset": { "path": "~/data/dataset", "access": "ro" } }`. A handoff writes
`host:<name>` or `host:<name>/<sub path>` in `data_mounts`/`export_mounts`; admission resolves the
name against THIS host's table at dispatch time, so the same committed handoff works on every host
that lists the name. An unconfigured name refuses `MOUNT_NOT_CONFIGURED`; see
docs/dispatch-protocol.md "Host config". Update kb on every host before adding a `mounts` key: an
older kb refuses it as an unknown key. Absolute mount entries still work and are deprecated; a later
change refuses them.

`check-environment --dir "$MY_REPO"` reports this file's path, whether it exists, and -- compared
against that repo's own `wiki/.dispatch/` tables -- every backend and profile it does not yet cover, so
you can see what to add before relying on it.

### New-machine setup

On a host that has never dispatched before, in order:

```bash
git clone <kb-repo-url> && cd kb && npm install
npm run wiki -- bootstrap --dir "$MY_REPO" --repo <org>/<name>
mkdir -p ~/.secrets && printf 'OPENROUTER_API_KEY=...\n' > ~/.secrets/dispatch.env
npm run dispatch -- init-dispatch --dir "$MY_REPO"
# fill in $XDG_CONFIG_HOME/kb-dispatch/host.json (else ~/.config/kb-dispatch/host.json)
npm run dispatch -- check-environment --dir "$MY_REPO"
```

`check-environment`'s `hostConfig` report confirms every backend/profile this repo's tables name is
now covered before the first real dispatch.

## Remove

Move `wiki/.dispatch/` out of `wiki/`, then sync. Move it, do not delete it: it holds the config tables
you edited.

```bash
mv "$MY_REPO/wiki/.dispatch" "$MY_REPO/dispatch-config-backup"
npm run wiki -- sync-contract --dir "$MY_REPO"
```

Sync removes the dispatch and planning surfaces and lists each one under `Removed:`. It never deletes
`wiki/handoffs/` or the records in it. To keep the planning layer, run `init-planning` before the sync
([install-planning.md](./install-planning.md)).

## Using dispatch

The Dispatch Protocol enables reviewed multi-agent handoff workflows (see
[docs/dispatch-protocol.md](./dispatch-protocol.md) for the full technical reference). `dispatch` is one
atomic, gated call — admission, clone, jail, worker, delivery, and capture all happen inside a single
`dispatch` invocation. There is no separate global operator registry and no pre-launch review-token step;
dispatch config is repo-local, under the consuming repo's own `wiki/.dispatch/`.

### 1. Check the Host

Probe bubblewrap/container/writability facts before your first dispatch:

```
npm run dispatch -- check-environment --dir "$MY_REPO"
```

`dispatch` gates every call on the same live bubblewrap probe (does the binary run, does a
`--unshare-user` round trip succeed); `check-environment` runs that identical probe on demand plus
informational container detection and the host-config coverage report above, so you can see what a
real `dispatch` call will do on this host.

If a host cannot satisfy the required bubblewrap capability, the right response depends on the host. On
a **shared / multi-tenant** host (workstation, shared VM), treat it as a host problem: the kernel sandbox
is a real boundary, so prefer fixing the host and do not weaken permissions to work around it. On a
**single-tenant container pod** (Saturn Cloud, Posit, generic Kubernetes), bubblewrap cannot run and
cannot be fixed from inside the pod — `dispatch` fails closed with `NO_ISOLATION_ROUTE` there. `kb` does
not ship a weaker-permission fallback profile by default.

### 2. Write a Handoff

An implement handoff is generated from a slice of a work item. The work item declares a
`## Slices` table in its body (one row is enough: `id`, `title`, `write_scope`, `depends_on`,
`validation`, `status`) and an `## Objective` and `## Acceptance criteria` list; a work item with
several rows also gives each slice a `### Slice <id>` section. Generate the handoff from the row:

```
npm run dispatch -- create-handoff --dir "$MY_REPO" --subject "Authentication" --allowed-agents codex,claude --wk WK-NNNN --slice s1
```

This writes `wiki/handoffs/HO-XXXX.md` with the title, `write_scope`, `validation`, objective and
acceptance taken from the work item. `dispatch` refuses an `implement` handoff whose `work_item`
or `slice` row does not exist. `code_review`, `redteam`, `research` and `explore_code` handoffs take
explicit fields instead (`--title`, `--mode`, `--acceptance`, `--validation`).

The handoff holds:

- `allowed_agents`
- `mode`: `implement`, `code_review`, `redteam`, `research`, or `explore_code`
- `write_scope`
- `## Read First`
- `## Objective`
- `## Constraints`
- `## Expected Output`
- `## Context`

`write_scope` entries may be file paths or directory paths, repo-relative. Only `implement` mode may
deliver a commit; `code_review`/`redteam`/`research`/`explore_code` must carry an empty `write_scope` and never gain
write authority inside the jail regardless of what the HO asks for.

### 3. Dispatch and Wait

Run the handoff through the v2 pipeline:

```
npm run dispatch -- dispatch --dir "$MY_REPO" --handoff wiki/handoffs/HO-0001.md
```

`dispatch` always runs in the background and returns a `runId` immediately. Wait for it to reach a
terminal status:

```
npm run dispatch -- wait-for-run --dir "$MY_REPO" --run-id RUN-<uuid>
```

For `implement` mode, a successful run lands a scope-checked commit onto `refs/heads/dispatch/HO-XXXX`
and writes the result to `wiki/handoffs/HO-XXXX.response.md` (both auto-committed). Advisory modes
(`code_review`/`redteam`/`research`/`explore_code`) never deliver a commit — the worker's response is the deliverable.

If admission fails, `dispatch` refuses synchronously, before any worker spawns, with a structured
refusal code (`MISSING_WRITE_SCOPE`, `DIRTY_REPO`, `NO_ISOLATION_ROUTE`, and others — see
[docs/dispatch-protocol.md](./dispatch-protocol.md#refusal-codes)).

### Consultation Handoffs

Use the existing handoff schema for advice or design review:

- `mode: code_review`
- `write_scope: []`
- put questions and decision context in `## Objective` and `## Context`
- ask for short answers, rationale, risks, and recommended plan adjustments in `## Expected Output`

Do not add a separate `consult` mode. HOs are route-neutral packets: they can be read manually or
dispatched through the pipeline. With `write_scope: []`, the worker gets no write authority regardless
of what the HO asks for.

### Claude print mode and plan limits

The default dispatch `claude` backend uses Claude Code print mode (`claude -p`). When you sign in with a
Claude plan, `claude -p` and the Agent SDK draw from the same subscription limits as interactive use, so
dispatch-launched Claude workers spend the same five-hour and weekly windows as your own sessions.

Anthropic announced a move of this usage to separate Agent SDK credits for June 15, 2026, and paused it
on that day. Since October 7, 2026, Max, Ultra and Team plans include monthly API credits. They apply
only when you run with an API key from a linked Claude Console organization, not with a plan login. An
`ANTHROPIC_API_KEY` in the environment switches `claude -p` to that key and its billing.

Source: <https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan>,
read 2026-12-15 (page last updated 2026-10-30). Read it again before you rely on this section: the rule
has changed once and may change again.

Local models such as Qwen/Ollama should be registered as a `pi`-family entry in `wiki/.dispatch/backends.json`
pointed at the local server's `base_url` — there is no separate pluggable-agent-wrapper mechanism.

### Status and Cleanup

Check dispatch state:

```
npm run dispatch -- status --dir "$MY_REPO"
```

`status` returns active runs (model, delivery status, branch, heartbeat age, log tail) plus the 10 most
recent terminal runs. Use that output to decide whether to call `wait-for-run` or continue other work.

Clean up stale state (orphan run/review directories past the retention window, stale/expired tokens):

```
npm run dispatch -- cleanup --dir "$MY_REPO"
```


## MCP Tools

Dispatch MCP exposes:

- `init-dispatch`
- `check-environment`
- `create-handoff`
- `dispatch`
- `status`
- `cleanup`
- `derive-review`
- `merge-delivery`
- `abandon-delivery`
- `restamp`
- `commit-record`
- `stop-run`

`dispatch` always runs in background mode: the tool returns a `runId` immediately, plus a `watch`
command to poll for terminal status. `wait-for-run` and `init-dispatch` are also available as
`dispatch-cli` subcommands; `derive-review`, `merge-delivery`, `abandon-delivery`, `commit-record`, and
`stop-run` are MCP-only today.

Typical MCP dispatch workflow (see [docs/dispatch-protocol.md](./dispatch-protocol.md#post-run-lifecycle-tools-wk-0132)
for the full orchestration recipe):

1. Create or reuse a `wiki/handoffs/HO-*.md` with `create-handoff`.
2. Dispatch it; background mode returns `runId` and a `watch` command.
3. Poll or wait for terminal status, then read `wiki/handoffs/HO-XXXX.response.md`.
4. Repeat steps 1 to 3 for each slice of the work item; `create-handoff` chains each later slice on the last delivery.
5. After the last slice, derive one `code_review` HO for the whole chain with `derive-review` on the last HO, dispatch it the same way, and read its response doc.
6. Judge every finding, then merge the chain once with `merge-delivery` on the last HO.

Each wiki or dispatch tool call accepts a `dir` parameter to target a consuming repo.
