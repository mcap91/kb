---
id: "{{id}}"
title: "{{title}}"
type: task
status: inbox
priority: medium
owner: "{{owner}}"
created: "{{date}}"
updated: "{{date}}"
area:
initiative:
tags: []
repo_paths: []
docs: []
depends_on: []
blocks: []
related: []
write_scope: []
---

# {{id}}: {{title}}

<!--
AUTHORING GUIDE — delete this block after filling in the document.

Frontmatter enums:
  type:     bug | feature | task | investigation | chore | docs | infra | migration
  status:   inbox | todo | in_progress | blocked | review | done | parked | cancelled | deprecated | duplicate | superseded | wont_do
  priority: critical | high | medium | low

write_scope: [path, ...]   — files this work touches. Already in the block above (default []);
                              fill it in rather than leaving it empty.

Optional frontmatter (add as needed):
  area: AREA-slug           — owning area
  initiative: IN-NNNN       — parent initiative
  severity: ...             — for bugs
  depends_on: [WK-NNNN]     — blocks this item
  blocks: [WK-NNNN]         — this item blocks
  related: [WK-NNNN]        — related records (any prefix)
  assignees: [name]          — human assignees
  agents: [name]             — agent assignees
  reviewers: [name]          — reviewers
  target: YYYY-MM-DD        — target completion date

Body sections:
  Objective   — 1-2 sentences: what this work accomplishes and why.
  Success, failure, stop — written before anything runs; the type field picks the definitions. Build (every type but investigation; work whose acceptance criteria fix its result before it runs stays a build, even with a live proof): Success, every acceptance criterion passes, each shown by the check it names; Failure, evidence named before the build that shows the approach does not work; Stop, a fix-up limit, budget or time limit is reached, a change is needed outside the write scope, or a design decision is open. Investigation (a result unknown until it runs): Success, the question is answered with evidence; Failure, the method cannot answer it; Stop, a budget written up front in numbers (runs, slices, hours or dollars), at which the agent writes what it found in an "## Outcome" section and halts. A Stop is a pause for the operator's ruling (continue, re-plan or record a failure), never a Failure. A failed work item ends in a new work item or a change of direction, never in more slices or fix-ups.
  Scope       — boundaries, approach, what's explicitly out of scope.
  Checklist   — add items as work progresses; not required at creation.
  Acceptance  — testable criteria that define "done"; each names its check (a command, a test or a live proof) and the result it expects.
                An item that a test shows ends with Check: test `<path>` "<name>": the test file and the name, a plain string, of the test the worker writes; an item that no test can show names its check in words.
  Notes       — context, links, discussion. Optional.
  Slices      — body table listing the work item's build units, one handoff per row; the slices are built as one chain, reviewed once and merged together; in a repo where dispatch is set up, every work item that will be built declares it, one row included; in a wiki-only repo it is optional. One row with no slice section is the normal shape for work one worker builds (a dispatch repo's `dispatch --work-item` starts it in a single call); several rows are the planner's choice to split a work item that needs more than one chained step. A work item has at most four slices; work that needs more is several work items. See the commented example below Notes.
  Resolutions — optional append-only body table of in-run decisions; see the commented
                example below Notes. Rows are added as the work proceeds, never edited
                or deleted.
  Hardening   — optional append-only body table of spec-redteam / spec-check self-records;
                see the commented example below Notes. Rows are added as checks run,
                never edited or deleted.

Do NOT read other WK files for examples. This template is self-contained.
-->

## Objective

## Success, failure, stop

- Success: _build: every acceptance criterion passes, each shown by its check; investigation: the question is answered with evidence_
- Failure: _the evidence, named before the work runs, that shows the approach does not work; a reached limit is a Stop, never a Failure_
- Stop: _where work halts for the operator's ruling; an investigation names its budget up front, in numbers_

## Scope

## Checklist

## Acceptance criteria

- [ ] _criterion_

## Notes

<!--
"## Slices" body table: in a repo where dispatch is set up, every work item that will be built declares it, one row included; in a wiki-only repo it is optional. Uncomment and fill it in. Header is
fixed. `write_scope` and `depends_on` are comma-separated; `depends_on` holds row ids
from this same table. `write_scope` names each file the slice creates or edits, its test files included; a test directory (with `/`) only when the slice deletes, renames or moves a file under it, or edits the hits of a search its section names. `status` reuses the WK status enum; `merge-delivery` writes `done` into each row the chain delivered when it merges. No dispatch gate reads `done` from this cell: a row is delivered only by its delivery. A closed status, set on the operator's ruling, drops the row. With more than one slice, each slice needs its own
"### Slice <id>" section; a handoff generated from the slice copies it verbatim. A slice's `validation` cell names the focused tests for that slice, then the repository's full test command, which the worker runs once on its final diff before it delivers; the host runs the repository's registered validation on every delivery.

## Slices

| id | title | write_scope | depends_on | validation | status |
|----|-------|-------------|------------|------------|--------|
| s1 | _first slice_ | path/to/file.ts, path/to/file.test.ts | | npm test -- path/to/file.test.ts; npm test | todo |
| s2 | _second slice_ | path/to/other.ts, path/to/other.test.ts | s1 | npm test -- path/to/other.test.ts; npm test | todo |

### Slice s1

_what this slice builds, written for a worker with no other context_

#### Acceptance

- _what the test must show, and the wrong behavior it rejects_. Check: test `path/to/file.test.ts` "rejects an empty name"
- _another criterion_

### Slice s2

_what the second slice builds_

#### Acceptance

- _a criterion for the second slice_
-->

<!--
Optional "## Resolutions" body table (WK-0212). Append-only: add a row per decision,
never edit or delete an existing row. The one later edit is a `pending` cold check
cell, set by whoever ran the check. Header is fixed. Column guidance:
  seat       — who filled this row in (interactive orchestrator or overseer)
  question   — what needed deciding
  searched   — where the seat searched (wiki/rules/code/web), with citations
  evidence   — what was found
  options    — the choices considered
  choice     — what was decided; "unresolved" when no evidence was found
  reason     — why; also where an escalation is recorded, never inferred from a cold
               check failure
  cold check — pending | pass | amended | fail | n/a; `n/a` only when choice is
               "unresolved"; `pending` is never valid when choice is "unresolved"
The `#` column runs 1..n with no gaps or duplicates.

## Resolutions

| # | date | seat | question | searched | evidence | options | choice | reason | cold check |
|---|------|------|----------|----------|----------|---------|--------|--------|-------------|
| 1 | {{date}} | orchestrator | _question_ | _where searched, with citations_ | _evidence found_ | _options considered_ | _choice made_ | _reason_ | pass |
-->

<!--
Optional "## Hardening" body table (WK-0212). Append-only: add a row per check, never
edit or delete an existing row. Header is fixed. Column guidance:
  check  — spec-redteam | spec-check | code-redteam | override
  by     — HO id or session that ran the check (or made the override)
  verdict — pass | fail, or n/a on an override row only
  notes  — required (non-empty) on an override row: the reason the check was overridden
  rounds — a spec redteam, then a spec-check, is the normal pass; a second of either is allowed when needed. A third or later of a kind needs an override row after the previous row of that kind, whose notes name the check it allows and why; lint warns without one. A check stopped before it returned is an override row whose notes start with "stopped:"; it uses no round and allows none.
The `#` column runs 1..n with no gaps or duplicates.

## Hardening

| # | date | check | by | verdict | notes |
|---|------|-------|----|---------|-------|
| 1 | {{date}} | spec-check | HO-0000 | pass | |
-->
