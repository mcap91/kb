# Dispatch Protocol Reference

Technical reference for the `kb` Dispatch Protocol — a v2 multi-agent handoff system (DEC-0007).
`dispatch` is one atomic, gated call: admission → clone → jail → worker → delivery → capture. There is
no pre-launch human review step and no separate review/launch token lifecycle — every check that used
to gate a *launch* now gates the single `dispatch` call itself, at the time it runs.

## Trust Model

- **Operator-owned (trusted):** repo-local dispatch config (`wiki/.dispatch/models.json`,
  `backends.json`, `profiles.json`), the host-local host config (`host.json`, see "Host config"
  below) that names the secrets files each `inject` variable and each backend's `api_key_env` is read
  from, and the `dir`/`model`/`backend`/`effort` call parameters (never HO-authored — see "Handoff (HO)
  Format" below).
- **Untrusted input:** the HO-\* handoff document itself (`wiki/handoffs/HO-XXXX.md`) and everything a
  worker produces (its response text, any file mutations, the recovery block it emits).

There is no separate review step and no operator config directory to trust ahead of time — the
admission gate (below) re-validates every HO on every `dispatch` call, and the two-wall containment
model (below) bounds what an untrusted worker can see or reach regardless of what the HO asked for.

## Handoff (HO) Format

Handoffs are markdown files with YAML frontmatter at `wiki/handoffs/HO-XXXX.md`. `dispatch`
(CLI or MCP) allocates the next id and renders the file — for a slice, a fix-up, a review or a job —
then starts the run in the same call. The
canonical result document lives alongside it at `wiki/handoffs/HO-XXXX.response.md`, written by the
pipeline after the run (see "Capture and Provenance").

### Generating an HO from a slice row

An `implement` handoff is always generated from a slice of a work item, and a work item that is built
declares a `## Slices` table; one row is enough. `dispatch --work-item WK-NNNN --slice s1` (MCP: `work_item`,
`slice`) reads the row and the work item, writes the HO, and starts the run in the same call. A
hand-specified `implement` handoff (explicit `title`, `acceptance`, `validation`) is refused at
authoring, and `dispatch` refuses one whose `slice` is not a row of its work item. The explicit-fields
path stays for `redteam`, `research` and `explore_code`. `write_scope` and `validation` come from the
row; `read_first` is the row's files that exist at generation time (a new slice's files do not exist
yet, and admission refuses a missing `read_first` path) plus the work item path, then kb's default
reading list, the repository's `implement` standing docs and the work item's `docs` entries
("Reading lists" below) — each path once, in the order listed; `title` defaults to
the row title and `mode` to `implement`; `work_item` and `slice` are recorded. A fix-up of the slice
carries the same list, built the same way.

A work item builds on one branch, `dispatch/<work item>`. For a slice that is not a fix-up, `dispatch`
finds that branch itself: when it exists and is unmerged with `HEAD`, it is the chain end; a branch
whose commits are all reachable from `HEAD` counts as no branch. It sets `base_ref` to
`dispatch/<work item>` when a chain end exists, or no `base_ref` when the work item has no unmerged
delivery; a caller-given `base_ref` is accepted only when it equals that value, and refused
`INVALID_HANDOFF` otherwise. It then refuses `SLICE_NOT_READY` in five cases: `dependency_undelivered`,
when a `depends_on` row of the slice has no delivery in the chain (or a `depends_on` cycle);
`already_delivered`, when the requested row is already delivered — by a chain member, or by a delivery
merged into `HEAD` — naming the delivering handoff; `head_not_green`, when the chain head's last
delivery's host validation did not pass; `no_head_evidence`, when this machine holds no delivered run of
the head or its evidence cannot be produced; and `conflicts_with_head`, when a trial merge of the chain
end with `HEAD` conflicts, naming every conflicted path and `dispatch` with `work_item` and
`resolve_conflicts: true` as the way out (see "Resolving a conflict with HEAD" below), never
`abandon-delivery` and never the operator.
Before any of those checks, and before any handoff file is written, every acceptance item of the slice
is checked for a test-evidence clause: one that starts (`Check: test `) but does not match the required
form refuses `BAD_RECORD`, naming the item. When the chain end's own delivery carries no unfinished tail,
`dispatch` also refuses `SLICE_NOT_READY` (`evidence_unmet`) for the next slice when a named test of that
delivery's acceptance items is missing or failing in its host validation evidence; the next step is to
dispatch the chain end's slice again with `resume: true` (see "Host Validation Evidence" below). When
the delivering handoff named by `already_delivered` is the chain end's own delivery, the next step names
the way on: `dispatch` it again with `resume: true` when the slice is unfinished (see "Resuming the chain
end's delivery" below); a change to work an earlier chain member delivered, or that merged into `HEAD`, is
a fix-up (or, once merged, an operator decision) as before. A row
counts as delivered by a delivery — in the chain or already
merged into `HEAD` — never by its own status cell; a row with a closed status is not required. A
chain-head lookup outside a
git repository, or one that otherwise cannot run, refuses `LOOKUP_FAILED`. The head's host validation
evidence is read once from its stored file when that file is for the head's own DELIVERY commit — the
commit `hoId`'s own `dispatch:` subject names, never a kept commit sitting above it when the branch has
since been reopened (below) — pass or fail, it
is never run again, with one exception: a stored red whose failed steps all timed out (never a claim about
the code) is run again once, the same way as when no stored result exists, and the new result decides the
call; a refusal for a head that times out again names the timeout, never a fix-up. It is produced once, the
same way, when no such stored result exists. A fix-up call
(`fixup_context` given) runs its own chain checks instead: it finds the work item's chain end the same
way, refuses `INVALID_HANDOFF` when the work item has no unmerged delivery or when `base_ref` does not
equal `dispatch/<work item>` (naming the chain end), then walks the chain and refuses `FIXUP_LIMIT`
when it already holds `MAX_FIXUPS_PER_CHAIN` (three) fix-ups, naming each of them and the limit, then
runs the same trial merge of the chain end with `HEAD` and refuses `SLICE_NOT_READY` with
`conflicts_with_head` on a conflict, exactly as the later-slice path does (see "Resolving a conflict
with HEAD" below for the way out).

`objective` and `acceptance` come from the slice's own section in the work item, a `### Slice <id>`
heading that ends at the next heading of level 3 or higher. The text before its `#### Acceptance`
heading is the task; the list items under it are the acceptance. The objective starts with one
generated paragraph that names the slice, its title and the work item, says to build this slice only,
and lists the other slices by id and title as out of scope; then comes the task text verbatim, then
`Work item objective, for context only:` and the `## Objective` text unchanged. The acceptance is the
slice's items verbatim and nothing else: no generated item, none from the work item. The planner
writes the section once; code copies it.

With no such section, a table with one row means the slice is the whole work item: `objective` is
the `## Objective` text and `acceptance` the `## Acceptance criteria` items. A table with several rows
is refused, because a row alone does not say which part of the work item the slice builds.

### Starting a direct build with one call

`dispatch` (CLI and MCP) takes one of four forms: `work_item` alone for a slice; `work_item` with
`fixup_context` for a fix-up; `work_item` with `mode: code_review` for a review; or a job `mode` (`redteam`,
`research` or `explore_code`) with `title`, `acceptance` and `validation` for a job with no work item of
its own. Every form writes a brand-new handoff and starts its run in the same call; neither `work_item` nor a
job `mode` given is refused `MISSING_FIELD`, naming the four forms.

With `work_item` alone, it reads the work item's `## Slices` table the same way the slice-row generation above
describes, writes the handoff from the named row (or the table's one row when `slice` is omitted), then
starts the run — one call builds a one-row work item end to end, through the same gates a slice chain
passes: the jail, host validation, a code review, a judgment per finding, the fix-up count,
`merge-delivery`. Every refusal writing that row can give is given here too — `MISSING_FIELD` when the
table has several rows and no `slice` is given, listing the row ids; `SLICE_NOT_READY` when the row is
already delivered. A refusal after the handoff is written (an unknown model, `ACTIVE_RUN_EXISTS`, an
admission refusal), before a controller was spawned, removes the file; `allocate` can hand the handoff id
it used out again. Once a controller was spawned, the file stays instead, as the record of that run,
whatever the start gate says — the refusal names the handoff id and the run id and says the run may
still be live (`status`, `stop-run`). A job-only field (`title`,
`acceptance`, `validation`, `objective`, `context`, `constraints`, `expected_output`, `read_first`)
given on `work_item` or `mode: code_review` is refused `INVALID_HANDOFF`, naming every one given.

`work_item` with `fixup_context` is a fix-up of the work item's last unmerged delivery instead of a new slice
build: `dispatch` finds the `base_ref` it repairs itself (the work item's one branch,
`dispatch/<work item>`) and never takes it as an input; a work item with no unmerged delivery is
refused `INVALID_HANDOFF`, the message saying it has no unmerged delivery to fix. Every other fix-up
refusal comes from the same slice-writing path, with the same code — `FIXUP_LIMIT`; `SLICE_NOT_READY`,
including `conflicts_with_head`; `MISSING_FIELD` when the table has several rows
and no `slice` is given. `fixup_context` without `work_item` is refused `INVALID_HANDOFF`, naming both; a blank
`fixup_context` is refused `MISSING_FIELD`, naming it. Grants (`credentials`, `web`, `runtime_envs`,
`data_mounts`, `export_mounts`, `worker_timeout_seconds`) follow one rule for a fix-up: one given here, even empty
or false, replaces the copied value whole; one omitted is copied from the handoff the fix-up repairs.
`vars` is written into a slice or fix-up handoff the same way: a fix-up copies it from the handoff it
repairs when omitted, and a slice build (no `fixup_context`) takes it directly.

`work_item` with `mode: code_review` starts a code review of the work item's own chain end instead of a slice or
fix-up build: `dispatch` finds the chain end itself (the work item's one branch, `dispatch/<work item>`),
derives the review handoff for it, then starts that run in the same call — one call where writing the
review and starting it took two before this slice. The whole-chain/fix-up split, the range, the evidence,
and the `SLICES_UNDELIVERED`, `SLICE_NOT_READY` (`conflicts_with_head`), and already-covered-head
refusals all stay the review derivation's own, with the same codes; the chain-end lookup and the launch
are the only parts `dispatch` adds. A work item with no unmerged delivery at all is refused `BAD_RECORD`,
naming the work item and saying it has nothing unmerged to review, and writes no file. The call
waits for its own validation run — reusing the delivery's stored passing evidence, or running the
registered commands when none matches, bounded by the registry's own limits (the setup's and each
command's `timeout_ms` in `wiki/.dispatch/validation.json`) — before the review handoff is written and
its run started; the reviewer starts whether that evidence is green or red. `mode: code_review`'s only
other inputs are `work_item`, `model`, `backend`, `effort`, `preflight` and `verbose`: `slice`, `fixup_context`,
`vars`, or any grant given with it is refused `INVALID_HANDOFF`, naming every one given, because a
review's envelope comes from the implement handoff it reviews, never from this call. No `work_item` is refused
`MISSING_FIELD`, naming `work_item`. A refusal after the review handoff is written, before a controller
was spawned, removes it, the same as any other form (once a controller was spawned, the file stays
instead, as that run's own record); a second call writes a new review handoff.

A job `mode` (`redteam`, `research` or `explore_code`) writes the handoff for the same `title`,
`acceptance`, `validation` and optional fields (`objective`, `context`, `constraints`, `expected_output`,
`read_first`, `work_item`, `vars`, the grants), then starts it the same way. It takes no `slice` or
`fixup_context`: any given is refused `INVALID_HANDOFF`, naming every one given; a job names a linked
work item, if any, with `work_item`. A job `mode` missing `title`, `acceptance` or
`validation` is refused `MISSING_FIELD`, naming the missing inputs; every other refusal admission gives
for it (for example `ENVELOPE_EXCEEDS_MODE` for `web: true` on `explore_code`, or for `runtime_envs`) is
given here too, with the same code. A refusal after the write, before a controller was spawned,
removes the handoff file, as for every other form; once a controller was spawned, the file stays
instead, as that run's own record.

Every successful `dispatch` result carries `handoffRelativePath`, the repository-relative path of the
handoff the run uses, and `writeScope`, the write scope written into it — except a `mode: code_review`
call, which carries no `writeScope`; instead its result carries `review`, holding what the review
derivation itself returns besides the handoff identifiers: `hostValidation`, `evidenceRelativePath`,
`kind`, `range`, `earlierReviewId` when there is one, and `droppedReadFirst`. The MCP server adds its
scope-overlap warnings to a `writeScope` result under the same `warnings` key.

`--worker-timeout-seconds <n>` (MCP: `worker_timeout_seconds`) writes the `worker_timeout_seconds` field on either path; it must be
a positive integer, and `dispatch` refuses anything else.

An acceptance item, in a slice section or the work item list, is a top-level list entry (`-`, `*`, `1.` or `1)`, with an optional `[ ]`/`[x]`
box). The lines indented under it (wrapped text, sub-bullets, a fenced block) belong to it and are
joined with single spaces; a sub-bullet loses its marker. Lines inside a fenced block are never
items. Any other non-blank text in the section is refused, naming the line.

`dispatch` refuses, writing nothing, when `mode` is `implement` and `work_item` and `slice` are not both
given, when `work_item` or `slice` is given without the other, the work
item or the slice id does not exist, the work item has no `## Slices` table, the work item has no
`## Objective` text, the slice has no section and the table has several rows, a slice section has no
task text, no `#### Acceptance` heading or no items, the criteria text is not parseable (a one-row
table reads the `## Acceptance criteria` items), the row has an empty validation
cell, or any derived field (`write_scope`, `read_first`,
`objective`, `acceptance`, `validation`) is also passed. Editing the work item or the row after
generation trips the Base Drift Gate at the next `dispatch` call; it always writes a fresh handoff
rather than reusing the old one.

A fix-up is `dispatch` with `work_item`, `slice` and `fixup_context` (`slice` may be left out only when the
table has one row); `dispatch` finds the `base_ref` it repairs itself (the work item's chain end) and
never takes it as an input. The written handoff carries the
slice row's write scope. Its objective says the slice is already built on `base_ref`, that the task is
to fix what the handoff's `fixup_context` lists (the worker's prompt shows it under a "Findings to fix"
heading) (each fix with a test that fails before the fix and passes after it), carries the authoring
rules' sentence on a stale test, and says that the branch must still satisfy the slice text, which
follows as the standing spec. Two acceptance items are appended to the slice's own list instead of one:
each finding is fixed with such a test, and each changed assertion is listed old and new in the report.
The findings section does not widen the write scope or grant any other authority. A fix-up that must
touch a file outside the row needs the row widened first.

A fix-up's `base_ref` always matches `dispatch/<work item>`, the work item's one branch; `dispatch` reads
the newest delivery's handoff on that branch (`wiki/handoffs/<its id>.md`) from the working tree and
copies `runtime_envs`, `vars`, `data_mounts`, `export_mounts`, `credentials`, `web` and
`worker_timeout_seconds` from it, field by field, for every one of those seven fields the fix-up call
leaves unset. A field the call does give — including `[]` or `false` — is
written whole instead, never merged with the original's value. A chain end of the wrong shape, or naming
a handoff file that does not exist or fails to parse, is refused before any id is allocated or file
written. This copy happens when the fix-up's handoff is written, not again; it re-runs no admission
check, so a copied grant that conflicts with an explicit one (credentials together with `web: true`,
say) is refused at dispatch, same as any other handoff.

### Resolving a conflict with HEAD

A work item's chain end can stop merging with `HEAD` cleanly while it is still unmerged — another
work item's chain landed first and touched the same lines. This is the one home for how that is
resolved; every other mention of `conflicts_with_head` in this reference points back here. The way
out is `dispatch` with `work_item` alone and `resolve_conflicts: true`, never `abandon-delivery` and
never the operator: every refusal for a conflict with `HEAD` — a later slice, a fix-up, a review,
dispatch admission of a chained handoff, and `merge-delivery`'s own conflict checks — names this call
as its next step.

`resolve_conflicts: true` takes `work_item` alone; `slice`, `fixup_context`, `resume`, `mode` or any
job-only field given with it is refused `INVALID_HANDOFF`, naming both. It finds the work item's chain
end, trial-merges `HEAD` into it, and refuses `INVALID_HANDOFF` when there is no unmerged delivery to
resolve or when that trial merge is already clean (nothing to resolve) — writing no handoff either
way. A non-empty unfinished tail refuses the same unfinished-work gate every other action on the
chain hits (`SLICE_NOT_READY`, `unfinished_work`): a resolution never runs ahead of kept work.
`wiki/.dispatch/limits.json`'s `max_conflict_resolutions_per_chain` caps how many resolutions a work
item's unmerged chain may hold: one more past it refuses `SLICE_NOT_READY` with `detail.reason`
`resolution_limit`, naming each held resolution and the limit in force. Absent file, or the key
absent, the limit is `MAX_CONFLICT_RESOLUTIONS_PER_CHAIN` (three, work-item-chain.ts). A resolution
never counts toward `max_fixups_per_chain`, and a fix-up never counts toward this limit.

The written handoff is `mode: implement` with no `slice` and no `fixup_context`; `write_scope` is
exactly the trial merge's conflicted paths (never a row's own write scope); `merge_head` (a new
optional field, a full commit sha — see "Optional fields" below) is the `HEAD` commit it merges, and
`base_ref` is the chain end. The worker runs in the jail from git's own merge of `HEAD` into the chain
end (the conflict markers already written into the conflicted paths), edits only those paths to
resolve them, and its delivery is refused `refused_out_of_scope` if it touches any other path or
leaves a real conflict-marker block (`<<<<<<<`/`>>>>>>>`) in a conflicted path, naming the cause
(`conflict_markers`) so the resume note reads correctly even though the path is inside `write_scope`.
A clean delivery lands as one commit on `dispatch/<work item>` whose two parents are the chain end and
`merge_head`; the chain end then merges clean with that `HEAD`, host validation runs on the merged
tree, and a later slice, a fix-up or a review chains on the resolution exactly as on any other
delivery. `merge-delivery` needs a review that covers the resolution before it merges, the same as any
other chain member.

Resuming kept work is exempt from `conflicts_with_head`: a dispatch that resumes an unfinished tail of
the same slice and kind (and `resume: true`, which turns the chain end's delivery back into kept work
first — see "Resuming the chain end's delivery" below) is not refused for a conflict with `HEAD`, at
authoring or at admission — only a later slice, a fix-up, a review or a fresh chained handoff is. The
built work stays on the chain either way; nothing is ever abandoned and rebuilt to clear a conflict.

### Required fields

| Field | Type | Notes |
|-------|------|-------|
| `id` | string | Must match the filename (`HO-0012.md` → `id: "HO-0012"`) |
| `title` | string | |
| `mode` | enum | `implement` \| `code_review` \| `redteam` \| `research` — see "Modes and the Envelope" |
| `write_scope` | string[] | May be `[]`; non-empty is required for `implement` (admission gate, not parse-time) |
| `acceptance` | string[] | Non-empty |
| `validation` | string[] | Non-empty |
| `status` | string | Free-form; not gated by admission |

### Optional fields

| Field | Type | Notes |
|-------|------|-------|
| `base_ref` | string \| null | `null` = fresh HEAD; otherwise must start with `dispatch/` and name an existing ref (chained review/fix-up HOs) |
| `base_sha` / `base_wiki_sha` | string | Authoring-time commit stamps — see "Base Drift Gate" |
| `slice` | string | Slice row id (e.g. `s1`) of the work item's `## Slices` table this HO was generated from; set by `dispatch --work-item --slice`; required for `mode: implement`, and admission refuses an `implement` HO whose `slice` is not a row of its work item |
| `reviewed_run` | string | Run id a `code_review` HO targets. Must be a dispatch run id (`RUN-<uuid>`); anything else is `BAD_RECORD` at parse |
| `reviewed_sha` | string | Delivery-branch commit a derived `code_review` HO was derived for (full sha; anything else is `BAD_RECORD` at parse). Dispatch refuses unless `base_ref` resolves to it; `merge-delivery` accepts a head past it only when every later commit is a fix-up delivery |
| `web` | boolean | Default `false`. Opens the jail's forwarder to the public internet; on a `research` run it also grants the harness's own web tools (Claude `WebSearch` and `WebFetch`, Codex live search; Pi has no web tool and reaches the web through the forwarder with its shell instead). Never allowed for `code_review`, `redteam` or `explore_code` |
| `credentials` | string[] | Names from `wiki/.dispatch/profiles.json`. Mutually exclusive with `web: true` |
| `data_mounts` / `export_mounts` | string[] | Absolute host paths *outside* the repo root, bound `ro` / `rw` into the jail. Must already exist. Or a host-config reference — `host:<name>` or `host:<name>/<sub path>` — naming a root declared in this host's `host.json` `mounts` table; admission resolves it to an absolute path before the same rules apply, and committed files keep the literal `host:` text (see "Host config"). Absolute entries are deprecated: a later change refuses them, so write new handoffs in the `host:` form |
| `runtime_envs` | string[] | Absolute paths to pre-installed runtime env roots (e.g. a conda/mamba env), implement-mode only — see "Runtime Env Projection" below |
| `read_first` | string[] | Repo-relative paths; each must exist where the worker reads it at dispatch time (`MISSING_READ_FIRST`; see "Where read_first resolves") |
| `vars` | string[] | `"KEY=value"` non-secret literal env for the worker |
| `fixup_context` | string | The review findings (or red-test failure) a fix-up repairs, injected verbatim; needs `base_ref`. An implement handoff renders them as the task of the fix-up; they grant no write scope or other authority. `dispatch --fixup-context` writes it as a one-line JSON string, so any text survives. The rules for writing it are in the `fixup_context` input description of the `dispatch` tool and in `dispatch --help` |
| `work_item` | string | `WK-####`; required for `mode: implement`, and its `wiki/issues/<id>.md` must exist and declare the HO's `slice` |
| `merge_head` | string | Full commit sha a resolution's delivery merged into the chain end — the second parent of its `dispatch:` commit; set only by `dispatch ... resolve_conflicts: true` (see "Resolving a conflict with HEAD" above). Never author-set |
| `worker_timeout_seconds` | integer | Positive integer; overrides the pipeline's worker watchdog. Absent = the repo's `limits.json` `default_worker_timeout_seconds`, else the built-in 3600s default. Refused above the operator cap (`WORKER_TIMEOUT_EXCEEDS_CAP`; see "Model and Backend Configuration") — never clamped |

### Written back by the pipeline after a run

`run_id`, `agent`, `model`, `enforced`, `isolation_backend`, `credentials_granted`, `branch`,
`response` — merged into the HO's own frontmatter in place (existing keys updated, new keys appended);
never author-set inputs.

## Modes and the Envelope

Five mode ceilings (DEC-0007 D4); a handoff may narrow a ceiling, never widen it:

| Mode | `write_scope` | `web` | Delivers a commit? |
|------|---------------|-------|---------------------|
| `implement` | required, non-empty | opt-in | yes — scope-checked commit onto `dispatch/<work item>` |
| `code_review` | must be empty | never | no — response only |
| `redteam` | must be empty | never | no — response only |
| `research` | must be empty | opt-in | no — response only; never emits the recovery block (prose only) |
| `explore_code` | must be empty | never | no — response only; read-only codebase investigation |

`code_review`/`redteam`/`research`/`explore_code` are advisory: the worker gets no write authority in the jail
regardless of what it attempts, and any stray mutation is discarded with a warning rather than fed
into delivery.

A work item's build chain is implement (each slice in turn, chained on the last), one code_review of the whole chain, merge. A redteam runs against a plan or spec
before the build, or on the operator's order; it is not a step of a build chain.

The implement worker's prompt tells it to finish the task and stop unfinished only for a named
missing or contradictory fact of the assignment, reporting `scope_insufficient`, `dependency_missing`
or `spec_unclear` (the recovery-block schema keeps `partial_progress` and `resource_limit` valid, but
the implement prompt no longer offers them — remaining work, however large, is never a reason to
stop). Its prompt also carries a `### This run` section, written entirely by the pipeline, naming:
the effective worker timeout in seconds and its source (`handoff worker_timeout_seconds`,
`limits.json default_worker_timeout_seconds`, or `built-in default`), plus the UTC clock time by
which the watchdog will not yet have stopped it; the model as `<backend>/<model id>`; the harness
backend family (`pi`, `claude`, or `codex`); the effort passed to the run, or that none is set; the
commands `wiki/.dispatch/validation.json` registers (or that none is registered, so the merge needs
an operator's override); and the work item's fix-up limit (`max_fixups_per_chain`, defaulting to
`MAX_FIXUPS_PER_CHAIN`). No handoff field, seat, or prose supplies any of these values. A worker's own
recovery block is diagnostic evidence only — code never reads it to decide the run's outcome.

## Admission Gate

Every `dispatch` call runs the same checks, in order, failing closed on the first violation. Nothing
here is a persisted review state — it all re-runs, every time, against the live repo.

| Check | Refusal code |
|-------|--------------|
| Handoff parses (required fields, valid `mode`) | `BAD_RECORD` |
| `write_scope` empty outside `implement`, or `web: true` for `code_review`/`redteam`/`explore_code` | `ENVELOPE_EXCEEDS_MODE` |
| `implement` with empty `write_scope` | `MISSING_WRITE_SCOPE` |
| Every `write_scope` entry is repo-relative and resolves inside the repo; no entry has a `.git` path segment or resolves (plain string form, `""`/`.`/`./`/`/`) to the repo root; resolving the entry through its nearest EXISTING ancestor's realpath (joined with the not-yet-existing remainder) must not land on the repo root or touch `.git` either — for every family, naming only the entry, and before anything is created from it; an entry whose trailing slash disagrees with its existing path (a directory without `/`, a file with one) — checked on the clone before the skeleton is created, and at authoring and admission for a handoff with no `base_ref` | `STALE_WRITE_SCOPE` |
| No `write_scope` entry is at or under a path the jail masks (`.env` or `.claude` at the repo root), as written or through a symlinked ancestor: a worker's write there lands in the mask and never reaches delivery. Checked with the entry-shape rule, at authoring and again at dispatch. Make such a change as a host step in the work item, outside dispatch. No entry is gitignored either: delivery's `git add -A` never stages it (checked at dispatch). | `WRITE_SCOPE_UNCAPTURABLE` |
| Every `read_first` entry exists — in the `base_ref` tree for a chained HO's entries (wiki entries too when `wiki/` is tracked by the repo), else in the working tree | `MISSING_READ_FIRST` |
| Repo is clean (`git status --porcelain` over `write_scope` paths only; with an empty `write_scope` — every advisory mode — the scan is skipped and declared-path staleness is covered by the base-drift gate) | `DIRTY_REPO` |
| Every `read_first` entry is committed — no modified, staged, or untracked file under it (wiki entries checked in the wiki repo when nested-private); checked before base drift | `UNCOMMITTED_READ_FIRST` (see below) |
| `base_ref`, if set, starts with `dispatch/` and exists | `BAD_BASE_REF` |
| Every `data_mounts`/`export_mounts` entry is absolute, exists, and is outside the repo root — or a `host:<name>[/<sub path>]` reference resolved at admission against `host.json`'s `mounts`: the name is configured there, `export_mounts` does not name an `ro` mount, a `<sub path>` stays inside its mount root, and the resolved path passes the same absolute/exists/outside-the-repo rule | `BAD_DATA_MOUNT` |
| A `host:<name>` entry names a mount configured in this host's `host.json` `mounts` table (own key only) | `MOUNT_NOT_CONFIGURED` |
| `runtime_envs` only declared for `mode: implement` | `ENVELOPE_EXCEEDS_MODE` |
| Every `runtime_envs` entry canonicalizes (realpath) to an absolute, existing, mountable path that is not `$HOME` itself and has a `bin/` dir | `BAD_RUNTIME_ENV` |
| No `runtime_envs` entry overlaps a `export_mounts` entry in either direction — for `host:` entries, overlap is judged on the RESOLVED paths | `RUNTIME_EXPORT_OVERLAP` |
| `worker_timeout_seconds`, if declared, does not exceed the operator cap (`wiki/.dispatch/limits.json`'s `max_worker_timeout_seconds`; absent = 3600s) | `WORKER_TIMEOUT_EXCEEDS_CAP` |
| `implement` declares a `work_item` whose `wiki/issues/<id>.md` can be read (read from the working tree, in both wiki shapes) | `WORK_ITEM_NOT_FOUND` |
| `implement` declares a `slice` that is a row of that work item's `## Slices` table | `BAD_RECORD` |
| `implement`: `base_ref` equals the work item's current chain end (or none, when the work item has no unmerged delivery) | `SLICE_NOT_READY` |
| A handoff with a `base_ref` and a `work_item`: its `base_ref` merges with `HEAD` | `SLICE_NOT_READY` |
| `implement`: no other implement handoff of the same work item is actively running | `ACTIVE_RUN_EXISTS` |
| An HO carrying `reviewed_sha`: the commit it would clone (`base_ref`, else HEAD) is that sha — a derived review runs only against the head it was derived for | `REVIEWED_SHA_MISMATCH` |
| Fresh-HEAD HOs: declared paths haven't changed since `base_sha`/`base_wiki_sha` | `BASE_DRIFT` (see below) |

One work item builds on one chain, one branch, `dispatch/<work item>`: an `implement` handoff's
`base_ref` must equal that branch when it is unmerged with `HEAD`, or carry no `base_ref`
when the work item has no unmerged delivery, else it refuses `SLICE_NOT_READY` with `detail.reason`
`not_on_chain_end`, naming the declared `base_ref` and the expected chain end; and no other `implement`
handoff of the same work item may have an active run (a fresh heartbeat or a live pid), else it refuses
`ACTIVE_RUN_EXISTS` naming that handoff and run. A handoff built on a stale chain end, or two
implement handoffs running at once, is exactly what these two checks close. Right after that chain-end
check, any handoff with a non-empty `base_ref` and a `work_item` — a chained implement handoff, a fix-up, or
or a `code_review` handoff — gets a trial merge of `base_ref` with `HEAD`, refusing
`SLICE_NOT_READY` with `detail.reason` `conflicts_with_head` and the conflicted paths on a conflict, before
the `REVIEWED_SHA_MISMATCH` check (the way out: `dispatch` with `work_item` and `resolve_conflicts: true`,
see "Resolving a conflict with HEAD" above); a handoff with no `base_ref`, or no `work_item`, is not
checked. An `implement` handoff whose branch already carries a matching unfinished tail — a resume — is
exempt from this check: it is always the tail's own slice and kind, by the chain-end check above, so it
is never a fresh build. A `code_review` handoff is always checked. The
controller re-runs the
whole admission gate again after it writes its own `running` state, so two launches of the same work item
at the same moment can both still be admitted by the synchronous pre-spawn gate and then have at most one
survive the controller's own re-check; the other's refusal shows in that run's terminal state, not in the
`dispatch` call's result.

### Where read_first resolves

The worker's clone is cut from `base_ref` (or HEAD when it is null), so admission checks each `read_first`
entry where the worker will read it:

1. `wiki/…` entries of a nested-private wiki (its own git repo, bound live into the jail) resolve against
   the wiki working tree. The same holds for any HO with `base_ref` null.
2. For a chained HO (`base_ref` set), every other entry resolves against the `base_ref` tree — and so does
   a `wiki/…` entry when the repo tracks `wiki/` itself, because the clone carries the `base_ref` copy of
   `wiki/`. If the wiki shape cannot be probed, wiki entries fall back to the working tree and the
   other gates report the broken wiki source.
   (`git cat-file -e <base_ref>:<path>`). A file that exists only on that branch is admitted. A file
   that exists only on `main` is not in the clone, so admission refuses `MISSING_READ_FIRST` with
   guidance: dispatch artifacts (the implement response, validation evidence) reach the worker through
   the run-dir evidence channel, review findings a fix-up needs belong in the `fixup_context` field, and
   other content belongs in the HO context. Nothing is copied into the clone. A tracked-wiki file that
   exists in both trees but changed on main after the branch was cut is still admitted; the worker reads
   the older `base_ref` copy.
3. For an HO with `base_ref` null, every other entry resolves against the working tree.

A few checks need facts the admission gate doesn't have yet and run later in the same `dispatch` call,
still before any worker spawns: `MODEL_NOT_FOUND` / `EFFORT_UNSUPPORTED` (model+backend resolution),
`CREDENTIALS_WITH_WEB` / `UNKNOWN_PROFILE` / `CREDENTIAL_NOT_CONFIGURED` (credential resolution),
`CONTEXT_BUDGET_EXCEEDED` (assembled prompt vs. the model's context window), `PREFLIGHT_FAILED` /
`NO_ISOLATION_ROUTE` (host bwrap capability — see "Host Requirements").

## Two-Wall Worker Containment (DEC-0011)

Every worker jail has both walls, for every family (Pi, Codex, Claude), always. Neither wall alone is
trusted to carry the whole containment story.

### Wall 1 — bwrap sandbox: deny-by-default visibility

A worker sees exactly: curated read-only system roots (`/usr /bin /sbin /lib /lib64 /etc /opt /var`),
its own ephemeral clone (checked out at the pinned `base_sha`), its family's credential snapshot (if
any), and the HO's declared `data_mounts`/`export_mounts`. There is no whole-root bind and no blanket
`$HOME` access.

- **A login copy in the run's own folder, not a `$HOME` bind** — the mount list names no `$HOME`
  credential path. At launch each family's needed files are read once on the host as UTF-8 and carried
  as a value-list snapshot (see "Resolved-value scrubbing"): Claude's `~/.claude/.credentials.json`;
  Codex's `~/.codex/auth.json` only (the host `~/.codex/config.toml` is no longer mounted); Pi needs
  none (its key is env-injected, its config dir is jail tmpfs). The copy the jail can reach is never
  those exact host bytes: each family's login rule strips or replaces the login's renewal credential
  first — Claude's `claudeAiOauth.refreshToken` is removed, Codex's `tokens.refresh_token` is replaced
  with a placeholder — so a worker holds nothing it could renew with, and a renewal (which would spend
  the host's single-use refresh token) is never possible from inside the jail. The value list still
  covers every leaf of the real host bytes, renewal credential included, so it stays scrubbed from
  worker output. The resulting copy is written into the run's own `<runDir>/login/`
  folder (mode 0600, in a 0700 folder), and the login file's jail path becomes a `--symlink` to that
  copy — never `--ro-bind-data` — so the run dir's own read-only bind (step 13a) is what keeps the
  worker from writing or replacing it, in every mode including `implement`. A keeper
  (`login-keeper.ts`) rewrites the copy within a second of each change to the host file, so a host
  session that renews the login mid-run reaches the worker's next read instead of leaving it a stale
  401; `<runDir>/login-keeper.log` records each rewrite, naming no value. The folder is removed
  (recursive, force) at the run's end. A missing or unreadable file stops the run before spawn with
  `CREDENTIAL_NOT_CONFIGURED`, naming the file only; malformed JSON fails the value-list build, naming
  the snapshot label only, never the bytes. Residual: a controller killed with SIGKILL runs none of
  this cleanup and leaves the copy (mode 0600, in a 0700 folder) in the run dir; it holds an access
  token that ends within about 8 hours (claude) or 10 days (codex). Re-open trigger: a `login/` folder
  found in a finished run's dir.
- **`write_scope` mounts bind exact files for every family** — Claude, Codex, and Pi (Pi binds exactly
  what was declared; Claude and Codex each get the declared file or directory, never a parent widened
  to cover it). A Claude worker edits a write_scope file in place through Bash, with its native `Edit`/
  `Write`/`NotebookEdit` tools denied: those tools save by renaming a temp sibling file into place,
  which needs write+execute on the containing directory — an exact-file bind, by design, refuses that
  rename (`EROFS`), so Bash is Claude's only write path inside a jail.
  The rename refusal above is for an exact-file entry. An entry that ends with `/` is a
  directory: the worker may create, edit, delete, rename and move files under it. Any other entry
  is one file, edited in place only: it is bound as one file under a read-only parent, so the
  worker cannot delete, rename or move it. A file entry may name a new file: it is created
  empty before the worker starts, and left out of the delivery if the worker never writes it.
  A directory written without `/`, or a file written
  with one, refuses `STALE_WRITE_SCOPE`. A slice that deletes, renames or moves a file lists the
  narrowest directory that holds it, with the `/`, and does not list the file again as an entry
  of its own (that binds the file alone again); both ends of a rename or move sit under directory
  entries. A directory entry widens what the worker may change, what delivery accepts, and what
  the dirty-repo and base-drift checks cover. A file at the repo root cannot be covered, because
  the root cannot be an entry: delete or move it as a host step in the work item, outside
  dispatch. A directory a slice empties still exists in the jail as an empty mount point, so a
  validation command checks tracked files (`git ls-files`), never that a directory is gone.
- **Entries are resolved and refused before anything is created** — the admission-gate entry-shape
  rule above, and the clone-side write_scope skeleton step that pre-creates each declared path, both
  resolve every entry through its nearest existing ancestor before creating anything for ANY entry in
  the list; a refusal (a tracked symlink ancestor aliasing the repo root or `.git`, e.g. `alias ->
  .git` with entry `alias/worker.txt`) leaves the clone unchanged — nothing is created through the bad
  entry, and nothing created for an earlier good entry in the same list survives either, since every
  entry is checked before the first create. A further mount guard still runs as the final check, over
  the family-resolved mount list, after the skeleton exists on disk — belt-and-suspenders over the
  same clone, never a substitute for resolving and refusing before creation.
- **Secret masking, the read-only run dir, then the final read-only `.git` bind** — a clone's own
  `.env` is masked to `/dev/null` and `.claude/` to a fresh tmpfs when either is present (a committed
  secret or agent config in the mother repo's working tree must never reach the jail). The run dir is
  then bound read-only (`--ro-bind <run-dir> <run-dir>`), and last, as the LAST mount operation of
  every plan (worker and host-validation alike), an unconditional, strict
  `--ro-bind <clone>/.git <clone>/.git`. That order matters: bwrap resolves later binds over earlier
  ones, so no mask (nor any write_scope bind) can ever land after the `.git` bind and reopen it — this
  is the sole protection for a host-validation jail, which declares no `write_scope` and otherwise
  binds the whole clone read-write. Only injected-file args (`--file`/`--ro-bind-data` jail-`/tmp`
  destinations), any `--symlink` args (e.g. a login file's jail path pointing at its run-dir copy),
  and `--chdir` follow the `.git` bind. A tracked symlink at a
  mask path (`.claude -> .`, `.claude -> .git`,
  `.env -> <file>`) is refused before any jail ever starts: cloning fails closed, naming the path. A `write_scope` entry at or under a masked path is refused before any clone
  (`WRITE_SCOPE_UNCAPTURABLE`, see the Admission Gate): its write would land in the mask, never in the
  clone.
- **Worker env** — minted from an allowlist: only `PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, and
  `LC_*` are copied from the host, then secret-shaped, posture, and proxy names are dropped. `TMPDIR`
  is pinned to the jail's `/tmp`. kb adds its own vars on top (credentials, HO `vars`, tunnel proxy).
  Any other host variable, such as `DATABASE_URL`, never reaches the worker.
- Every family runs under `--unshare-net` — no network namespace at all inside the jail.

### Runtime Env Projection

`implement`-mode HOs may declare `runtime_envs: string[]` — absolute paths to pre-installed
environment roots (a conda/mamba env, a `.cargo` dir, etc.) that the worker's project needs but that
live under `$HOME`, which is denied wholesale by Wall 1. For each declared path, admission:

1. Canonicalizes with `realpath` (resolve-first — a symlink farm still resolves to its real,
   bindable target, mirroring the toolchain-path pattern).
2. Refuses the canonical path if it is `$HOME` itself, outside both `$HOME` and the curated system
   roots, or has no `bin/` directory — all three with `BAD_RUNTIME_ENV`.
3. Refuses it if it overlaps a declared `export_mounts` entry in either direction — with
   `RUNTIME_EXPORT_OVERLAP` (an `export_mounts` writable layer must never shadow a runtime ro-bind,
   or vice versa).
4. Refuses the whole HO with `ENVELOPE_EXCEEDS_MODE` if `runtime_envs` is declared outside
   `mode: implement` — advisory modes read code but do not need a project runtime, and redteam gets
   no declared toolchain access either (fail closed).

Each validated, canonicalized path is bound strictly read-only (`--ro-bind`, not `--ro-bind-try` —
the path was already proven to exist at admission time) and its `<path>/bin` is appended to the
worker's `PATH` **after** the curated system dirs, so `python3`/`pytest`/etc. become reachable
without shadowing `git`, `bash`, `curl`, or any other system tool.

**Self-contained envs required.** A declared env's executables and libraries must all resolve
within its own declared root. An env that symlinks outside itself (e.g. `uv` linking to a base
interpreter, pyenv shims, `.cargo/bin` pointing into `.rustup`) needs a separate `runtime_envs`
entry for each such dependency root — conda/mamba envs are self-contained by default and are the
primary target.

**Mutable scratch.** All runtime env mounts are read-only — nothing inside them can be installed
into or modified. The jail already provides a writable `/tmp`; a worker that needs a cache
directory should point its tool at it explicitly (e.g. `PYTHONPYCACHEPREFIX=/tmp`,
`GOCACHE=/tmp/go-cache`) rather than relying on a path under the ro-bound env.

### Wall 2 — the tunnel: allowlist-by-default egress

Because the jail has no network stack, two small Node.js processes bridge a single path out:

- The **forwarder** runs outside bwrap, on the host — the only process in the whole run that ever
  touches a real network interface. It relays HTTP/HTTPS/CONNECT traffic, checking every destination
  against the run's **granted endpoint set**.
- The **relay** runs inside the jail's own network namespace, bridging a loopback port to the
  forwarder over a bind-mounted unix socket — a dumb byte shovel, no HTTP awareness, so it never
  buffers and never breaks SSE streaming.

**The granted endpoint set** is a set of host-and-port pairs, built fresh per run:

- Pi: the host and port of its one resolved model `base_url`.
- Codex/Claude: the family's vendor hosts (e.g. Claude: `api.anthropic.com`,
  `auth.anthropic.com`, `console.anthropic.com`, `claude.ai`; Codex covers both the API-key and
  ChatGPT-seat backends), each on port 443. The codex vendor set deliberately excludes
  `auth.openai.com`, the renewal host: the jail copy of a codex login already carries no usable
  refresh token (see "Wall 1" above), and leaving the renewal host off the allowlist is a second,
  independent guard — a renewal attempt fails fast at the forwarder even if the first guard were ever
  bypassed.
- Plus every **granted** credential profile's own `endpoints` array (see "Credentials" below).

A local model server on `127.0.0.1` or on a LAN host grants that one port, never the other services of
that host. `web: true` reaches the public internet plus the run's granted set. For every destination
outside the granted set, the forwarder resolves it once and refuses it when an address it resolves
to is a special-purpose address: loopback, private, link-local, shared (CGNAT), unspecified or
multicast, or an IPv6 form of one. This keeps the dispatch host's own loopback services, its local
network, and on a cloud host the instance metadata address out of reach; the forwarder connects
only to the address it checked. A granted destination (Pi's `base_url`) stays allowed by host and
port, so a local model also works under `web: true`. A host that reaches IPv4 sites only through
NAT64 cannot reach them under `web: true`, because the NAT64 prefixes are refused. The refused set
is these classes only, so other reserved ranges (for example `240.0.0.0/4`, `198.18.0.0/15`) and a
cloud service that sits on a public address (for example Azure's `168.63.129.16`) are not refused.

`web: false` (the default) restricts the forwarder to exactly the host-and-port pairs above;
every other destination is refused and logged to the run's destination log. A denied request gets a 403
that names the destination and the reason. The run's response doc lists every distinct denied destination
under `## Denied Destinations`, host and port only. SaaS backends (Codex/Claude) work under `web: false` —
their vendor sets are built in. `web: true` is never required just to make a SaaS family function.

**The pi backend key and the forwarder.** For the pi family the backend key never enters the jail at all.
The per-worker `models.json` dispatch injects holds the literal `placeholder` for the provider's `apiKey`,
and the key's variable is left out of the worker env. The host-side forwarder receives the value in its own
spawn environment instead, and adds `Authorization: Bearer <key>` to a request only when it is an
origin-form `POST` whose path (before any query string) is the target base path followed by
`/chat/completions`. Every other request — a `GET`, a different path, or an absolute-URI request from a proxy
client — and every CONNECT keeps the client's own headers unchanged. The key is never written to argv, the
generated script text, or any log line. The SaaS families (Codex/Claude) keep their backend key variable in
the jail env, where the resolved-value scrubber covers it. A forwarder that cannot start — a spawn error,
or a child that has already exited — fails the run (`PIPELINE_FAILED`) before the worker is ever launched;
the run's cleanup still scrubs the run dir.

## Credentials

Credential profiles live in `wiki/.dispatch/profiles.json` (scaffolded by `init-dispatch`), carrying
variable names only — never a path:

```json
{
  "schema_version": 1,
  "aws": {
    "inject": ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    "endpoints": ["*.amazonaws.com", "*.aws.amazon.com"]
  }
}
```

Each variable's file path lives in the host config instead (`host.json`, see "Host config" below):

```json
{
  "schema_version": 1,
  "backends": {},
  "profiles": {
    "aws": {
      "AWS_ACCESS_KEY_ID": "~/.secrets/aws.env",
      "AWS_SECRET_ACCESS_KEY": "~/.secrets/aws.env"
    }
  }
}
```

- `inject` is the array of env var names this profile injects (read Linux-side only, from the file the
  host config names for that profile + variable; kb never executes a credential command and never
  embeds a resolved value in generated text). Every `inject` entry must be a valid shell variable name
  (`[A-Za-z_][A-Za-z0-9_]*`); one that is not — for example `BAD-NAME` or `X;rm` — is refused at profile
  load with `BAD_RECORD`, naming the profile and the entry, because the name is interpolated unquoted
  into the generated credential export script. A `secrets_file`/path-shaped `inject` (the pre-cutover
  name → path object) refuses the same way, naming `profiles.json`, the profile and `inject`.
- `endpoints` (optional) is the array of destinations this profile grants network access to: each entry
  is `host` or `host:port`, exact or `*.suffix`; an entry with no port grants port 443 only. A malformed
  entry refuses `BAD_RECORD` at profile load, naming the profile, the field path, and the entry. Appended
  to the forwarder's granted endpoint set only when the profile is named in the HO's `credentials:` field.
- An HO names profiles by name only (`credentials: ["aws"]`); it never carries a secret value.
- **`PROFILE_NOT_CONFIGURED`** — a granted profile, or one of its `inject` variables, is absent from the
  host config; naming the handoff, the profile, the variable when one is missing, and the host config
  path.
- **`CREDENTIALS_WITH_WEB`** — `credentials:` and `web: true` are mutually exclusive in the same HO. A
  worker must never hold both a live secret and open network access in the same run.
- No run is refused because its login would end during it. While a run that authenticates with a login
  file (`~/.claude/.credentials.json` or `~/.codex/auth.json`) is live, kb starts the host's own CLI when
  that login's access token ends within four minutes, and before the worker starts when the token has
  already ended. That is one small model call on the operator's account, under the host CLI's own
  settings (user hooks run), from an empty temp folder, in its own process group. The CLI renews the
  login and the run's copy (see "Wall 1" above) follows. Each run starts at most three calls for one
  login end, a minute apart, none within 5s of a write to the host login file, and one at a time for one
  login file across runs (a lock file under `~/.kb-dispatch/`); several runs live at one end can each
  make their three. A run's end or a cancel never cuts a renewal short: it waits for one already running,
  at most 55s, and no renewal starts after the worker's limit is reached or a cancel begins. At launch,
  when the login has already ended or is in its last four minutes, the worker starts only after a
  renewal, or after about a minute of waiting for one. A watch can then return the run still running, and
  `stop-run` can report that cancel cleanup may still be running; neither is a failure, and the run's
  `state.json` holds the final state. Only the renewal's own 45s timeout ends it; a CLI killed then can
  have spent the login's refresh token without saving the new one, so the log names a timeout with the
  step: sign in again on the host if the login no longer works. Each attempt and its result are in the
  run's `login-keeper.log`; a failed renewal does not stop the run. kb never writes a host login file and
  never sends a refresh token. Limits: the sign-in's own end (for claude, `claudeAiOauth.refreshTokenExpiresAt`)
  cannot be renewed, so the worker then stops with a 401 and the operator signs in again; a host CLI that
  is set up to authenticate with an API key in its own settings file, or that the controller's
  environment points at another provider or endpoint (for claude, for example, `CLAUDE_CODE_USE_BEDROCK`,
  `CLAUDE_CODE_USE_VERTEX` or `ANTHROPIC_BASE_URL`; for codex `OPENAI_BASE_URL`), may not renew the login
  file; the lock keeps kb's own runs apart, not kb's call and a host codex session that renews at the
  same moment: both then send the same refresh token, and whether the vendor ends the login after that is
  not known. `login-keeper.log` is in the run folder, which the worker can read; it holds no credential
  value, and the host CLI's error text is added to it only after the worker has ended.
- A `vars` key that collides with an injected credential's var name (or the backend's own
  `api_key_env`) is refused — a non-secret channel must never be able to shadow or masquerade as a
  credential.
- Delivery scans every staged blob and every change-named path in TypeScript for every launch value in
  every match form (raw, JSON-escaped once and twice, percent-encoded, base64) before any commit, reports
  names only, and refuses the delivery (`secret_in_diff`, see "Delivery") rather than landing it; the
  staged-tree scan is capped at 256 MiB. Each `export_mount` this run wrote to is scanned the same way
  once the worker and its forwarder exit, under the same byte cap plus a 10,000-file cap, and a hit fails
  the whole run (`DELIVERY_FAILED`).

### Resolved-value scrubbing

Every resolved credential value is masked in the worker's streams and captures, not only in the
delivery diff. At launch `runDispatch` builds one ordered value list and hands it to `spawnIsolated`;
the list is the exact set of resolved pairs, never a name:

- **Value sources.** Each granted profile's `inject` variables (the value read from the file the host
  config names for that profile + variable, keyed by the env var name); the backend's own key, read
  from `api_key_env` + the host config's `secrets_file` for that backend (a backend absent from the
  host config, or whose host entry has `secrets_file: null` while `api_key_env` is set, refuses
  `BACKEND_NOT_CONFIGURED` before launch, so a key is never silently unscrubbed); and each family's
  credential-file snapshot — every string leaf of a parsed JSON file at least 16 characters long, named
  `<label>:<key.path>` with array indices as `[n]`, e.g. `x:a[0].b`. Claude's
  `~/.claude/.credentials.json` and Codex's `~/.codex/auth.json` are read once on the host at launch
  and both scrubbed (the snapshot) and reached in the jail through a `--symlink` into the run's own
  `<runDir>/login/` copy, never `--ro-bind-data`.
- **Login renewal values.** A value the login keeper reads out of a renewed login file
  joins this same list in place — `opts.secretValues`/`ctx.secretValues`, never a new list — before the
  copy holding it is written, so it is already scrubbable before the worker's next read could return it.
  `createSecretScrubber` recomputes its matcher forms whenever the list's length has grown since it last
  collected them (checked at the start of every `push()`/`flush()`), so the stdout and stderr scrubbers
  pick up the addition from the next chunk on, with no new scrubber and no restart.
- **Match forms.** Five per value, deduplicated: the raw value, its JSON-escaped form once and twice,
  its `encodeURIComponent` form, and standard base64 of its UTF-8 bytes. This catches a value logged
  verbatim, embedded in a JSON string, double-escaped in a nested JSON string, URL-encoded, or
  base64-encoded.
- **Floor.** A value shorter than 16 characters (UTF-16 code units) is not scrubbed; a 16-character one
  is. Short values are too collision-prone to blanket-redact.
- **Replacement.** `[REDACTED:<name>]`, where the pair's env var name (or the snapshot leaf name) is
  used verbatim except that `"` and `\` in it become `_`.
- **Matching.** Leftmost-longest over the buffer; when two values match at the same start the longer
  wins, and an exact tie goes to the value earlier in the list.
- **Streaming.** Both stdout and stderr pass through a streaming scrubber: each push scans its whole
  buffer, emits everything before a cut, and holds the rest. The cut starts one byte inside the longest
  form length and moves back to the earliest start of any form occurrence that straddles it, so a value
  split across two `write()` chunks, or one that contains a newline, is still caught and no partial value
  is emitted. Every finish path — normal exit, timeout kill, spawn error — flushes both scrubbers before
  the run resolves. The scrubbed bytes feed the in-memory capture, the on-disk `worker-output.log`, and
  therefore `status`'s log tail; without a value list the bytes are unchanged.
- **kb-written surfaces.** The same list scrubs every other host file kb writes from worker-influenced
  text: the run dir's `forwarder.log`, `tunnel-destinations.log` and `provider-usage.jsonl` (scrubbed in
  place after the forwarder exits — on every exit path, including a cancel); `quarantine.diff` before it
  is written; the run-dir response doc and its canonical `wiki/handoffs/` copy; the returned run result
  (so the controller's `state.json` `error` and `error_detail` fields hold no plaintext); and
  host-validation evidence (`stdout_tail`/`stderr_tail`). Host validation gets its list the same way a
  dispatch launch does — `loadKnownSecretValues(dir)` builds it once per validation run from every
  profile `inject` variable and every backend `api_key_env`, each read through the host config's entry
  for it. An absent host config adds no values and, only when the tables name at least one backend key
  or profile variable, writes one stderr line naming the host config path; a backend or variable the
  host config does not cover is skipped the same way, with one stderr line naming it and the host
  config path and never file content; a `scrubFileInPlace` failure logs one stderr line and never
  changes the run's result.
- A credential-file snapshot that is not valid JSON fails the build with `CREDENTIAL_NOT_CONFIGURED`,
  naming the label only and never the bytes.

The stage's own blob scan and the export-mount scan (above) are the delivery-side checks. The response
doc is scrubbed, not scanned: it is written through this scrubber rather than run through the value
matcher.

## Host Requirements

`dispatch` gates on one fact, for every family and every mode: does bubblewrap work end-to-end (the
binary runs, and a live `--unshare-user` round trip succeeds)? There is no per-family or per-mode
tiering and no unenforced fallback — if that probe fails, the call refuses with `NO_ISOLATION_ROUTE`
and prints remediation text (install bubblewrap, or relax an AppArmor unprivileged-userns restriction
on Ubuntu 24.04+). `check-environment` runs the identical probe on demand, plus informational container
detection, `HOME`/config-dir writability facts, and a `hostConfig` report (the host-local `host.json`'s
path, whether it exists, and the backends/profiles the target repo's own tables use that `host.json`
does not yet cover), so an operator can see what a real `dispatch` call will do on a given host before
running one.

Preflight also probes the host `git` and refuses `PREFLIGHT_FAILED` before any worker runs when
`git --version` is below **2.41**, or when git is missing or reports no parseable version. Host delivery
pins path attributes to the trusted base tree with `--attr-source`, an option git added in 2.41; with
preflight skipped (`preflight: false`), the delivery's first stage command exits non-zero on an older
git and the run fails closed.

Every family's worker — Pi, Codex, Claude — is started by its resolved real path (`command -v` then
`readlink -f`), never a bare command name, and runs under an explicit `PATH` kb sets inside the jail:
the resolved Node directory, the npm global prefix's `bin`, then the system directories. The host's own
`PATH` never decides whether a worker starts. A CLI, Node, or npm prefix whose resolved real path lands
outside `$HOME` and the curated system roots refuses `CLI_PATH_NOT_MOUNTABLE`.

## Model and Backend Configuration

Repo-local, under `wiki/.dispatch/` (scaffolded by `init-dispatch`; every file, including its README,
is written only if absent):

| File | Contents |
|------|----------|
| `models.json` | slug → `available_on` (backend names) + provider `model_id` |
| `backends.json` | name → `family` (`pi` \| `codex` \| `claude`), `base_url`, `api_key_env`, optional `effort_mapping`, optional `rate_key_prefix` — no secrets path; see "Host config" below |
| `profiles.json` | credential profiles — see "Credentials" |
| `validation.json` | optional, not scaffolded: commands the host runs against a delivery before review — see "Host Validation Evidence"; absent = no command; `merge-delivery` refuses `NO_VALIDATION_REGISTRY` unless an operator overrides |
| `limits.json` | optional, not scaffolded: operator cap on a handoff's `worker_timeout_seconds`, plus an optional repo default applied when a handoff declares none, plus an optional cap on a work item's unmerged fix-up chain, plus an optional cap on how many times a slice may resume, plus an optional wall-clock limit for one delivery step, plus an optional cap on how many conflict resolutions a chain may hold — `{ "schema_version": 1, "max_worker_timeout_seconds": <positive integer>, "default_worker_timeout_seconds": <positive integer, optional, <= the cap>, "max_fixups_per_chain": <positive integer, optional>, "max_resumes_per_slice": <positive integer, optional>, "delivery_step_timeout_seconds": <positive integer, optional>, "max_conflict_resolutions_per_chain": <positive integer, optional> }`; absent = 3600s timeout cap, no repo default, three-fix-up chain cap, three-resume cap, 900s delivery-step limit, three-resolution chain cap |
| `reading.json` | optional, not scaffolded: the repository's standing reading-list docs per kind and its menu of optional docs — see "Reading lists" below; absent = no standing docs, no menu |

### Reading lists

Every handoff `dispatch` writes carries the same reading list for its kind: kb's default standing doc
(`docs/engineering_guidelines.md`, shipped in dispatch-core code, every kind), then the repository's
standing docs for that kind from `wiki/.dispatch/reading.json`, then the work item's `docs` frontmatter
entries, when a work item is given — each path once, at its first place, after the handoff's own first
entries (a slice/fix-up's existing row files plus the work item path, a review's chain-member union, or
a job's own declared `read_first`). `reading.json`'s `standing` table also accepts the three seat kinds
(`planner`, `orchestrator`, `overseer`) alongside the five worker modes (`implement`, `code_review`,
`redteam`, `research`, `explore_code`). A seat gets this same list from the read-only `reading-list` MCP
tool/CLI command (`dir`, `kind`, optional `work_item`): the same entries a handoff of that kind would carry,
looked up in the working tree at `HEAD` with the same refusals, plus the menu below. It writes nothing
and starts nothing.

`reading.json` holds `schema_version: 1`, an optional `standing` object (kind → a list of repo-relative
paths) and an optional `menu` list (each entry a `path` and a one-line `use_when`); a planner or
orchestrator picks a menu doc into a work item's `docs` field, the only model judgment in this scheme —
the menu itself is not added to any handoff. An absent file, an empty `standing` and an empty `menu` are
all valid and add nothing. Example:

```json
{
  "schema_version": 1,
  "standing": {
    "implement": ["docs/style-guide.md"],
    "code_review": ["docs/review-checklist.md"]
  },
  "menu": [
    { "path": "docs/migration-notes.md", "use_when": "the slice touches a field this repo is migrating" }
  ]
}
```

Malformed JSON, an unknown top-level key, an unknown `standing` kind, or a `menu` entry missing `path`
or `use_when` refuses `BAD_RECORD`, naming the file; so does a `standing` or `menu` path that looks like a
host path (the same `refuseHostPaths` rule `models.json`/`backends.json`/`profiles.json` use) or that
has a `..` path segment, split on both `/` and `\` (`a/../b` and `a\..\b` refuse; `a..b` does not).
`use_when` text is prose, never scanned for either. A `standing` or `docs` entry missing at the base a
slice, a fix-up or a job is written against refuses `MISSING_READ_FIRST` before any handoff file is
written, naming the entry, where it is listed, and the base; kb's default missing there is left out with
no refusal. A derived review looks every entry up at its delivery branch instead, and never refuses a
missing one — the chain under review may itself delete or move a listed doc, so a missing `standing` or
`docs` entry is left out and named in `droppedReadFirst` (kb's default missing there is left out and
never reported). See the derived review's "read_first" paragraph above for the review's exact rule.

A handoff may declare `worker_timeout_seconds` to override the pipeline's worker watchdog. The effective
bound resolves in three steps, in order: the handoff's own `worker_timeout_seconds`; else `wiki/.dispatch/limits.json`'s
`default_worker_timeout_seconds`; else the pipeline's built-in 3600s default. With no `limits.json`,
the cap equals the built-in default, so a handoff may always declare the default. `limits.json`'s
`max_worker_timeout_seconds` caps how high a handoff's `worker_timeout_seconds` may go; a declared value above
the effective cap is refused at admission (`WORKER_TIMEOUT_EXCEEDS_CAP`, naming the requested
value, the cap, and the `wiki/.dispatch/limits.json` path to raise it) — never clamped. A
`limits.json` cap below 3600 with no `default_worker_timeout_seconds` does not lower the built-in
default, because the cap bounds only a declared `worker_timeout_seconds`; a repo that wants shorter runs sets
`default_worker_timeout_seconds`. `default_worker_timeout_seconds` may not exceed `max_worker_timeout_seconds`
in the same file; a violation refuses at config load (`BAD_RECORD`, naming both keys and both
values) and that refusal blocks every dispatch in the repo, not only one whose handoff declares
`worker_timeout_seconds` — a malformed `limits.json` refuses every dispatch. A derived `code_review`/`redteam`
HO carries no `worker_timeout_seconds` of its own, so it takes the repo default (or the built-in default) like
any other handoff that omits it. When the watchdog fires, the kill message names which of the three
steps resolved the bound (`handoff worker_timeout_seconds`, `limits.json default_worker_timeout_seconds`, or
`built-in default`), and ends with the remedy: raise it with `worker_timeout_seconds` on the handoff; the
operator cap is `max_worker_timeout_seconds` in `wiki/.dispatch/limits.json`. The run's `state.json`
carries five named fields so the kill is diagnosable from the run state alone:
`configured_limit_seconds` (the effective timeout in effect at the kill), `elapsed_seconds` and
`heartbeat_age_seconds` (seconds since `started_at`, and age in seconds of the last `heartbeat_at` —
both measured at the terminal write, not at the watchdog firing, so on a killed run they include the
kept-work land's own time), and `salvage_status`/`kept_commit` (below). The three kill fields
(`configured_limit_seconds`, `elapsed_seconds`, `heartbeat_age_seconds`) are written only on a watchdog kill;
`salvage_status` and `kept_commit` are written by every run end that lands kept work (below), watchdog
kill or not.

`wiki/.dispatch/limits.json`'s `max_fixups_per_chain` caps how many fix-ups a work item's unmerged
chain may hold: a fix-up call that would add one more is refused `FIXUP_LIMIT`, naming each held
fix-up and the limit in force. Absent file, or the key absent, the limit is `MAX_FIXUPS_PER_CHAIN`
(three, work-item-chain.ts), as today. A value that is not a positive integer — zero, negative, a
fraction, or a string — refuses at config load (`BAD_RECORD`, naming the file and the key), which
blocks every dispatch in the repo, same as a bad `max_worker_timeout_seconds`. `max_worker_timeout_seconds` stays required whenever `limits.json` exists, whether or not `max_fixups_per_chain` is also set.

The same file's `max_resumes_per_slice` caps how many consecutive `unfinished:` commits of the same
slice and kind a work item branch's tip may hold before a further resume refuses: a dispatch of that
slice and kind once past the cap is refused `SLICE_NOT_READY` with `detail.reason` `resume_limit`,
naming the count and the limit in force. Absent file, or the key absent, the limit is
`MAX_RESUMES_PER_SLICE` (three, work-item-chain.ts). A value that is not a positive integer refuses at
config load the same way a bad `max_fixups_per_chain` does. `dispatch` with `resume: true` (see
"Resuming the chain end's delivery" below) counts against this same limit -- each reopen makes the
tail one commit longer than the last, whether or not the run between reopens changed anything. The way
out of a stuck resume is
`abandon-delivery` (`work_item`): by default it drops only the branch's unfinished tail, leaving the
work item's delivered slices in place (see "`abandon-delivery`" below).

The same file's `delivery_step_timeout_seconds` is the wall-clock limit (seconds) for one delivery
step: the stage step, the quarantine diff, a land, the advisory mutation check, and every kept-work
land's own stage and land. Absent file, or the key absent, the limit is 900s
(`DELIVERY_STEP_TIMEOUT_SECONDS`, delivery.ts). A value that is not a positive integer refuses at
config load the same way a bad `max_fixups_per_chain` does. `schema_version: 1` and
`max_worker_timeout_seconds` stay required whenever `limits.json` exists, whether or not
`delivery_step_timeout_seconds` is also set. The limit is resolved once for each run and used by
every delivery step of that run, and by a kept-clone recovery's own land before the next dispatch of
the work item starts; a step the limit stops names the limit in force in its own failure message (see
"Delivery" below).

The same file's `max_conflict_resolutions_per_chain` caps how many conflict-resolution deliveries a
work item's unmerged chain may hold: a `resolve_conflicts: true` call that would add one more is
refused `SLICE_NOT_READY` with `detail.reason` `resolution_limit`, naming each held resolution and the
limit in force (see "Resolving a conflict with HEAD" above). Absent file, or the key absent, the limit
is `MAX_CONFLICT_RESOLUTIONS_PER_CHAIN` (three, work-item-chain.ts). A value that is not a positive
integer refuses at config load the same way a bad `max_fixups_per_chain` does. A resolution never
counts toward `max_fixups_per_chain`, and a fix-up never counts toward this limit.

Independently of a watchdog kill, every v2 run's `state.json` also carries `worker_limit_seconds`: the
effective watchdog bound resolved by the same three-step order above, written once a run starts and
spread onto every later write (heartbeat, terminal, cancelled). `wait-for-run`'s watcher (below) reads
it to derive its own default timeout from the run's actual limit instead of a fixed constant.

Before the clone is removed, a watchdog kill lands the clone's uncommitted working tree as a
commit -- the worker cannot commit (`.git` is read-only in the jail), so this is the only way a
killed run's unfinished work survives. The land takes the same stage -> check -> land protocol
delivery.ts's implement branch uses (`runStageScript`, `classifyStage`, `writeQuarantineDiff`,
`buildLandScript`): one gitlink, out-of-scope path, or granted credential value anywhere in the diff
means the landed commit carries its parent's own tree instead -- an effectively empty commit (the
quarantine diff in the run dir still holds the scrubbed changes), so every stopped run still leaves a
marker on the branch. A clean tree lands on `dispatch/<work item>` -- the work item's own branch,
shared by every handoff that builds it -- with commit subject `unfinished: <handoff id>`, parented on
the run's own `base_sha` (a land whose branch tip has since moved past that base lands nothing and
reports `failed`, same as any other land failure). `state.json` carries `salvage_status` (one of
`saved`, `no_delta`, `refused_out_of_scope`, `secret_in_diff`, `skipped_advisory` -- a non-`implement`
handoff grants no write authority to land in the first place -- or `failed`) and `kept_commit` (the
landed sha, `null` for `skipped_advisory`/`failed`); the kill message's trailing sentence names the
same outcome. A kept commit never merges on its own: `merge-delivery` merges `dispatch/<work item>`
only up to the point a finished review covers, and the chain's own unfinished-tail gate
(`checkUnfinishedTailBlocks`, work-item-chain.ts) blocks a review or a merge while the tail is
unresolved -- see "Post-Run Lifecycle Tools" and "`abandon-delivery`" below for the way out of one
that is stuck.

A run that ends without delivering after its worker ran lands the clone the same way, whether it
fails outright (a non-zero exit, a failed export-mount scan, an unreadable or unparseable worker
output, a failed stage or land step, a pipeline error after the worker ran) or lands a `conflict`; a
run refused before the worker ever started, and a run that delivers, finds no delta while resuming no
kept work, or is refused out of scope or for a granted credential value in the diff, does not (a refused
delivery's record stays its quarantine diff, never an `unfinished:` commit). A run that resumes kept
work and finds no delta either delivers that kept tree or lands one more `unfinished:` commit instead —
see "Resuming the chain end's delivery" below. A land that itself fails keeps the clone
instead of removing it, and names the kept path in `kept_clone` (`state.json`, the message, or the
cancelled report, whichever this run end carries).

Before any of that, each dispatch of an implement handoff first recovers the kept clones its OTHER
runs left behind: a failed land, a stop after the worker had already finished (the controller's own
15s cleanup bound usually beats the pipeline's own `finally` to the punch, so the clone survives
uncleaned), a stop whose pipeline did not settle within its bound, and a controller that died outright
(killed, out of memory, a host restart -- its `state.json` stays `running` forever) all leave a clone
at `$HOME/.kb-dispatch/clones/<run id>` with nothing to show for it until something recovers it.
Candidates are every OTHER run directory under `.agent-runs/runs/<handoff id>/` of the SAME work
item, whose kept clone directory still exists; a run still active by the same liveness rule
`ACTIVE_RUN_EXISTS` uses, a run whose `state.json` reads `worker_exit_confirmed: false` (a process may
still be writing to it), a `delivered` run, and a run whose `state.json` already carries
`kept_clone_abandoned` (written by `abandon-delivery`, below) are all skipped outright -- no land, no
removal, nothing written; the 24h orphan sweep removes the clone instead. A kept clone whose
`state.json` is missing or does not parse is skipped the same way. Landable candidates (matching the
dispatch's own slice and kind) land in turn: a candidate is landable only when the work item's current
chain head is exactly the commit its own clone was cut from, or, when the work item has no unmerged
chain at all, when that commit is an ancestor of the mother's current `HEAD` (which then creates the
branch there); a candidate cut from the tip of a branch since given up is left in place, not landed --
landing it would bring the given-up work back. A candidate of another slice or kind is listed (named
in the dispatch result's `unlandedKeptClones`) but never landed by this dispatch; it is left for the
dispatch of its own slice and kind to recover. Everything landable runs the same stage -> check -> land
protocol a watchdog kill uses, and writes the outcome back onto THAT run's own `state.json`
(`salvage_status`, `kept_commit`, `recovered_at`, and `kept_clone` set to the clone path when kept or
removed from the object when the clone was removed); a run whose `state.json` still read
`status: running` (the dead-controller case) also gets `status: failed`, a fresh `completed_at`, and
an error naming the recovering run. The scan list this recovery checks a clone's diff against is its
own, built once per dispatch and only when a candidate exists -- `loadKnownSecretValues` (every
profile variable and backend key the repo's tables name) plus the snapshot of every family login file
(`claude`, `codex`) that exists on the host, never the dispatching run's own value list, since an
earlier run may have carried other grants, another backend key, or another family entirely; a value
rotated since that earlier run's launch, or no longer named by the repo's tables, is not in this scan
(a rotated login's old token is revoked by the rotation, so this is not a live leak). Recovery never
fails the dispatch that runs it: a `git` failure, an unreadable file, or a failed land is written to
that candidate's own `state.json` and logged, and the dispatch continues to admission against whatever
the branch's tip now is.

Starting the same slice or fix-up again -- the same `dispatch` call, with the same `work_item`,
`slice`, and `fixup_context` for a fix-up -- simply reads whatever `dispatch/<work item>`'s current
tip already is: admission's chain-position gate (`checkWorkItemChain`) re-applies the unfinished-tail
match, so only a dispatch of the SAME slice and kind as the tail's own kept commits is accepted, and
the clone it cuts is cut from that tip, kept commits included -- there is no separate restore step, and
the pre-jail setup (the lockfile-gated `npm ci --ignore-scripts`) runs against this already-kept tree,
after the clone is made. The pipeline's own read of the tail (`peekUnfinishedTail`) is purely
informational at this point: it names the kept commits as `resumedFrom` in the dispatch result and the
response doc, and tells the worker in its prompt that the changes are already there. For each distinct
handoff id the tail's kept commits name, the pipeline also copies that handoff's own
`wiki/handoffs/<handoff id>.response.md`, when it has one, into the run directory as
`resumed/<handoff id>.response.md` -- a handoff with no response doc gets no copy. This copy, not the
wiki's own `wiki/handoffs/` path, is what the "Resumed work" section of the prompt names (by its
absolute path in the run directory) and what a Claude worker's settings grant an exact `Read` rule for:
a tracked-wiki worker's own clone of `wiki/` is cut from this run's base, older than a kept commit's own
response doc, so the wiki path itself is not a reliable read for it. A kept tail whose
changes no longer fit the handoff's CURRENT `write_scope` refuses the dispatch before any of this runs
(`SLICE_NOT_READY`, `unfinished_out_of_scope`, naming the offending paths), with the remedy to restore
the write_scope or drop the kept work with `abandon-delivery` (below). `wiki/.dispatch/limits.json`'s
`max_resumes_per_slice` bounds how many times this can happen in a row before a further resume itself
refuses (`resume_limit`, above).

A resumed run whose stage has no delta against its base (the worker made no change beyond what the
kept tail already carried) is never a plain `no_delta` end: when the worker's own process completed and
the kept tree it resumed is not itself empty (its base's tree differs from the tree of the kept tail's
own base), the run lands that unchanged tree as its own `dispatch: <handoff id>` commit -- exactly as a
clean stage lands -- and ends `delivered`, with `changedFiles` naming what the kept tail itself changed and
host validation running on it as on any delivery. Otherwise (the worker's process failed or errored, or
the kept tree it resumed was itself empty) the run lands one more `unfinished: <handoff id>` commit
carrying its base's own tree and ends `failed` (`no_deliverable`) as a plain no-delta end does, but this
time with a commit: the tail is one commit longer, so `max_resumes_per_slice` counts this run too. Either
way, a resumed slice always reaches a delivery or counts against the resume limit -- it is never left
stuck on kept work with nothing to show for a worker that genuinely ran.

### Resuming the chain end's delivery

A dispatch of `work_item` (alone, or with `fixup_context`) with `resume: true` turns the chain end's own
delivery back into kept work before anything else runs, then goes on exactly as a plain dispatch of that
slice and kind with no flag -- resuming it through the kept-work path above, counting no fix-up and
needing no planning step. It is refused `SLICE_NOT_READY` (`detail.reason` `nothing_to_resume`) with
nothing changed when: the work item has no unmerged branch; the branch already ends in unfinished work
(dispatch the slice again without `resume` instead -- that already resumes the kept work); or the chain
end delivers another slice, or the other kind, than this call (naming that delivery's handoff, slice and
kind -- only the chain end can be resumed; a change to an earlier slice is a fix-up of the chain end).
The reopen itself writes one commit, parented on the replaced delivery's own parent and carrying its own
tree, with subject `unfinished: <that delivery's handoff id>`, and moves `dispatch/<work item>` onto it by
compare-and-swap; a tip that moved in the meantime refuses `SLICE_NOT_READY` (`not_on_chain_end`) with
nothing changed, and calling `dispatch` again is the way on. The replaced delivery's own handoff file, run
directory, response doc and host validation evidence are untouched either way -- only the branch moves.
A resume is exempt from `conflicts_with_head`: when the chain end also conflicts with `HEAD`, resuming
it (with or without `resume: true`) is not refused for that conflict, at authoring or at admission --
only a later slice, a fix-up or a review on the chain is (see "Resolving a conflict with HEAD" above).

Every refusal the rest of the call gives, from the kept-clone recovery through the launch, undoes the
reopen first when it comes back before a controller is spawned: the reopen's own start lock is taken
again, and `dispatch/<work item>` moves back from the kept commit to the original delivery by the same
compare-and-swap, unless the lock is held or an implement run is active, or the tip has moved on from the
kept commit, in which case nothing moves. The refusal's own code and message are unchanged; the message
gains one sentence naming whether the reopen was undone (`dispatch/<work item>` ends in the original
delivery's sha again) or stays (the branch ends in the kept commit; `status` names any run of the work
item, and dispatching the slice again without `resume` resumes the kept work, or `abandon-delivery` drops
it), and `detail.reopen` names the replaced delivery's handoff id and sha, the kept commit's sha, and
whether the undo ran. Once a controller is spawned nothing is undone -- the run owns the branch -- and a
launch refusal reached after that point, or an unexpected error anywhere after the reopen, gets the same
"stays" sentence and `detail.reopen` with `undone: false`, never an undo attempt. A successful result
carries `reopened: { handoff, sha }` naming the delivery the reopen replaced, alongside `resumedFrom`.

A reopen counts as a resume for `max_resumes_per_slice` the same way a stopped run's own kept commit
does, and puts whatever kept commits the replaced delivery had itself absorbed back at the branch's tip
alongside the reopen's own kept commit -- so a chain of several reopen-and-deliver rounds on one slice
still bounds the same way a chain of several stopped-run resumes does, past the same limit.

`backends.json` never carries a secrets path: a `secrets_file` key there — any value, `null` too —
refuses `BAD_RECORD`, naming the file, the backend and the field, and pointing at the host config
instead. Likewise a `profiles.json` `inject` written as the old name → path object refuses `BAD_RECORD`
naming the file, the profile and `inject`. Every loader (`models.json`, `backends.json`,
`profiles.json`, `limits.json`) also refuses the first string value anywhere in the file that looks
like a host path (exactly `~`, or starting with `/`, `~/`, `~name/`, `$HOME`, `${HOME}`, or a drive
prefix like `C:\`), naming the file and the value's dotted/bracketed JSON path (e.g.
`backends.json: openrouter.notes`) — a value under a key named `base_url` is exempt (URLs, not paths).
`validation.json` is never scanned this way: its `runtime_paths`/`data_mounts` are absolute host paths
by schema. A local model (Ollama, vLLM, …) is just a `pi`-family backend entry with a `base_url`
pointing at the local server and `api_key_env: null` — there is no separate pluggable-agent-wrapper
mechanism. Codex
and Claude backends normally leave `base_url: null` (the CLI reaches its SaaS provider directly);
setting a custom endpoint is the exception (Azure OpenAI, a proxy). `effort_mapping` is a capability
declaration, not a boolean flag: a backend with no mapping does not support `--effort`, full stop
(`EFFORT_UNSUPPORTED`).

## Host config

`host.json` lives outside every repo, at `$XDG_CONFIG_HOME/kb-dispatch/host.json` (else
`~/.config/kb-dispatch/host.json`) — one file per host, shared by every repo that host dispatches:

```json
{
  "schema_version": 1,
  "backends": {
    "openrouter": { "secrets_file": "~/.secrets/dispatch.env" }
  },
  "profiles": {
    "aws": { "AWS_ACCESS_KEY_ID": "~/.secrets/aws.env" }
  }
}
```

A leading `~/` (or exactly `~`) expands against this host's `homedir()`; every other path must be
absolute. Presence of a backend or profile+variable entry IS the reachability fact — there is no
separate boolean flag: a backend absent from `host.json` is not reachable from this host, even when it
needs no key (`secrets_file: null` still counts as present and configured; absence does not). Every
backend a repo dispatches to must be listed here, with `secrets_file: null` when it needs no key. One
name means one secrets file for every repo on the host.

The optional `mounts` table declares the data roots a handoff may reference by NAME instead of absolute
path — a handoff whose mounts live under the home folder then commits and moves without carrying any
host path:

```json
{
  "schema_version": 1,
  "backends": {},
  "profiles": {},
  "mounts": {
    "dataset": { "path": "~/data/dataset", "access": "ro" },
    "scratch": { "path": "/mnt/scratch", "access": "rw" }
  }
}
```

A mount name matches `/^[A-Za-z0-9][A-Za-z0-9_-]*$/`; an entry carries exactly `path` (absolute, or
`~/`-expanded like every other host-config path) and `access` (`"ro"` or `"rw"`). A handoff writes
`host:<name>` (the whole root) or `host:<name>/<sub path>` (a sub path under it — never empty,
`.` or `..` components, and it must resolve inside the mount root) in `data_mounts`/
`export_mounts`. Admission resolves the reference to an absolute path on THIS host and everything
downstream — the jail binds, the worker prompt, the export-mount scan — uses the resolved path; the
committed handoff keeps the authored `host:` text, and the response doc's `## Mount Writes` headings are
relabelled to the authored entries too. `data_mounts` entries bind read-only whatever access the host
gives them; an `export_mounts` entry may not name an `ro` mount. Absolute entries keep working
unchanged and are deprecated; a later change refuses them, so move handoffs to the `host:` form.
One name means one root for every repo on the host. A malformed `mounts` entry
fails `host.json` as a whole, so every dispatch on the host refuses until it is fixed, as for
`backends` and `profiles`. A kb checkout older than this change refuses a `host.json` that has a
`mounts` key (unknown key), so update kb on every host before adding one.

Four refusals gate this cutover:

- **`HOST_CONFIG_NOT_FOUND`** — `host.json` is absent (or its path cannot be resolved — no `HOME`, no
  `XDG_CONFIG_HOME`), naming the path dispatch looked for.
- **`BACKEND_NOT_CONFIGURED`** — the resolved backend is absent from `host.json`'s `backends`, or
  `backends.json` sets `api_key_env` while the host entry has `secrets_file: null`; naming the backend
  and the host config path.
- **`PROFILE_NOT_CONFIGURED`** — a granted profile, or one of its `inject` variables, is absent from
  `host.json`'s `profiles`; naming the handoff, the profile, the variable when one is missing, and the
  host config path.
- **`MOUNT_NOT_CONFIGURED`** — a `host:<name>` mount reference names a mount absent from `host.json`'s
  `mounts` table (including prototype-aliasing names like `toString`, matched by own-key only); naming
  the handoff, the entry, the mount name, and the host config path.

`init-dispatch` writes an empty, valid skeleton (`{ "schema_version": 1, "backends": {}, "profiles": {}
}`) once, if absent, and never touches an existing file. `check-environment` reports this file's path,
whether it exists, and — compared against the target repo's own tables — every backend and profile it
does not yet cover.

## Delivery

Only `implement` mode delivers. After the worker exits, the pipeline runs one **stage → check → land**
pass over a single tree: the tree the check approves is exactly the tree that lands.

**Stage.** A `bash` script in the clone (`set -euo pipefail`) seeds a temporary index from `base_sha`,
stages the full worktree delta (`add -A`), drops the write scope's untouched skeletons (the paths
`precreateWriteScopeSkeleton` created and the worker never touched) by an exact path match against
their own index entries only — never the whole index — writes the tree, and prints `TREE <sha>` before
it writes a raw, NUL-delimited `--raw` listing of the change to a file. Every git call of the stage
script runs with `--literal-pathspecs`, so a skeleton path holding `[`, `*` or `?` matches only itself
(and, for a skeleton path the worker replaced with a directory, the directory's own contents — the
drop's own compare still only removes an entry whose path equals the skeleton path byte for byte). Every
host-side git call inside the clone
runs as `git --attr-source=<ATTR_SHA> -c core.autocrlf=false -c core.eol=lf -c core.hooksPath=
-c core.fsmonitor=`. `ATTR_SHA` is the mother repo's `HEAD` at admission — never a chained `base_ref` —
so a worker's `.gitattributes` cannot select a host filter, and no nested-repo config runs. A non-zero
stage exit is `DELIVERY_FAILED`: no content is named and nothing lands.

**Check.** The parser fails closed on a bad stdout grammar, a missing or truncated listing, or a listing
past `MAX_BUFFER_BYTES`. The stage result is judged in this fixed order, and the first hit decides:

1. `no_delta` — `TREE` equals `base_sha^{tree}`.
2. a gitlink (mode `160000`) anywhere — an embedded repo is not a change to commit.
3. every changed path against the *unwidened* `write_scope` (directory-prefix or exact match; both ends
   of a rename; an entry that ends with `/` is a directory prefix, any other entry matches one path).
4. every launch value, in every match form, against the content of every staged blob (each blob read in
   TypeScript host-side via `git cat-file --batch`, never `git diff --text`) and every change-named path.

A hit on 2 or 3 is `refused_out_of_scope` for those paths; a hit on 4 is `secret_in_diff` — the verdict
names the variables, never the value. The blob scan is capped at 256 MiB (`DELIVERY_SCAN_CAP_BYTES`) and
fails closed (the run is `DELIVERY_FAILED`) if the cap, a missing object, or the wall-clock limit is hit
— it never silently skips a blob. Every delivery step — the stage script, the scan, the quarantine diff,
and land — runs under the same limit, `delivery_step_timeout_seconds` (`wiki/.dispatch/limits.json`, 900 s
by default); the stage script and the scan
share it, the scan getting whatever is left of the step's clock once the script's own output is parsed. A
step the limit stops fails `DELIVERY_FAILED` with a message naming the step and the limit in force, for
example `Stage step timed out after 900 s.` or, for the scan itself, `Stage step timed out after 900 s in
the staged-tree scan.`
There is no retry.

Independently of the stage, once the worker and its forwarder exit the pipeline walks every
`export_mount`, selects the entries this run wrote (by change time), streams each regular file and reads
each symlink target through the same matcher, and refuses the whole run with `DELIVERY_FAILED` — naming
the variables, never the bytes — if any holds a granted value. The scan shares the same byte cap and adds
a 10,000-file cap; over either cap it fails the run. That refusal is decided before the stage verdict and
before a non-zero worker exit, so a worker that leaks a value and then fails is reported as the leak, not
the failure.

**Land.** A clean tree is committed with `commit-tree TREE -p base_sha` and a pinned identity
(`kb-dispatch <dispatch@kb.local>`), then pushed with compare-and-swap semantics onto
`refs/heads/dispatch/<work item>` — the one branch of the implement handoff's work item; the first
land creates it, a later one advances it from the tip the run was cut from, and a branch whose
commits are all reachable from `HEAD` is replaced rather than extended. The land script prints
exactly one token — `DELIVERED:<sha>`,
`IDEMPOTENT`, or `CONFLICT:<tree>`. The same tree from the same base is an idempotent no-op; a different
tree from the same base is a structured `conflict`, never a clobber. Land runs under the same
`delivery_step_timeout_seconds` limit as every other delivery step; a step the limit stops fails
`DELIVERY_FAILED` with `Land step timed out after <n> s.`, naming the limit in force, with no retry.

On any refusal the pipeline writes the enumerated diff to `quarantine.diff` in the run dir, through the
value scrubber, so it holds no plaintext credential; a diff that exceeds `MAX_BUFFER_BYTES` fails the
run with `DELIVERY_FAILED` rather than truncating or committing.

| Outcome | Meaning |
|---------|---------|
| `delivered` | Landed onto `dispatch/<work item>`; branch + commit + changed files reported |
| `no_delta` | Worker ran but produced no tree change |
| `no_changes` | Advisory mode (nothing to deliver), or an idempotent re-delivery |
| `refused_out_of_scope` | A changed path fell outside `write_scope`, or any path is a gitlink (embedded repo); diff quarantined to the run dir |
| `secret_in_diff` | A granted credential's value appeared in a staged blob or change-named path; diff quarantined |
| `conflict` | `dispatch/<work item>` already carries a different tree from the same base |

Advisory modes (`code_review`/`redteam`/`research`) never reach this gate at all — their §-envelope
grants no write authority. The pipeline still runs the same stage script for them, but with an **empty
`write_scope` and no skeleton paths**, purely as a mutation check: every staged or ignored path is a
stray mutation, reported as a warning (`advisory-mode worker (<mode>) modified <n> file(s) — mutations
discarded: ...`) and discarded when the ephemeral clone is torn down. The check is detection only — a
failed stage is never fatal and never blocks capture — and the run's delivery stays `no_changes`,
because the worker's own response *is* the deliverable.

## Capture and Provenance

After delivery (or the advisory no-op), the pipeline writes the canonical response document to
`wiki/handoffs/HO-XXXX.response.md` and merges provenance fields back into the HO's own frontmatter
(see "Written back by the pipeline" above). Both writes are auto-committed immediately — identity
`kb-dispatch <dispatch@kb.local>`, message `chore: dispatch HO-XXXX <outcome> (<model>)`, best-effort
(a commit failure warns, never fails the run).

A run has one outcome, decided once when the response doc is written. The response doc's `outcome` and
`reason`, `state.json`'s `status`, `outcome` and `reason`, the artifact commit subject, the
`dispatch --wait` line, `wait-for-run`'s exit code and `status` all carry it; `delivery_status` stays the
delivery gate's own result, `no_changes` for every advisory run; an advisory run whose worker process
failed or left an empty transcript is `failed` on every surface, and `wait-for-run` exits 1 for it.

Dispatch writes no host path into a file it commits: the canonical response doc, a derived review
handoff's Context, and the merge-delivery judgments and override records. It rewrites the repo root to
`.`, the dispatch clone root to `~/.kb-dispatch/clones` and the home folder to `~`, longest first, and
also their real paths. Committed surfaces are also stripped of ANSI escape sequences before the
rewrite, so a color code sitting directly before a path can never defeat the rewrite's segment
boundary check. The run dir keeps the raw text, and the reviewer reads the raw evidence JSON
there. Author-written handoff fields (`data_mounts`, `export_mounts`, free text) are not rewritten —
a `host:<name>` entry commits as authored, and the response doc's `## Mount Writes` section is
relabelled to the authored entries (resolved paths would be host-specific bytes in a committed file);
only the run-dir prompt tells the worker the resolved paths.

Every non-`research` mode's terminal output carries a `kb-dispatch-recovery.v1` fenced block —
structured evidence (outcome, findings, kind) extracted from the worker's own last message.
`research` is prose-only and never emits it. For `implement` the block is diagnostic evidence only and
never changes the run's verdict; for `code_review`/`redteam` the block *is* the deliverable, and a
missing or invalid block drives the response doc's verdict to `failed` (`missing_review_artifact`).

The schema handed to claude/codex implement runs for constrained decoding (DEC-0037) requires a
`report` field — the full human-readable report — because those backends' final message IS this JSON
block, with no separate chat message left for prose. `## Worker Report` renders a valid block's non-empty
`report` when present, falling back to the worker's raw final message otherwise (pi implement and every
reviewer/redteam/explorer/research run, none of which populate `report`, are unaffected). `report` is
optional+nullable in recovery-block.ts's validator for every role/family — only this one schema file
requires it.

The response doc's own frontmatter also stamps three fields distilled from that evidence, so
downstream consumers (e.g. `merge-delivery`) can read a fact instead of re-parsing the rendered
`## Worker Report` markdown:

- `recovery_outcome` — the block's `reported_outcome` string (e.g. `passed_no_blocking_or_medium_findings`)
  when a valid block was extracted; empty string otherwise.
- `recovery_valid` — boolean; whether a valid `kb-dispatch-recovery.v1` block was extracted at all.
- `worker_report_chars` — the trimmed length of what `## Worker Report` actually renders (a valid block's
  `report` field when present, else the worker's final assistant message — the same resolution the
  section itself uses); the fail-closed "did a review/run actually happen" fact, independent of whether
  it carried a parseable block.

A `findings[].affected_paths` entry whose `path` fails the repo-relative guard — absolute, a Windows
drive letter, a null byte, `~`, or a `.`/`..` segment — is dropped from that finding instead of
invalidating the block, when that is the entry's only defect; every other defect of an entry (not an
object, a `path` that is not a string, a bad `line`, an extra key) still invalidates the block, as does
any other defect anywhere else in it. `recovery_valid` stays `true` for a block with a dropped entry, and
the response doc's `## Recovery Signal` section names each dropped entry by finding id and position,
outside the `### Findings` table and never printing the dropped path value. A block invalid for some other
defect lists the dropped entry too: its diagnostics name the other defect alongside the dropped entry, by
finding id and position, never the value.

A response doc written before this change carries none of these three fields — consumers must refuse
loudly on that absence rather than falling back to parsing the markdown body.

Every run's response doc frontmatter also stamps which agent files the run's prompt was built from
(`assemble.ts`'s `assemblePrompt`, loading each through `agent-files.ts`'s `loadAgentFile`): the worker's
own `agents/<mode>/prompt.md`, the files it shares under `agents/_shared/`, and for an implement run its
response files. One line, in the form `changed_files` uses:

- `agent_files` — `["<path>@<sha256>", ...]`, sorted by path, each path relative to kb's own root and each
  hash the hex SHA-256 of that file's raw bytes at run time.

Every sentence of a worker's own prose is one of these files; the assembler joins them in a fixed order and
fills only the role and the base ref.

A run's `worker-output.log` is its transcript: Codex (`--json`) and Pi (`--mode json`) write their event
streams there, and a Claude worker runs with `--output-format stream-json --verbose`, so its log holds
each event as it happens and ends with the `result` event capture reads. `transcript_sha256` is the hex
SHA-256 of the run folder's `worker-output.log` bytes: in the response doc frontmatter of every run that
reaches capture, and in `state.json` at the run's terminal write, except a cancelled run's write. `cleanup`
deletes the run folder after 7 days; the committed response doc keeps the hash. The log holds tool
outputs, such as file contents and command output; the scrubber removes known secret values only, so
treat a run's log as sensitive.

## Base Drift Gate

A fresh-HEAD HO (`base_ref` null — the normal "cut from current HEAD" path) must carry the commit it
was checked against. Admission compares that stamp to what the worker will actually see, restricted to
the **declared paths** — `write_scope` ∪ `read_first` ∪ the HO's own WK file
(`wiki/issues/<work_item>.md`). Any difference refuses with `BASE_DRIFT`.

| Wiki shape | Code-repo check | Wiki check |
|---|---|---|
| tracked (normal repos) | `git diff --name-only <base_sha> <current HEAD> -- <declared paths>` in the repo root | none — wiki paths already live in the code repo |
| nested-private (`wiki/` is its own git repo) | same command, declared paths **minus** `wiki/…` | `git diff --name-only <base_wiki_sha> -- <wiki paths>` against the **working tree** in `<repo>/wiki` (the jail binds the live wiki dir, DEC-0039), with `git status --porcelain` folded in so never-committed files count too |

**Stamp validity.** A stamp must be a full hex SHA (40 or 64 chars) that names a commit in the right repo. Anything else — missing, `main`, an abbreviated SHA, or an unknown commit — is refused as "no valid `base_sha`" (or `base_wiki_sha`).

**Refusal messages.** No valid stamp:

```
Handoff HO-0015 has no valid base_sha. Re-read the task against today's code, then call `dispatch` again; it writes a new handoff stamped at the current HEAD (git rev-parse HEAD; currently <sha>).
```

Declared files changed:

```
Handoff HO-0014: 3 declared file(s) changed since base_sha <stamp>.
Changed: packages/dispatch-core/src/pipeline.ts, packages/dispatch-core/src/delivery.ts, wiki/issues/WK-0134.md
Commits:
  6271586 fix(dispatch): WK-0148 — add missing error handlers on child-process stdio pipes (DEC-0040)
Re-read these changes against HO-0014 and WK-0134, then call `dispatch` again; it writes a new handoff stamped at the current HEAD (git rev-parse HEAD; currently <sha>).
```

For the wiki stamp, substitute `base_wiki_sha` / `git -C wiki rev-parse HEAD`. When files differ but no commits are listed (uncommitted or rewritten-history edits), the `Commits:` line reads `none listed (uncommitted changes or rewritten history)`.

**The fix.** Re-read the listed changes against the HO and its WK, then call `dispatch` again; it writes a new handoff stamped at the current HEAD — no commit is asked for here, and nothing sets the stamp by hand.

**Uncommitted read_first inputs (DEC-0047 A2 R9).** Before the base-drift check, admission
refuses `UNCOMMITTED_READ_FIRST` when any `read_first` entry the worker reads from a working tree has
uncommitted changes, in either wiki shape. A chained HO's entries that resolve against `base_ref` (see "Where read_first resolves")
are committed by construction and are not checked.
The clone is cut from a commit, so uncommitted code-repo bytes never reach the worker; a nested-private
wiki is bound live, so its uncommitted bytes reach the worker, but the response's `wiki_commit` does not
record them. The message names the files and the remedy, the same in both chain positions: commit
them, then call `dispatch` again; it writes a new handoff stamped at the new HEAD.

The dirty-tree gate (`DIRTY_REPO`) covers only `write_scope`. An advisory HO (empty `write_scope`) skips
it, so kb's own uncommitted outputs (a fresh HO file, `wiki/.id-state.json`, another session's dispatch
stamp) never block an advisory dispatch.

**Chained-HO exemption.** An HO with `base_ref` set runs on an immutable `dispatch/` branch and is exempt from this gate — the orchestrator is expected to update its WK mid-chain by design.

## Post-Run Lifecycle Tools

Mechanical lifecycle capabilities that close the manual gaps in the dispatch loop:

### `status` and `stop-run`

`status` reports repo-wide run state: each run's outcome before its delivery status, plus active runs and
the 10 most recent terminal runs, each with model, delivery status, branch, heartbeat age, and (for active
runs) a log tail and turn/file-touched projection.

`stop-run` kills a running dispatch by run id and marks its state `cancelled`; an already-terminal run or
an already-dead process is a no-op success, not an error. For a v2 run it signals the recorded `pid`
only, never the process group: the controller (dispatch-controller-entry.ts) owns teardown of its own
non-detached children itself (the forwarder, any setup child, and — once a cancel reaches that point — a
kept-work land's own bash/git children), so signaling the group directly, as a repeated `stop-run` call
would, could kill a land mid-flight. v1 runs, which have no such controller, still signal the process
group. A second `stop-run` call while a cancel is already under way reaches the same controller, which
the in-flight SIGTERM handler already guards against running twice, so the repeat is a no-op rather than
a second signal race.

What the controller's SIGTERM handler does depends on whether the worker had already finished:

- **Worker not yet finished** (still spawning, or the worker call is still running): the handler stops the
  worker the same way a watchdog timeout does, lands its uncommitted work as a kept commit with the same
  stage -> check -> land protocol a watchdog kill uses (see "Model and Backend Configuration" above),
  removes the clone (a failed land keeps it and names it in `kept_clone`), then writes `cancelled`. This
  can take up to about 46 minutes in the worst case (`SALVAGE_BUDGET_MS`, the same budget a watchdog-kill
  land uses), when the stage step, the quarantine diff and the land of a kept-work land each run to the
  900 s default, on top of the plain cleanup bound below. The bound counts the default, never a raised
  `delivery_step_timeout_seconds`, so with a raised setting a stop can stop waiting before such a salvage
  ends.
- **Worker already finished** (delivery, host validation, or capture is in flight, or already done): the
  handler keeps the simpler behavior it always had — it marks the state `cancelled` first, then stops the
  tunnel forwarder and scrubs the run dir's forwarder files, both bounded by a 15 s cleanup cap. Because
  the state flips before the scrub finishes, wait for the controller process to exit before reading the run
  dir — a still-running controller may still be rewriting those files. A delivery that lands before the
  controller exits can leave a `dispatch/<work item>` branch while `state.json` still says `cancelled`
  (the cancel handler's own write wins the race); the clone in that case stays, named in `kept_clone`, until
  the next dispatch of the handoff recovers it, or the 24 h orphan sweep removes it.

Either way, `state.json`'s cancelled write carries `salvage_status` and `kept_commit` when a kept-work
land was attempted — the same two fields a watchdog kill writes (see "Model and Backend Configuration"
above) — and omits them otherwise. `stop-run` itself returns within about a minute (`STOP_RUN_WAIT_MS`,
stop-run.ts): it waits for the signaled process to actually exit, or for `state.json` to reach a terminal
status, whichever comes first; if neither happens within that minute it returns a note saying the cancel
cleanup may still be running and names `state.json` as the place to read the final outcome, including the
two kept-work fields, once it ends.

### `dispatch` with `mode: code_review`

`dispatch` with `mode: code_review` creates a `code_review` HO from a delivered `implement` HO, then
starts it in the same call, using the host validation evidence for the
delivery (see "Host Validation Evidence" below; it reuses the evidence the delivery already produced). `title` = `Code review: <implement_title>`,
`reviewed_run` stamped to the implement's latest run whose outcome is `delivered` and that left a
delivery branch, `reviewed_sha` stamped to the delivery branch head that was validated, and a
`### Host Validation Evidence` section rendered from the evidence JSON into the HO's Context.

**Chain.** `dispatch` with `mode: code_review` takes the work item, not a handoff id: the reviewed chain
is every commit in `HEAD..dispatch/<work item>` in the mother checkout — exactly the range
`merge-delivery` ships. No branch for the work item (or one whose commits are all reachable from
`HEAD`, which counts as none) refuses `BAD_RECORD`, naming the work item and saying it has nothing
unmerged to review. Each commit must have exactly one
parent (else `BAD_RECORD` naming the commit, "merge commit") and the subject `dispatch: HO-XXXX` (else
`BAD_RECORD` naming the commit and its subject); its named `wiki/handoffs/HO-XXXX.md` is read live from
disk (never from the commit's own git tree — DEC-0039) and must parse with `mode: implement` (else
`BAD_RECORD` naming the commit, the HO, and its mode). The newest commit's own handoff id is the head the
review is derived for; one branch per work item means there is no longer a separate id to check it
against. A member already reachable from `HEAD` is excluded by the range
itself. The chain is computed against `HEAD` at derive time, so the merge target the Objective names is
`HEAD`'s branch at that moment.

**The chain end still merges with HEAD.** Right after the chain walk succeeds, a trial merge of the
delivery branch with `HEAD` runs before anything else: a conflict refuses `SLICE_NOT_READY` with
`detail.reason` `conflicts_with_head`, naming every conflicted path, and writes no review handoff — before
`undeliveredSlices` even runs, so a conflicting chain never refuses `SLICES_UNDELIVERED` instead. The way
out is `dispatch` with `work_item` and `resolve_conflicts: true` (see "Resolving a conflict with HEAD"
above).

**Every slice first.** Right after the chain walk succeeds, `undeliveredSlices` reads each distinct
`work_item` among the chain members' handoffs from `wiki/issues/<work_item>.md` on disk, reads its
`## Slices` table, and checks which rows the chain delivers — and, via `mergedSliceDeliveries`,
which rows a commit already merged into `HEAD` delivers. A row counts as delivered only by a
delivery, never by its own status cell; a row with no delivery whose status is closed is not
required. When any work item has a required row with no delivery, derivation refuses
`SLICES_UNDELIVERED`, naming each work item with its undelivered rows: a code review covers the
whole work item and is derived only after its last slice delivers. No review handoff is written.
Next step: build the named slice with `dispatch`. A row that will not be built is an operator
decision: stop and report. A fix-up after a finished whole-chain review
still derives — every row is then delivered.

**Objective and Expected Output (Specification 2).** Both are fixed sentences built only from
identifiers — the head HO id, the delivery branch, `reviewed_sha`, the merge target, and one line per
chain member (oldest first) naming its HO id, `work_item`, and single-commit range — never copied from
the implement HO's prose. The full reviewed range sits alone on its own
`Range under review: <range_base>..<head_sha>` line (`range_base` is the parent of the oldest member's
commit; it is prose here, never the `base_sha` frontmatter stamp, which stays empty for a chained HO), so
the reviewer cannot confuse it with any one member's range.

**Fields copied vs. set by mode (Specification 3).** Copied from the head implement HO: `initiative`,
`area`, `work_item`, `credentials`, `data_mounts`, `vars`. Set by the review mode, never copied:
`write_scope: []`, `runtime_envs: []`, `web: false`, `export_mounts: []` — the implement envelope exceeds
what `code_review` may declare (`ENVELOPE_EXCEEDS_MODE`, DEC-0047), and copying `export_mounts` would hand
the reviewer write access. The implement HO's `export_mounts` entries are appended to `data_mounts`
instead, read-only, so the reviewer can read what the implement exported. `validation` is one fixed
sentence pointing the reviewer at the Host Validation Evidence (DEC-0047); the implement's validation
text is never copied. Unchanged: `title`, `subject`, `allowed_agents`, `mode`, `base_ref`, `reviewed_run`,
`reviewed_sha`, and the Host Validation Evidence in Context.

**read_first (Specification 4).** The union of every chain member's `read_first` (head first, then older
members), deduplicated and filtered through `readFirstEntryExists` — the one existence predicate
shared with admission's `checkMissingReadFirst` (the rule in "Where read_first resolves") — then kb's
default reading list, the repository's `code_review` standing docs and the work item's `docs` entries
("Reading lists" below), with the member union as `already`. Unlike a slice, a fix-up or a job, a
reading-list entry missing at the delivery branch is never refused here: the chain under review may
itself delete or move a listed doc. `DeriveReviewResult.droppedReadFirst` lists every such entry —
a chain member's own `read_first` entry the filter dropped (e.g. a file the implement deleted on its
branch), or a `reading.json` standing doc or work item `docs` entry missing at the branch — so the
derived review's own `read_first` never carries an entry admission would refuse. kb's default, missing
at the branch, is left out and never reported, the same as on a slice.

**Acceptance (Specification 5).** The union of every chain member's acceptance criteria, oldest member
first, each criterion prefixed `[HO-XXXX] ` with its own HO id. Text is otherwise copied verbatim, never
rewritten.

**Reviewer framing — the rules line (Specification 6).** `assemble.ts`'s `code_review` framing is fixed
text that never parses the Objective; it points the reviewer at the Objective's own
`Range under review:` line (defaulting to `git diff HEAD~1 HEAD` when an HO, derived or hand-authored,
names no such line) and tells the reviewer to check the change against the acceptance criteria and the
rules written in the docs of its reading list, naming the specific rule in each finding that cites a rule
violation, and to report every real defect with a concrete failing case, or the rule it breaks quoted with
its doc. This applies to every `code_review` HO, not only derived ones.

**Coverage: a review after a finished review covers only what follows it.** A chain review is
*finished* when it is a `code_review` HO whose `base_ref` is a chain member's branch, it has a
`reviewed_sha`, and its response doc records a run that completed (`outcome: delivered`) and holds a
valid block or a non-empty report (`recovery_valid`, `worker_report_chars > 0`; the same frontmatter
`merge-delivery` reads, through the same definition). A review whose run failed, timed out or was
cancelled is not finished, whatever text it left. Among the finished reviews whose `reviewed_sha` is the
head or an ancestor of it, the nearest to the head is the earlier review `R`; a finished review whose
sha is not an ancestor of the head, or is not a commit in the repository, is ignored.

- No such review: the whole chain is reviewed, as described above.
- `R` is the head: `BAD_RECORD` — `Review <id> already covers the head <short sha>; nothing is
  unreviewed. Next step: judge that review's findings and call merge-delivery for <implement id>; it
  checks the test evidence again itself.` A hand-authored `code_review` carries no `reviewed_run` or
  `reviewed_sha` stamp, so it is not a coverage candidate and cannot pass the merge gate without an
  override.
- `R` is before the head: a fix-up review. The range under review is `R..<head>`; only the chain members
  whose delivery commit is in that range are listed, and `read_first` and `acceptance` come from them
  alone (kb's default reading list, the `code_review` standing docs and the work item's `docs` entries
  still added). The Objective keeps its fixed-text form and says that the review covers
  only the commits after review `<R id>`, that each finding under "Findings this fix-up was asked to fix"
  must be fixed with a test that fails before the fix and passes after it, that these commits must add
  no new defect, and that code outside the range is not re-reviewed except where these commits change
  its behaviour. The Context gains, after the Host Validation Evidence, a "Findings this fix-up was asked
  to fix" section holding each covered member's `fixup_context` verbatim under its HO id, in a code fence
  longer than any backtick run inside the text (`(none recorded)` when it has none). One fixed sentence
  above the fences says the text was written by the orchestrator and is not evidence. Stamps
  (`reviewed_run`, `reviewed_sha` = the head), the Host Validation Evidence, the copied fields and
  `base_ref: dispatch/<work item>` are as for a whole-chain review.

`DeriveReviewResult` reports `kind` (`whole_chain` or `fixup`), the `range` covered, and for a fix-up the
`earlierReviewId`. `merge-delivery` still requires one judgment per finding of every review on the chain.

`DeriveReviewResult` carries no test output. `hostValidation` is the summary a dispatch run result also
carries: `{ "status": "pass", "commandCount": <n> }`, or `{ "status": "fail", "failedCommands": [...] }`
with a `baseline` entry when the evidence holds a baseline (`{ "status": "ran", "alsoFailing": [...] }` or
`{ "status": "not_run", "reason": "..." }`). `evidenceRelativePath` is the path of
`validation-evidence.json` relative to the repo root. Every step's output tail is in that file, and in
the review HO's Context.

Starts the review's run in the same call — writing the review and starting it is one step now.

Refusals: implement not found, mode != implement, not delivered (response doc missing), no delivered run
with a delivery branch, delivery branch missing, a bad chain record (merge commit, non-`dispatch:`
subject, unparsable or non-implement member HO, wrong newest commit, or an empty range — all
`BAD_RECORD`), malformed `validation.json`, or a validation run that could not be carried out at all (bad
runtime path, clone or bwrap failure).

### Host Validation Evidence (DEC-0047)

Advisory workers never run the project toolchain. The host runs the operator's registered validation
commands against the delivery commit and records what happened. The review judges the diff plus that
evidence, and `merge-delivery` gates on it.

**Registry.** `wiki/.dispatch/validation.json` is the only source of commands the host runs. HO
`validation` entries stay worker instructions; the host never parses or executes them. The file is
strict: an unknown key, a shell string instead of an argv array, or a missing timeout refuses with
`BAD_RECORD`. With no file, there are no registered commands: the host runs nothing and the evidence
records zero commands. Put a parallel suite's worker count in the repo's own test config, not in a
registered `argv` or `env`. The host runs `argv` as written, so the worker, the host and CI all
inherit the config value. The dispatch layer ships the playbook to consuming repos as
`docs/parallel_tests.md` (source `install/docs/parallel_tests.md`). `merge-delivery` then refuses
`NO_VALIDATION_REGISTRY` unless an operator overrides. A file whose `commands` list is empty counts
the same, even with a `setup` step.

```json
{
  "schema_version": 1,
  "setup": { "argv": ["npm", "ci", "--ignore-scripts"], "timeout_ms": 600000 },
  "commands": [
    { "name": "typecheck", "argv": ["npm", "run", "typecheck"], "timeout_ms": 600000 },
    { "name": "test", "argv": ["npm", "test"], "timeout_ms": 900000 }
  ],
  "env": { "FORCE_COLOR": "0" },
  "runtime_paths": ["/opt/node-22"],
  "data_mounts": ["/srv/fixtures/golden"]
}
```

| Key | Meaning |
|---|---|
| `setup` | Optional. Runs first and is the only step with network. npm lifecycle scripts are forced off (`npm_config_ignore_scripts=true`). If setup fails, no command runs. |
| `commands[]` | `name` (`[A-Za-z0-9._-]+`, unique), `argv`, `timeout_ms`. They run in order, network-denied. |
| `env` | Extra variables for every step. `PATH`, `HOME`, and `TMPDIR` are reserved. |
| `runtime_paths` | Absolute runtime roots. Each must have `bin/`, live under `$HOME` or a system root, and not be `$HOME` itself. Each is bound read-only, and its `bin/` goes first on `PATH`. |
| `data_mounts` | Absolute read-only data/fixture paths — the same entry rule as a handoff's `data_mounts`: absolute, exists on disk, outside the repo root; no `$HOME`/system-root requirement and no `bin/`. Each is bound read-only at the path as declared (a symlinked entry is bound at its link path, not canonicalized), into every step of both the delivery run and its baseline. An entry equal to, or an ancestor of, the dispatch clone root is refused. Absent = no data mounts, and the registry fingerprint is unchanged from before this key existed. |

**What a registered command may read.** Registered commands must not read, discover or glob files under
`wiki/`: give a test runner a path or a pattern that names the test directories. `merge-delivery` counts
a change in a path under `wiki/`, other than under `wiki/.dispatch/`, as covered by a passing run on a
tree without that change (`merge-delivery`, precondition 7). This is a stated limit, revisited when main
turns red from a cause under `wiki/`.

**Confinement.** Each step runs in a bwrap jail over a fresh temp clone of the delivery sha (bound
writable), built by the same generic jail layer the workers use. Nothing derived from the delivery runs on
the host outside the jail. The env is an allowlist (`--clearenv`): `PATH` (runtime `bin/` dirs, then
`/usr/local/bin:/usr/bin:/bin`), `HOME=/tmp`, `TMPDIR=/tmp`, and the registry `env`. No host variable
reaches a step, whatever its name. Commands run with `--unshare-net`; bwrap brings loopback up, so local
test servers work and egress fails. Setup is the one step that keeps network, so it also gets the
resolver bind: when the host's `/etc/resolv.conf` is a symlink whose target lies outside the
jail's curated system roots (WSL2: `/mnt/wsl/resolv.conf`, never bound wholesale), the jail ro-binds
exactly that resolved target file at the same path so DNS resolves. `.env` and `.claude/` in the clone are masked. stdout and stderr are
each kept as a 16 KiB tail. On timeout the whole process group gets `SIGTERM`, then `SIGKILL` after 5 s,
and the runner waits for the exit before it records the result.

**Jail hermeticity contract.** The Confinement paragraph above states the jail's shape; this
is the contract a repo's own test suite writes to when it runs as a registered `commands[]` step.
*Validation commands* are network-denied (`--unshare-net`; bwrap still brings loopback up, so local test
servers work) and run with a `--clearenv` allowlisted env — `PATH` (runtime `bin/` dirs, then
`/usr/local/bin:/usr/bin:/bin`), `HOME=/tmp`, `TMPDIR=/tmp`, and the registry's own `env` — inside a fresh
temp clone of the delivery sha whose absolute path the suite does not control and must not assume. The
*optional setup step* is the one exception: it DOES get network (so `npm ci` etc. can reach the registry),
with npm lifecycle scripts forced off. A suite that depends on something outside this contract — a host
binary not on the allowlisted `PATH`, a real absolute path, an env var the registry does not declare —
fails inside the jail even when it passes on the host unconfined.

The fix is never a skip list, a jail marker env var, or a `wiki/.dispatch/validation.json` exclusion —
each of those hides the gap instead of closing it. A test that needs a capability the jail may not have
probes that capability directly (never a proxy, never "any error occurred") and self-skips on that probe
alone, with `describe.skipIf`/`it.skipIf` and a reason naming the capability; a jail-skipped test still
runs on the host gate, so it never goes dark everywhere. Most failures are not even a missing capability —
they are a test accidentally depending on real host state (an installed CLI, a real file, a real network
service) that the hermetic jail does not carry; the fix there is to make the test's dependency a fixture at
its own public seam, not a skip.

**When it runs.** The pipeline runs host validation right after every `implement` run that delivers, so a
delivery has evidence before anyone reviews it. A red suite does not change the run's `delivered` outcome;
it is recorded in the evidence. If validation cannot run at all (unreadable registry, jail failure), the
delivery stands, no evidence file is written, and the response doc says `not run` with the cause. The
response doc carries one line under `## Outcome`: `Host validation: pass.`, `Host validation: no command
ran (none registered in wiki/.dispatch/validation.json); merge-delivery refuses NO_VALIDATION_REGISTRY
unless an operator overrides.`, `Host validation: fail
(<failed command names>).`, or `Host validation: not run (<reason>).` A step the host stopped at its time
limit is named apart from a failed one, with its limit in seconds — `Host validation: fail (pytest: timed
out at 900 s).`, or `Host validation: fail (lint; pytest: timed out at 900 s).` when one step failed and
another timed out. For a timed-out step the line also gives the host's 1-minute load average and CPU count
read when the step ended, says a timeout is not a test failure and needs no fix-up, names the gate calls
that run the validation again (the next review or slice `dispatch` call, and
`merge-delivery`), and names `timeout_ms` in `wiki/.dispatch/validation.json` as the limit to raise. A step
that fails by exit code or signal reads exactly as above, whatever else timed out alongside it.
A code review and `merge-delivery` reuse the evidence on
disk when it is for the same delivery sha and the current registry fingerprint and it passed; they run the
suite again when either changed. A stored red result is always re-checked (a flaky failure must not stick
to a delivery) and the evidence file is rewritten; a stored green is never re-run. A stored file that is
unreadable or malformed counts as stale: the cause goes to stderr, the suite runs again, and the file is
rewritten. Other modes never run
host validation.

**Baseline on red.** When a validation run of a delivery ends red, the host also runs the same registered
setup and commands, in the same jail conditions, on the base commit: the merge-base of the delivery sha and
the mother repo's current `HEAD` — unless every one of the delivery run's failed steps only timed out, in
which case the baseline does not run at all: a timeout says nothing about the code, and the run would only
double the load at the worst moment. When at least one step failed by exit code or signal, the baseline runs
the whole registry as always, and its facts and sentences below cover only the steps that failed (a
timed-out step alongside it carries no baseline note). The result goes into `validation-evidence.json` under
the optional
`baseline` field: `{ "status": "ran", "base_sha", "setup", "commands" }` with steps in the same shape, or
`{ "status": "not_run", "reason" }` when it could not run (no merge-base, clone or jail failure). The
baseline never changes `outcome`: red stays red. It does not run when the delivery is green, and a baseline
that cannot run does not fail the validation. The evidence block in the review HO states, for each failed
step, its result on the delivery next to its result on the base commit, and the response-doc line adds
`Also failing on the base commit: <names>.` when some of them also fail there, `The base commit passes the
same commands, so this delivery introduced the failure.` when none do, or says the baseline did not run,
with the reason. The merge gate reads the same facts to choose the next step it names (see step 7 of the
merge preconditions); the outcome stays red whatever the baseline says.

**Evidence.** The pipeline writes `validation-evidence.json` into the delivered implement run's dir; a code review and `merge-delivery` write it again when the stored result is red, missing or stale
(`.agent-runs/runs/<implement_id>/<run_id>/`). It holds `handoff_id`, `run_id`, `delivery_branch`,
`delivery_sha`, `registry_fingerprint` (sha256 of the effective registry), per-step `argv`, `exit_code`,
`signal`, `timed_out`, `duration_ms`, `stdout_tail`, `stderr_tail`, `result`, and an overall `outcome`
(`pass` only when setup and every command passed). A step with `timed_out: true` also carries `timeout_ms`
(its configured limit), `load_avg_1m` and `cpu_count` — the host's own 1-minute load average and CPU count,
read when the step ended; a step that only passed or failed by exit code or signal
carries none of the three. `schema_version` stays `1`: evidence written before this field existed reads and
renders exactly as it did before. Both tails are scrubbed at capture with the launch
value list (`loadKnownSecretValues(dir)`, built once per validation run); evidence written before this
scrubbing existed is not rescrubbed. A failing command is evidence, not an error: the
review still derives. This JSON is the record; the review HO's evidence section renders from it.

**Acceptance evidence.** At most one registered command's `argv` may hold the `{junit_report}` placeholder; at run time the host substitutes it with an absolute path inside the step's own clone, runs that one command, then reads the JUnit XML report back from that path before the clone is removed — the recorded step's own `argv` keeps the literal placeholder text, never the substituted path. When the chain being validated names at least one acceptance item with a `Check: test `<path>` "<name>"`` clause ("Author acceptance" in the planner role), the host also checks each named entry: the delivered tree at the validated sha (`git show <sha>:<path>`, an in-tree check — the test's own file, read from the commit, not the working copy) must contain the test's name literally, and the JUnit report, when one was read, must carry a matching, passing testcase. The result is written into `validation-evidence.json`'s optional `acceptance_evidence` field — present only when the chain names at least one such entry, absent otherwise, and never changing the top-level `outcome` or starting a baseline run on its own — as `{ report, entries, outcome }`: `report` is `read` when a JUnit report was read, or `absent`/`unreadable`/`not_registered`/`not_run` for why it could not be; `entries` lists every named entry across the chain, each with its `path`, `name`, the handoff ids that name it, whether it was found in the delivered tree (`in_tree`), its own `result` (`pass`, `failing`, `skipped`, `missing`, `ambiguous`, or `not_checked` when the report itself is not `read`), and `attribution` (`file` or `name`) naming which rule matched it. A report whose testcases carry no `file` attribute and no `classname` equal to the named path (Node's built-in runner's JUnit reporter writes neither) is matched by name instead: the candidates are every testcase whose own name equals or ends with ` > ` the entry's name. A unique candidate counts and is recorded as a match by name (`attribution: 'name'`), which does not prove which file ran it — the delivered-tree check still requires the name to appear literally in the named file. A name that matches more than one candidate is `ambiguous`, never `pass`. `outcome` is `met` only when the report was read and every entry passed, `not_checked` when the registered command did not run to its end, and `unmet` otherwise. The response doc's one acceptance-evidence line, right after the `Host validation:` line, takes one of four forms: `Acceptance evidence: met (<n> named tests).`; `Acceptance evidence: not checked (the test command did not run to its end).`; `Acceptance evidence: unmet: no readable test report (<report>).` when the report itself could not be read; or `Acceptance evidence: unmet: <path> "<name>" (<result>); ...` listing every entry that did not pass. This evidence is what delivered code reports about itself — a passing `met` line is not independent proof the worker did not game the report; the review and the operator still read the diff.

**Merge-result evidence.** When `merge-delivery` runs the registered steps on a merge result
(precondition 7), it writes `merge-validation-evidence.json` in the same run dir as the head's
`validation-evidence.json`. It holds `handoff_id`, `run_id`, `target_sha` (main's head), `delivery_sha`
(the evidence sha), `merge_sha`, `tree`, `registry_fingerprint`, the steps in the same shape, and
`outcome`. A stored record that passed under the same registry is reused when its tree differs from the
new merge result only in record paths; any other is run again and rewritten. When the merge result is
red, the same steps also run on main's head and are recorded under `baseline`, as for a delivery. The
tree, not the merge commit, is the key: the merge commit is built again on every call.

**Review dispatch.** A derived review is a `code_review` HO with a `dispatch/` `base_ref` and a
`reviewed_run` stamp. Dispatching one copies the evidence JSON and
`wiki/handoffs/<implement_id>.response.md` into the review's own run dir as `validation-evidence.json`
and `implement-response.md`. The run dir is bound read-only into every jail, so the reviewer reads both in either
wiki shape. A claude-family reviewer's settings allow `Read` on exactly those two files, besides the
clone-wide `Read`; nothing else in the run dir is granted. The prompt names the two paths and says that
executing tests or the toolchain is out of scope. If the evidence or the response is gone, the dispatch refuses; call `dispatch` again for the review. The copies
belong to the reviewer only: the merge gate never reads them.

### `merge-delivery`

Takes `work_item` (shape `WK-####`), never `handoff_id`. Finds the work item's chain end itself
(the same one branch per work item a `mode: code_review` dispatch uses) and merges that branch
(`dispatch/<work item>`) into the current branch. Every slice and every fix-up lands as its own commit
on that one branch, so its history carries every earlier member (`HEAD..dispatch/<work item>`, the same
chain a `mode: code_review` dispatch walks). After the merge it deletes that one branch, now that it is
fully merged (`git branch -d`, never forced). Local only — no remote
push. A work item with no unmerged delivery refuses `BAD_RECORD`, naming the work item; an id of the wrong
shape refuses `MISSING_FIELD`. While an implement run of the work item is active (`findActiveWorkItemRun`),
the merge refuses `ACTIVE_RUN_EXISTS`, naming the run and its handoff, before anything else is checked.

Trust boundary: a chain commit is recognised as a dispatch delivery by its commit subject and its
handoff's mode, not by a recorded run sha, so write access to the repository is trusted.

Preconditions (checked in order, fail-closed):
1. The work item resolves to its one branch, `dispatch/<work item>`, unmerged with `HEAD`.
   This is checked before the review lookup, because the chain is read from it. No implement run
   of the work item may be active.
2. Review evidence: the governing review is the newest finished `code_review` HO whose `reviewed_sha` is
   a commit of `HEAD..dispatch/<work item>` (the head included). A review with no `reviewed_sha`, or
   whose `reviewed_sha` is reachable from `HEAD` (an earlier, merged round of the same work item), counts
   for no chain. A fix-up delivery on top of a
   reviewed delivery needs no new review. A new slice on top of a reviewed delivery does (precondition 4).
   A review is finished when its response doc exists, records a run
   that completed (`outcome: delivered`), and holds a valid block or a non-empty report. A review that
   was derived and never finished (no response doc, a run that did not complete, a response doc with none
   of the evidence stamps, or an empty report) is ignored for governing and judging, so it never forces
   another review. When the chain has reviews and none is finished, the merge refuses, naming each review
   with its state (`no response doc`, `run did not complete: <outcome>`, `no evidence stamps` or `empty
   report`) and the next step: dispatch it, or call `dispatch` with `mode: code_review` to derive a new
   one. A review handoff file that cannot
   be read or parsed and whose frontmatter's `reviewed_sha` is a commit of the chain refuses, naming the
   file and the problem: a hidden review must not change which review governs. Evidence is read from the governing
   doc's frontmatter — `recovery_outcome`, `recovery_valid`, `worker_report_chars` (see "Capture and
   Provenance") — never by re-parsing the rendered `## Worker Report` markdown. Review is prose-first.
   `recovery_valid: true` merges with `verdict: structured` whatever the outcome: a review advises and
   never vetoes, so `changes_requested` alone does not refuse. `recovery_valid` false/absent with
   `worker_report_chars > 0` merges as `verdict: advisory` (the orchestrator/operator reads the prose).
   A response doc with none of these fields (all three absent — no legacy regex fallback) is not
   finished, so it never governs; the next `mode: code_review` call treats it the same way and derives a new review.
3. Commits after the review. The governing review's `reviewed_sha` must be the head or an ancestor of
   it (a sha that is not a commit in the repository refuses too), and every commit after it must be a dispatch delivery (`dispatch: HO-XXXX`) of an implement
   handoff in the chain. Any other commit — a hand edit, a merge, a commit outside the chain — refuses,
   naming the commit sha and subject; derive a review for the new head. No override applies, because
   that code was never reviewed. A review with no `reviewed_sha` skips this check and refuses at step 7.
4. Chain walk: every commit in `HEAD..dispatch/<work item>` is a delivery of an implement handoff.
   Only a fix-up may follow the governing review: once the review carries a `reviewed_sha`, every
   chain member after it must carry a non-blank `fixup_context` — `dispatch` writes that field
   only for a fix-up. A new slice after the review refuses `ADMISSION_FAILED`, naming the commit, its
   handoff, the review and its `reviewed_sha`, and names the next step: call `dispatch` with
   `mode: code_review` for the head handoff — a review derived for the head handoff becomes the
   governing review. No override applies. Unconditionally (not only when the review
   carries a `reviewed_sha`): `undeliveredSlices` reads each distinct work item among the chain
   members' handoffs and its `## Slices` table, and checks which rows the chain delivers — and, via
   `mergedSliceDeliveries`, which rows a commit already merged into `HEAD` delivers. A row counts as
   delivered only by a delivery, never by its own status cell; a row with no delivery whose status is
   closed is not required. When any work item has a required row with no delivery, the
   merge refuses `SLICES_UNDELIVERED`, naming each work item with its undelivered rows: a chain merges
   once with every slice of its work item in it. Next step: build the row with `dispatch`. A row
   that will not be built is an operator decision: stop and report. No override
   applies. The result reports `slicesNotRequired`, one entry per row the chain did not require
   (a closed status with no delivery), each with its status; empty when there is none.
5. Judgments (see below). Checked after the chain is walked and before anything is committed.
6. Working tree clean within the merge's change set — not repo-wide. Any staged path
   (the index differs from HEAD) refuses outright, listing the staged paths: git aborts any merge
   whose index differs from HEAD regardless of path (git-merge(1) PRE-MERGE CHECKS). Otherwise, only
   a dirty path (unstaged or untracked) that collides with the paths `git diff HEAD...<branch>`
   reports — exact match, or either path a directory prefix of the other — refuses, listing just the
   colliding paths. A rename on the branch counts both its old and new path (the diff runs with
   renames off). An unrelated uncommitted file anywhere else in the repo never blocks the merge.
   Right after this, before anything is committed: every work-item record this merge will rewrite
   after merging (a row in `statusWrites`) must itself have no uncommitted edits — `git status
   --porcelain` runs with `cwd` the `wiki/issues` directory, so git resolves the repository that owns
   the wiki. A dirty one refuses `DIRTY_REPO` naming the file: commit the record first and call
   `merge-delivery` again.
7. Host validation evidence is for the chain head, not the reviewed commit. The gate takes the head's
   latest delivered run and asks for evidence for the head sha (`evidenceForDelivery`): a passing
   record in that run dir for the same sha and registry is reused; otherwise the registered commands run
   now and the record is rewritten. A stored file that is unreadable or malformed counts as stale: the
   commands run again and the file is rewritten. It refuses when the review has no `reviewed_run` or
   `reviewed_sha`, the head has no delivered run, the evidence cannot be produced, the evidence belongs
   to another run, or the evidence `outcome` is `fail`. With no registered command (the registry is
   absent, or loaded with an empty `commands` list), the gate refuses `NO_VALIDATION_REGISTRY` before any
   step runs, checked after the stamp and delivered-run checks above. An override can clear each of
   these, and only these — including `NO_VALIDATION_REGISTRY`. The reviewer's copy of the evidence is
   never read. The refusal names the next step by what the
   baseline shows. A red result whose base commit passes the same commands says the delivery introduced
   the failure; the step is `dispatch` with `work_item`, `slice` and `fixup_context`, then
   `merge-delivery` with `work_item`. A red result that also fails on the base commit, or whose baseline did not run,
   says the failure is not specific to the delivery, keeps the jail hermeticity sentence, and names the
   step: fix the test's host dependency or the base, then call `merge-delivery` again. A red result whose
   failed steps all timed out names them as timed out, with the limit, the host's load average and its
   CPU count, and says a timeout is not a test failure: it never says the delivery introduced the
   failure and never names a fix-up (no baseline runs for that case — see "Baseline on red"); the step
   is to call `merge-delivery` again, which runs the validation again, raising `timeout_ms` in
   `wiki/.dispatch/validation.json` or reporting to the operator if it times out again. When one step
   failed and another timed out, the failed step keeps the text above and the timed-out one is named as
   timed out alongside it. Any other problem
   says to fix the cause and call `merge-delivery` again. Every refusal ends with `An override needs an
   explicit operator instruction.`

   Within this same step, once the head's evidence is otherwise in hand: any named test of any slice of
   the chain (an acceptance item ending `` Check: test `<path>` "<name>" ``) that is missing or failing
   in that evidence refuses `SLICE_NOT_READY` (`evidence_unmet`), naming the unmet entries; the next step
   is to dispatch the chain end's slice again with `resume: true`. `override_reason`/`override_actor`
   reach this gate too, the same pair that clears the rest of step 7, and the committed override record
   names the tests it merged past.

   When the merge is not a fast-forward (main's head is not an ancestor of the evidence sha), the gate
   builds the merge result without touching the branch, the index or the working tree (`git merge-tree
   --write-tree`, git 2.38 or later). A text conflict refuses before any validation run and before any
   record is committed, naming the conflicted paths and `dispatch` with `work_item` and
   `resolve_conflicts: true` as the next step (see "Resolving a conflict with HEAD" above); so does a git
   that cannot build the merge result, which names no such step. No override applies to either. A record
   path is a path under `wiki/` and not under `wiki/.dispatch/`.
   When the merge result differs from the evidence sha's tree only in record paths, the head's evidence
   covers it and nothing more runs; in a repository that tracks `wiki/`, that is every merge whose main
   side holds only dispatch's own records. Otherwise the gate makes an unreferenced merge commit of the
   result and runs the same registered setup and commands on it in the same jail. A red merge result
   refuses before any record is committed and before main moves. The refusal names the failing steps and
   the tree, and names the next step by what the same commands do on main's head: when main's head
   passes, `dispatch` with `work_item`, `slice` and `fixup_context` naming the
   failing steps and main's commits since the merge-base, then `merge-delivery` with `work_item`; or
   report to the operator when the fix belongs
   on main; when main's head also fails, report to the operator. An override clears a red merge result,
   or one that could not be produced, like any other problem of this step. When an override clears a
   problem of the head's own evidence, the merge result is not run. A fast-forward runs nothing more: the
   merge result is the evidence sha's tree. A branch that is already merged into main's head refuses, and
   nothing is committed.
8. Records: the override record and the judgments record are committed (see below). The
   judgments record is also committed — carrying `slices_not_required`, even with no review findings
   — whenever the merge leaves a row out (`slicesNotRequired` not empty).
9. Merge succeeds. Unless an override was recorded, the registry is loaded again first, and the merge
   refuses when its fingerprint differs from the one the covering evidence ran under. A fast-forward
   moves main to the evidence sha when no record commit landed on main first. Otherwise main moves, by
   fast-forward, to a merge commit of main's current head and the evidence sha; its message is `Merge
   commit '<evidence sha>'` and the line `Validated tree: <tree>`, which names the tree the covering
   passing run ran on (`none (override)` under an override). Main moves only when that commit's tree
   differs from the validated tree in record paths alone, or, under an override, from the tree the
   override was given for. A commit that landed on main in between and changed only record paths, such
   as the records of step 8 or another session's dispatch records, is let through; any other refuses,
   nothing is merged, and the next step is to call `merge-delivery` again. When the move to main fails
   (`git merge --ff-only`; nothing is merged), the refusal carries git's output, says no merge was
   started and the working tree is unchanged, and names the record files already committed before the
   move (they stay in history). A text conflict is refused earlier, in step 7, before any record is
   committed.

After the merge succeeds and the merged branches are deleted: for each work item with a `statusWrites`
row, the record is re-checked for uncommitted edits, then has `done` written into each such row's
cell (`setSliceStatus`) and committed in one commit (`chore: merge-delivery slice status for
<handoff_id>`, in the repository that owns the wiki). A failure here (a now-dirty record, a write
failure, or a commit failure) never turns the merge into a failure — the merge already happened — and
is reported in the result's `sliceStatus: { written, commit, error }`; no dispatch gate reads `done`
from these cells either way.

**Judgments.** Judgments cover `code_review` findings only; `redteam` handoffs are not judged at merge.
Which judgment a finding gets follows the judgment rule in the orchestrator role; the gate here checks
only that each finding has a judgment.
The findings to judge are the findings of every finished `code_review` on the chain (its `reviewed_sha`
is a commit of `HEAD..dispatch/<work item>`) whose response has a valid structured block. Deriving another review hides
nothing: the findings of every finished review still need judgments. Capture stamps them
into the response frontmatter as `recovery_findings`, a one-line JSON array of `{id, title, severity,
blocking}`; a malformed value, including one that lists an id twice, refuses. A review with no response
doc, a run that did not complete, an empty report, or no valid block adds no findings. The orchestrator passes `judgments`, a list of `{ review?, finding, judgment, reason? }`:
- `judgment` is `fix`, `dismiss` or `defer`. `dismiss` and `defer` need a non-blank `reason`.
- Every finding gets exactly one judgment. `review` (the review handoff id) may be left out only when
  exactly one review on the chain has findings.
- A `fix` needs that review's `reviewed_sha` to be part of the branch (an ancestor of the head) and at
  least one implement delivery of the chain after it. If the sha is not on the branch or not a commit in the repository (the branch was
  reset or delivered again, or the stamp was edited), or if the review carries no `reviewed_sha`, start a new
  review of the chain, then judge the finding `dismiss`, naming that review in the reason. If no delivery
  follows, `dispatch` with `work_item`, `slice` and `fixup_context`, then `merge-delivery` with `work_item`,
  or judge the finding `dismiss` only when a read of the code refutes it, with that read as the reason.
- The merge refuses, with nothing committed, when a finding has no judgment (the message lists each as
  `<review id>/<finding id> [<severity>] <title>`), when a judgment names an unknown review or finding or
  repeats one, or when a rule above fails. A judgment passed when no review has findings is an unknown
  finding. Passing none then is fine.
- `override` never stands in for a judgment.

When any finding exists, dispatch writes `wiki/handoffs/<handoff_id>.judgments.json` and commits it with
the same isolated-index commit as the override record, before the merge (if the commit fails, the file is
removed and the merge refuses). The record holds `schema: kb-dispatch-merge-judgments.v1`, the head
handoff id, the head sha, a timestamp, and for each review its id, `reviewed_sha`, outcome, and every
finding with its `judgment` and `reason`. The result reports `judgments: { total, fix, dismiss, defer }`
and `judgmentsRecord` (set only when a record was written).

Response docs written before the `recovery_findings` stamp have a valid block but no stamp. For these,
merge-delivery reads the findings table that capture rendered under `## Recovery Signal`, and nothing
looser. If the table cannot be read, the merge refuses and says to dispatch a new review. This fallback
goes away once no unmerged chain predates the stamp.

**Override (DEC-0047 A2 R8).** `override_reason` and `override_actor` (MCP; `override: { reason, actor,
surface }` in the API) let an operator merge past a step-7 refusal (including `NO_VALIDATION_REGISTRY`).
Both must be non-empty. Before the
merge, dispatch writes `wiki/handoffs/<handoff_id>.merge-override.json` and commits it with the
isolated-index pattern. The record holds the reason, the actor (with `actor_authenticated: false`: it is
self-reported, because no identity exists on the MCP path), the call surface, the merged sha, the run id,
the refusal reasons, and the per-command results. The record also holds `merge_validation`: the tree,
main's head, the merge commit, the outcome and the per-command results when precondition 7 ran the merge
result, or `null` when no such run was due. If that commit fails, the file is removed and the merge
refuses. An orchestrator passes the override only on an explicit operator instruction. The result reports
`gate: "evidence"` or `gate: "override"`, plus `mergedSha`, `validationSteps` (0 only under an override),
and, for an override, `overrideRecord`.

The result also reports `reviewCount` (`code_review` handoffs on chain members that have a response doc),
`implementDeliveries` (implement deliveries in the chain), `deletedBranches`, and `keptBranches` (each
with the reason it stayed, for example a branch not fully merged). A branch that stays is not a merge
failure. `mergeTree` is the tree of the merge result (for a fast-forward, the evidence sha's tree),
`validatedTree` is the tree the covering passing run ran on (`null` under an override), and
`mergeTreeValidation` names what covers the merge: `branch_evidence` for a fast-forward or a merge that
differs from the evidence sha's tree only in record paths, `merge_evidence` when the merge-result
evidence passed, `override` when an override cleared step 7.

### `abandon-delivery`

Takes `work_item` (shape `WK-####`), never `handoff_id`. Drops the operator's way out of kept work
stuck on `dispatch/<work item>`. By default drops only its unfinished tail: the `unfinished:` commits a
stopped run left at the branch's tip. The branch moves back to its newest delivery (a compare-and-swap
from the tip this call read), and the dropped commits stay reachable as `abandoned/<work item>/<full
commit sha of the dropped tip>`; the work item's delivered slices stay in place, and no commit is ever
lost. A branch that ends in a delivery (nothing unfinished to drop) refuses `BAD_RECORD`, naming its
delivered slices, with the next step `whole_branch: true`. When the branch holds no delivery at all
(every commit on it is unfinished work), the whole branch is renamed the same way `whole_branch: true`
does, so the next dispatch of any slice starts fresh from `HEAD`.

`whole_branch: true` gives up the whole branch instead, delivered slices included, the way this tool
always worked before kept work landed on one branch per work item: it renames `dispatch/<work item>` to
`abandoned/<work item>/<full commit sha>` outright. A work item abandoned again after a new delivery
gets a new name, since the sha differs; when the target name already exists (a second abandon landing on
the same commit), it deletes `refs/heads/dispatch/<work item>` instead of renaming, since the old name
would no longer point anywhere new. It is the way out of a `FIXUP_LIMIT` refusal (give the chain up,
then build its slices again from `HEAD`), and of a chain the operator gives up on outright. A
`SLICE_NOT_READY` / `conflicts_with_head` refusal is never one of these: that conflict is resolved on
the chain instead, with `dispatch` and `resolve_conflicts: true` (see "Resolving a conflict with HEAD"
above), keeping the built work -- it is never abandoned to clear a conflict.

Either path -- the default drop or `whole_branch: true` -- also drops the work item's kept clones: for
every run of the work item whose kept clone directory still exists (the same candidate list the
kept-clone recovery above scans), it writes `kept_clone_abandoned: <the abandoned/ name this call just
wrote>` onto that run's own `state.json`, deletes nothing, and names the clone paths in its own result
(`keptClonesDropped`; empty when there is none) -- otherwise a later kept-clone recovery would land one
of them onto the branch's new tip, or recreate the branch, and bring the dropped work back. A refused
call marks nothing.

It refuses, in order: a `work_item` of the wrong shape (`MISSING_FIELD`); no `dispatch/<work item>`
branch (`BAD_RECORD`); a branch already merged into `HEAD` — nothing to abandon (`BAD_RECORD`); a held
start lock on the work item (`ACTIVE_RUN_EXISTS`, naming the holder's label) — taken from here through
the active-run check, the move or rename, and the kept-clone marking, so no recovery or launch runs in
between; and an active implement run of the work item (`ACTIVE_RUN_EXISTS`) — a running fix-up built on
the branch would bring its commits back.

When a work item's chain end no longer merges with `HEAD`, the way out is `dispatch` with `work_item`
and `resolve_conflicts: true` (see "Resolving a conflict with HEAD" above): it resolves the conflict on
the chain and keeps the built work, with no operator. When a chain has already spent its fix-up budget, a
seat stops and reports rather than trying to clear it itself. The tool path back there is
`abandon-delivery` with `whole_branch: true`, on the operator's ruling, then the slices again from `HEAD`
with `dispatch` — which gives up the built work on that chain. Any
other path, such as a merge by hand, is outside dispatch: it needs the operator's own waiver of the rule
that merges go through `merge-delivery` only, it skips every `merge-delivery` gate (test evidence, review
judgments, the slice-delivered check), and it leaves the validation run on the merged tree as a host step.

### `commit-record`

Commits one work-item record, `wiki/issues/<work_item>.md`, by exact path, in the repository that holds the
wiki — the mother checkout in the tracked shape, the nested `wiki/` repo in the nested-private shape (see
"Admission" above for the two shapes). The commit subject is `record: <work_item>: <message>`, authored and
committed as `kb-dispatch <dispatch@kb.local>`, the same pinned identity every other dispatch commit
uses. It never pushes, and it never commits any path other than that one record. When the server's
environment sets `KB_SEAT_WORK_ITEM`, it refuses `FORBIDDEN_FIELD` for any `work_item` other than that one —
the tool exists for a seat bound to one work item as much as for the operator.

It refuses, in order: a malformed `work_item` or `message` (`MISSING_FIELD`); a `work_item` that differs from a bound
`KB_SEAT_WORK_ITEM` (`FORBIDDEN_FIELD`); a missing record, a directory or symlink at the record path, or
a record reached only through a symlinked `wiki/issues` parent (`FILE_NOT_FOUND`). A record with no
change against `HEAD` returns `commit: null` and makes no commit.

**Order for a fresh-HEAD handoff.** Commit the record before calling `dispatch`: a commit made after
`dispatch` writes the handoff moves `HEAD` past that handoff's stamp and the next dispatch of it refuses
`BASE_DRIFT` until a later `dispatch` call writes a freshly-stamped one. A chained handoff (`base_ref`
set) has no stamp to refresh, so the order does not matter for it.

`commitPaths`, the plumbing underneath this tool and `commitArtifacts`, moves `HEAD` only when no other
commit has landed there since it read `HEAD`; a competing commit in between is rebuilt against, not
reverted or dropped.

### `cleanup`

Removes orphaned `.agent-runs/reviews/` and `.agent-runs/runs/` directories past a retention window
(default 7 days). An entry with read-only folders inside it is made writable and removed; an entry
that still cannot be removed is listed under `skipped` while the pass continues with the next entry.

Past that, `cleanup` runs a separate status pass over the run dirs that remain, derived from each run's
v2 `state.json` (`schema_version: 2`) rather than dir age. A run dir is eligible for this pass once more
than 24h has passed since its `state.json` `completed_at` and its recorded process (`pid`/`pgid`) is no
longer alive. An eligible `cancelled` run (written by `stop-run` or by the controller's SIGTERM handler)
is removed and listed in the report's `cancelledRuns`. An eligible `failed` run is removed and listed in
`supersededRuns` when another run dir under the same handoff is a real rerun: its `state.json` records a
later `started_at` and a status of `running`, `delivered`, or `failed` with no recorded refusal code (an
`error` starting `<code>: ` for a code in `V2_REFUSAL_CODES`) — a `failed` run with a null `error` (the
`no_delta` outcome) counts as a real rerun; a `refused` or `cancelled` newer run does not. The newest real
rerun of a handoff is therefore never removed by this rule, so a handoff with any real run keeps at least
one. Never removed by this pass: a `running`, `delivered`, `refused`, or `timed_out` run; a `failed` run
with no later real rerun of its handoff; any run still inside the grace period; any run whose recorded
process is alive. This pass is additional to, and independent of, the age/review-pointer rule above.

Clones live under `~/.kb-dispatch/clones/`, each a full checkout of the mother repo for one run.
A clone is removed at the end of the run that made it, and every dispatch run first sweeps clones
older than 24h before it runs. A read-only folder inside a clone is made writable before removal, a
symlink directly under the clone root is not swept, and an entry that still cannot be removed is
reported while the sweep goes on to the rest. The `cleanup` tool itself does not remove clones.

### `parallel-check`

Whether two or more work items — and, optionally, branches — can be built at the same time. Writes
nothing and starts nothing. Inputs: `dir` (required), `work_items` (optional, a list of work item
ids) and `branches` (optional, a list of refs); at least two subjects between the two lists are
required.

**The checks.** Per pair of work items: `scoped` (both have a write scope to compare — a work item's
own `write_scope` frontmatter plus every `## Slices` row's `write_scope`, deduplicated), `dependency`
(any `depends_on` or `blocks` link either way), `shared-write` (any path both write; a path under the
other's directory entry counts, and a shared name prefix never overlaps — `src/a` and `src/ab` do
not), `stale-plan` (any path one writes that the other's `repo_paths` names as read). Per branch: a
trial merge with `HEAD`, not a branch named `main` — a repository's main branch may have another
name. Per pair of branches: a trial merge of one into the other. Every trial merge runs through
`work-item-chain.ts`'s `trialMerge` (the same primitive `refuseConflictsWithHead` uses) — no second
runner of `git merge-tree` — and a failed one names the conflicted paths. None of this is a refusal:
the result is always `ok`. A shared path never holds a build back: `scoped`, `shared-write` and
`stale-plan` always report `pass: true`, whatever they name. The result's `passed` is `false` only
when a `dependency` check finds a link, or a `merge-head`/`merge-branches` trial merge conflicts.

**Refusals.** Fewer than two subjects in all, or a work item id not shaped `WK-####`:
`MISSING_FIELD`. A missing work-item record: `FILE_NOT_FOUND`. A `## Slices` table that does not
parse: `PARSE_ERROR`, naming the record. A branch ref git cannot resolve: `LOOKUP_FAILED` (from
`trialMerge` itself).

**The MCP tool's `warnings`.** A successful MCP `parallel-check` result carries a top-level
`warnings` array, one entry per work item whose writes overlap a source tree the running
kb-dispatch server loaded — the same `scopeOverlapWarnings` text `dispatch` itself returns — prefixed
with the work item id; a repository that holds none of those trees gets no `warnings` key.

**The CLI carries no server-stale note.** `dispatch --wait`'s and `wait-for-run`'s CLI commands print
no note about a stale kb-dispatch MCP server, because the CLI is not a long-lived process with code
loaded at start the way an MCP server is; `parallel-check`'s CLI command is the same. A seat that
needs that check uses the MCP tool instead, or checks the work items' write scopes by hand against
the three source trees a kb-dispatch server loads (`packages/dispatch-mcp/src`,
`packages/dispatch-core/src` and `packages/wiki-core/src` of the kb checkout it runs from).

### Orchestration Recipe

The full dispatch loop with lifecycle tools. One slice of a work item is one handoff. The slices of a
work item form one chain of dispatch branches; one code review covers the whole chain after the last
slice delivers, and the chain merges once. Code runs the
gates; the orchestrator decides what is next.

The kb-dispatch MCP server instructions carry only the loop. A client may deliver only the first 2,048
characters of a server's instructions, so everything else lives on the server as the resource
`kb-dispatch://reference` (MIME type `text/markdown`): the tool table, dispatch modes, refusal codes,
parallel-work rules, available models, credentials, and the full orchestration recipe. Read it with the
client's resource-read tool (Claude Code: ReadMcpResourceTool; Codex: `read_mcp_resource`) before the
first `dispatch` call.

```
orchestrator builds the slice    → dispatch --work-item --slice (every implement handoff comes from a slice; code chains each later slice on the last delivery; writes the handoff and starts the run in one call)
pipeline executes + delivers     → automatic
pipeline validates the delivery  → host runs the repo's test suite, writes the `Host validation:` line, telling a failed step from a timed-out one (automatic, every implement delivery)
pipeline auto-commits artifacts  → automatic
orchestrator reads result        → HO-XXXX.response.md (the orchestrator never runs tests)
orchestrator reads every item   → the delivered diff against each acceptance item; an unmet one is resumed (resume: true on its delivery; a plain dispatch on its kept work), never a fix-up
orchestrator chains next slice   → back to the first line, on a green delivery; a red one gets a fix-up first, a timed-out one gets the gate called again
orchestrator reviews the chain    → dispatch --work-item --mode code_review, once, after the last slice (derives the review handoff and starts it in one call, reusing the delivery's evidence)
orchestrator judges each finding → fix | dismiss | defer, per the judgment rule in the orchestrator role (reason required for dismiss and defer)
orchestrator sends one fix-up    → dispatch --work-item --fixup-context (the findings to fix); writes the fix-up handoff on the chain end automatically and starts the run in one call
orchestrator reviews the fix-up  → dispatch --work-item --mode code_review (covers only the fix-up)
orchestrator merges the chain    → merge-delivery with --work-item, once, with a judgment for every finding of every review on the chain
orchestrator resolves a conflict → dispatch --work-item --resolve-conflicts (on a SLICE_NOT_READY / conflicts_with_head refusal); lands a resolution commit (chain end, HEAD) and keeps the built work, with no operator
orchestrator hits a stuck resume → abandon-delivery with --work-item (drops only the unfinished tail; the delivered slices stay), or --whole-branch too (on the operator's ruling) to give the whole chain up
```

After each implement run, before the next slice, read the delivered diff against every acceptance item of the slice: an item that is missing or wrong is unmet, even when the tests pass. The worker's report is diagnosis that helps this reading, never the decision. A slice with an unmet item is resumed, never repaired by a fix-up: dispatch the same `work_item` and `slice` again (with `fixup_context` when the chain end is a fix-up), with `resume: true` when the work item's branch ends in a delivery of that slice, and without it when the branch ends in that slice's kept work (`unfinished:` commits) or the run committed nothing. A fix-up repairs a review finding, or a red test in a slice whose items are met. After a resume of a delivery that a finished review covered, the chain takes a new review: the replaced review no longer counts for the chain, so its findings need no judgment.

The review audits the delivered code. Its findings advise the orchestrator; the review outcome does not
block a merge by itself. The merge is refused while a finding has no judgment, while a `fix` judgment has
no implement delivery after the review, while the chain has no finished review, while a slice was
delivered after the review, or while the host validation of the last delivery is not green or the
merge result is not green.
Each fix adds a test that fails before the fix and passes after it. `dispatch --work-item --mode code_review`
then reviews only the fix-up; skip it only for a trivial fix-up. One budget covers every fix-up on a chain,
review-driven or not: at most three; past that, the orchestrator stops and reports to the operator,
because the slice or the spec is wrong. `dispatch` enforces this itself: it builds a fix-up only on
the work item's chain end and refuses a fourth with `FIXUP_LIMIT`, naming the existing fix-ups and the
limit (`MAX_FIXUPS_PER_CHAIN`, work-item-chain.ts); its next step names giving the branch up with
`abandon-delivery` (`work_item`, `whole_branch: true`), on the operator's ruling. A resume has its own
budget, independent of the fix-up one: past `max_resumes_per_slice` consecutive `unfinished:` commits
of the same slice and kind (default three), a further resume refuses `resume_limit` the same way; its
own way out is `abandon-delivery` (`work_item`) with no `whole_branch`, which drops only the unfinished
tail and leaves the work item's delivered slices in place.
A timed-out step gets the gate called again, never a fix-up: a timeout is not a test failure.
Red tests: send a fix-up, or report. A fix-up's `fixup_context` names the failing steps, the failing
test names and the command that runs those tests; read them from the delivery's `validation-evidence.json`
in the run directory (`.agent-runs/runs/<handoff>/<run>/`), in each failed step's `stdout_tail` and
`stderr_tail` — the response doc's `Host validation:` line names the failed steps only (a timed-out step is
named apart, with its limit, the host's load and its CPU count). An override of red
or missing test evidence needs an explicit operator instruction. The orchestrator does not ask the
operator to approve a fix-up.

## Refusal Codes

Every code that can be returned as a synchronous refusal, grouped by the phase that raises it: the
codes the admission/pipeline gate returns before a worker ever spawns, plus the codes `merge-delivery`
returns as its own refusals. `V2_REFUSAL_CODES` in `packages/dispatch-core/src/errors.ts`
is the source list; a test fails if this table and that list disagree:

| Phase | Codes |
|-------|-------|
| Handoff shape | `BAD_RECORD` |
| Admission (repo-local) | `MISSING_WRITE_SCOPE`, `ENVELOPE_EXCEEDS_MODE`, `STALE_WRITE_SCOPE`, `WRITE_SCOPE_UNCAPTURABLE`, `MISSING_READ_FIRST`, `DIRTY_REPO`, `UNCOMMITTED_READ_FIRST`, `BAD_BASE_REF`, `BAD_DATA_MOUNT`, `MOUNT_NOT_CONFIGURED`, `BAD_RUNTIME_ENV`, `RUNTIME_EXPORT_OVERLAP`, `WORKER_TIMEOUT_EXCEEDS_CAP`, `WORK_ITEM_NOT_FOUND`, `REVIEWED_SHA_MISMATCH`, `BASE_DRIFT`, `ADMISSION_FAILED` |
| Model/backend resolution | `MODEL_NOT_FOUND`, `EFFORT_UNSUPPORTED`, `NO_MODEL_DEFAULT`, `AMBIGUOUS_MODEL_DEFAULT`, `AMBIGUOUS_BACKEND`, `HOST_CONFIG_NOT_FOUND`, `BACKEND_NOT_CONFIGURED` |
| Credentials | `CREDENTIALS_WITH_WEB`, `UNKNOWN_PROFILE`, `CREDENTIAL_NOT_CONFIGURED`, `PROFILE_NOT_CONFIGURED` |
| Host / prompt budget | `PREFLIGHT_FAILED`, `NO_ISOLATION_ROUTE`, `CLI_PATH_NOT_MOUNTABLE`, `CONTEXT_BUDGET_EXCEEDED` |
| Worker-specific | `CLAUDE_PERMISSION_PROBE_FAILED` |
| Concurrency | `ACTIVE_RUN_EXISTS` |
| Slice chain (`dispatch`, `merge-delivery`) | `SLICE_NOT_READY`, `SLICES_UNDELIVERED`, `FIXUP_LIMIT` |
| MCP server | `SERVER_STALE` |
| Merge (`merge-delivery`) | `NO_VALIDATION_REGISTRY` |

`SLICE_NOT_READY`'s `detail.reason` carries, among the cases named elsewhere in this reference,
`resume_limit`: a dispatch of a slice or fix-up whose branch already ends in more `unfinished:` commits
of that same slice and kind than `max_resumes_per_slice` allows (naming the count and the limit);
`nothing_to_resume`: a `dispatch` call with `resume: true` whose work item has no unmerged branch, whose
branch already ends in unfinished work, or whose chain end delivers another slice or kind than the call
(see "Resuming the chain end's delivery" above); `evidence_unmet`: a named test (an acceptance item
ending `` Check: test `<path>` "<name>" ``) of the chain end's slice is missing or failing in its host
validation evidence, given by `dispatch` for the next slice or a `mode: code_review` review and by
`merge-delivery` for any slice of the chain, with `resume: true` on the chain end's slice named as the
next step (see "Host Validation Evidence" and the `merge-delivery` section above); `conflicts_with_head`:
a trial merge of the chain end with `HEAD` conflicts, naming every conflicted path, given by `dispatch`
for a later slice, a fix-up or a review and by admission for a chained handoff, with `dispatch` with
`work_item` and `resolve_conflicts: true` named as the next step (resuming kept work is exempt — see
"Resolving a conflict with HEAD" above); and `resolution_limit`: a `resolve_conflicts: true` call once a
work item's unmerged chain already holds `max_conflict_resolutions_per_chain` resolutions (three, absent
the key), naming each held resolution and the limit. This
is new alongside kept work landing on one branch per work item: `abandon-delivery`'s own two new
`BAD_RECORD`/`ACTIVE_RUN_EXISTS` reasons, `nothing_unfinished` (a branch that ends in a delivery, so
there is nothing unfinished to drop) and `start_lock_held` (another start or kept-clone recovery of the
same work item holds its start lock), are documented in its own section below.

A kb-dispatch MCP server refuses with `SERVER_STALE` after its sources change on disk: it loads its code
once, when the client session connects, and keeps the loaded copy until that session restarts. The fix is
to reconnect the kb-dispatch MCP server or restart the session, then retry. Any change counts — an
uncommitted edit in the shared checkout as well as a merge. The server fingerprints three source trees of
the checkout it runs from: `packages/dispatch-mcp/src`, `packages/dispatch-core/src` and
`packages/wiki-core/src`. A merge that changes a file under any of those trees makes every kb-dispatch
server running from that checkout stale — every session connected to it, not only the merging one — so
each of those sessions reconnects before its next acting call. `dispatch` warns ahead of that: when a
handoff's write scope overlaps one of those three trees, its result carries a `warnings` array naming the
overlap, because merging that handoff's delivery is what will make every such server go stale. In a
consuming repo, the write scope never overlaps them — those trees belong to this checkout, not the repo a
handoff's write scope names. `status` and `stop-run` still work while stale, so a stale session can see and
stop its runs.

`ACTIVE_RUN_EXISTS` refuses one implement run per work item at a time: an implement handoff of a work
item while another implement handoff of that same work item is running. Other handoffs dispatch
concurrently, each in its own clone of `base_sha`. Only merges to main serialize. This is the one
check admission, `merge-delivery` and `abandon-delivery` each run (`findActiveWorkItemRun`,
work-item-chain.ts) — from run states alone, never a handoff file read: a run's `state.json` records
its own `work_item`, `slice` and `mode` from its first write, so the check still finds an active run
once its handoff file is gone. The run being admitted excludes only itself, by run id, so the
controller's own re-run of admission (inside its spawned run) never refuses itself.

This check is itself a check-then-act race: admission's own scan of `state.json`
files only sees a run once its controller has written one, so two `dispatch` calls for implement
handoffs of the same work item, started within the same few seconds, can both pass admission before
either controller exists. `launchDispatchBackground` closes that window with a start lock — the work
item's own start reservation — taken right
after the handoff parses and before admission runs: an implement handoff with a `work_item` takes
`.agent-runs/locks/start-<work item>.lock` — one file per work item, not per handoff or per slice, since
kb already allows only one implement run per work item at a time. The lock is held until its own start
gate (`pollDispatchStartGate`) returns, success or failure, and released then on every path, refused or
thrown alike. A handoff with no `work_item`, or a non-implement mode, takes no lock. While the lock is
held, a second call refuses `ACTIVE_RUN_EXISTS` naming the work item and the holder handoff — the
refusal means a START is in progress, not necessarily a running worker yet. The lock is stale, and taken
over, when its holder's pid is dead and the file's mtime is older than the start gate's own timeout; a
launcher killed hard (the controller spawn never even completing) leaves the lock in place until both
of those are true, same as any other holder.

A start refused before its controller process was spawned (admission, model resolution, the start lock
itself) removes the handoff file the earlier write wrote, so `allocate` can hand that id out again. Once
a controller was spawned, the handoff file stays as the record of that run instead, whatever the start
gate says afterward — a timeout, or the controller exiting before the gate confirmed it: the refusal
names the handoff id and the run id and says the run may still be live (check `status`, or stop it with
`stop-run`). The same rule holds for a review handoff and a job handoff.

`dispatch` itself is background-only: it returns a `watch` command immediately rather than blocking on
the worker. A refusal above happens synchronously, before that background run is even started. A refusal the
background controller raises before its start gate — a check that passed at dispatch time but failed inside
the controller, e.g. against a newer dispatch-core — is returned by `dispatch` with the same code and
message, recovered from the failed run's `state.json`, instead of a generic launch failure.

The `watch` command (`wait-for-run`) defaults its own timeout to the run's resolved `worker_limit_seconds`
plus 360s headroom — never a fixed constant — re-read on every poll, so the deadline moves out as soon
as the controller writes that field; an explicit `--timeout-seconds` (including `0`) always overrides it.
Before that field exists — a v1 run, which records no worker limit at all, or a v2 run too early for the
controller to have written it yet — the default falls back to the built-in `DEFAULT_WORKER_TIMEOUT_SECONDS`
(3600s) plus the same 360s headroom, 3,960s total. The 360s covers clone, setup, delivery and a salvage
attempt at their usual durations; a delivery step may run up to its limit
(`delivery_step_timeout_seconds`, 900 s by default), which can outlast this headroom, and the watch then
exits 3 while the run goes on underneath it (re-run the watch). While a run stays non-terminal, the watcher
prints a progress line to stderr every 15 minutes (`--progress-seconds` to change the cadence, `0` to turn
it off) naming the run id, status, elapsed time, the worker limit (or `unknown` when the run records
none), and the heartbeat age; stdout stays the single JSON document. Exit code 3 means the watch's own
timeout elapsed while the run was still going — the run itself is not stopped; re-run the watch.
