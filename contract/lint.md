# Lint Rules Reference

This document describes the lint rules enforced by `wiki lint`.

## Overview

`wiki lint` scans all manifest-driven wiki records and validates their frontmatter against the contract schema. It reports errors and warnings but does not modify files.

## Scope

### Included

- All files in manifest-driven record directories:
  - `wiki/issues/` (WK-*)
  - `wiki/initiatives/` (IN-*)
  - `wiki/decisions/` (DEC-*)
  - `wiki/sources/` (SRC-*)
  - `wiki/areas/` (AREA)

### Excluded

- Generated views (`wiki/catalog.md`, `wiki/now.md`, etc.)
- `wiki/handoffs/` (dispatch-owned, validated by `dispatch-core`)
- Reserved filenames (`README.md` in each directory)
- Non-markdown files

## Lint Rules

### MISSING_FIELD (error)

A required frontmatter field is missing.

Required fields are defined per record type in `contract/manifest.json` under `requiredFrontMatter`.

### INVALID_ENUM (error)

A frontmatter field has a value not in its allowed enum set.

Enum constraints are defined per record type in `contract/manifest.json` under `enumFrontMatter`.

### INVALID_FIELD (error)

A frontmatter field has an invalid type (e.g. a string where an array is expected).

Array fields are defined in `arrayFrontMatter`. Object fields are defined in `objectFrontMatter`.

### DUPLICATE_ID (error)

Two or more records share the same `id` value within the same record type.

### BROKEN_REFERENCE (warning)

A frontmatter field references another record ID that does not exist. Checked fields include:

- `depends_on`
- `blocks`
- `related`
- `initiative`
- `area`
- `supersedes`
- `superseded_by`
- `duplicate_of`
- `deprecated_by`

### INVALID_PREFIX (error)

A record file is in a directory that does not match its `id` prefix. For example, a file in `wiki/issues/` with an `id` of `IN-0001`.

### UNCHECKED_CHECKLIST (warning)

A record with a terminal status (`done`, `cancelled`, `completed`, etc.) contains unchecked checklist items (`- [ ]`) in its body.

## Cross-Record Rules (WK-0114)

The rules below run once, after every per-record rule above (and after `DUPLICATE_ID` /
`DEPENDENCY_CYCLE`), over the full repo-wide record set. They reason about relationships
between records — a WK and its parent initiative, or a WK against the rest of the corpus —
rather than about a single record in isolation. All three are warnings: they flag, they never
mutate a record.

### OPEN_CHILD_UNDER_TERMINAL_PARENT (warning)

A WK record's `initiative` points at an initiative whose status is `done` or `cancelled` (a
terminal parent), but the WK's own status is not a closed status (`done`, `cancelled`,
`deprecated`, `duplicate`, `superseded`, `wont_do`) or `parked`. Flagged on the **child** WK's
file, naming the parent initiative. The non-actionable set is derived from the closed-status
set plus `parked` so the two cannot drift apart — a closed or parked child under a terminal
parent is expected, not drift.

### INITIATIVE_READY_TO_CLOSE (warning)

An initiative has at least one WK child, is not itself in a closed status (`done`, `cancelled`,
`deprecated`, `duplicate`, `superseded`, `wont_do`), and every one of its WK children is in a
closed status. Flagged on the **initiative's** file. Advisory only — the initiative is never
auto-closed by lint.

### STALE_ACTIVE_ISSUE (warning)

A WK record in an active status (`in_progress`, `blocked`, or `review`) whose `updated` date is
14 or more days older than the corpus-relative clock (see below). A WK in `todo` does not
trigger this rule — `todo` is not considered part of the active set.

**Determinism / corpus-relative clock.** `wiki lint` never reads the wall clock — there is no
`Date.now()` and no bare `new Date()` anywhere in the lint pass. Staleness is measured against
`corpusLatestDate`: the maximum parseable `updated` date across *all* records in the repo, not
today's real date. This keeps `lint()` a pure function of the file tree: the same tree always
produces byte-identical diagnostics, regardless of when or on what machine it runs. Accepted
limitation: "stale" is relative to whichever record was most recently touched, not to real
elapsed time — if nothing in the repo has been touched in months, a WK updated yesterday can
still register as far from "stale" by this clock even though it is stale by the calendar.

## Acceptance-Criteria Rule (WK-0197, presence check only per the 2026-10-30 operator
ruling)

`AC_MISSING` is scoped to WK records whose `status` is `todo`, `in_progress`, `review`,
or `blocked`. `inbox`, `parked`, every closed status, and non-WK records are exempt.
(HO-0105 originally also exempted `blocked`; that was a transcription error against
WK-0197's acceptance criterion, "closed/parked/inbox records exempt" — `blocked` is not
on that exempt list, so it is in scope. Corrected under HO-0107.)

**Heading match.** The rule recognizes a `## Acceptance criteria` heading even when it
carries trailing text, as long as the trailing text is separated by whitespace (e.g.
`## Acceptance criteria (4 tiers, operator-ratified 2026-09-29)`, as used by WK-0183) —
any heading matching `^##\s+Acceptance criteria(?:\s+\S.*)?$` counts as the section
start. A heading with no separating whitespace before the suffix — `## Acceptance
criteria-ish` — is a *different* heading and is never treated as the section start, so
it cannot shadow a later, real `## Acceptance criteria` section. This tolerance is local
to this rule only; `AC_COMPLETE_STATUS_OPEN` and `UNCHECKED_CHECKLIST` still require an
exact `## Acceptance criteria` heading with no trailing text.

**Only checkbox items count.** A criterion is a checkbox list item — `- [ ] ...` /
`- [x] ...`, or the same with a `*` or `+` bullet. A plain (non-checkbox) bullet or an
ordered list item (`1.`, `2.`, ...) does not count as a criterion under this ruling.

### AC_MISSING (error)

Three distinct cases, three distinct messages:

1. **Section absent** — no `## Acceptance criteria` heading anywhere in the body.
2. **No checkbox item** — the section is present but holds no checkbox item at all
   (empty section, prose with no bullets, or only plain/ordered list items that are
   not checkboxes).
3. **Placeholder only** — the section holds at least one checkbox item, but every
   checkbox item is the unfilled template placeholder `_criterion_` (see
   `install/wiki/templates/issue.md`), with no real criterion.

A section that holds at least one real (non-placeholder) checkbox item is never
`AC_MISSING`. This is a presence check only: did anyone write acceptance criteria at
all — it does not judge criterion quality or verifiability. Extended 2026-10-30
(operator ruling, WK-0197) to an error for this presence check; a prior verifiability
shape check (`AC_UNVERIFIABLE`, warning) was dropped entirely under the same ruling.

## Slices Rules (dispatch layer only)

These two rules run only in a repo with the dispatch layer set up (`wiki/.dispatch/` exists).
A wiki-only repo and a wiki + planning repo never get them; there a `## Slices` table stays
optional. Both apply to WK records whose `status` is `todo`, `in_progress`, `blocked`, or
`review`. `inbox`, `parked`, and closed statuses are exempt.

### SLICES_REQUIRED (warning)

The WK has no `## Slices` table rows. A repo that dispatches work generates a handoff from a
slice, so the WK needs a table; one row is enough.

### SLICES_SECTION_MISSING (error)

The `## Slices` table has two or more rows, and a row whose own `status` is `todo`,
`in_progress`, `blocked`, or `review` has no complete `### Slice <id>` section. One finding
per row, naming what is missing: the section, its task text, the `#### Acceptance` heading, or
a list item under that heading. A one-row table needs no section. A row with any other status
is exempt.

## Hardening Rules

These four rules run on every WK whose body carries a `## Hardening` section, in every install
layer (no dispatch- or planning-layer gate, unlike the Slices and Chain Doc rules below).

### HARDENING_TABLE_INVALID (error)

A WK's `## Hardening` section is present but its table is malformed: the header does not match
the fixed column set, or a row has the wrong cell count.

### HARDENING_INVALID_VALUE (error)

A `## Hardening` row's `check` or `verdict` cell is outside its closed value set
(`check`: `spec-redteam` | `spec-check` | `code-redteam` | `override`; `verdict`: `pass` | `fail`
| `n/a`), or `verdict` is `n/a` on a row whose `check` is not `override`.

### HARDENING_EMPTY_OVERRIDE_NOTES (error)

A `## Hardening` row with `check` = `override` has an empty `notes` cell. An override row must
name, in notes, the reason it overrides.

### HARDENING_ROW_NUMBERING (error)

A `## Hardening` row's `#` cell is not an integer, or the column has a gap or duplicate across
`1..n`.

### HARDENING_EXTRA_ROUND (warning)

Scoped to WK records whose `status` is `todo`, `in_progress`, `blocked`, or `review`; `inbox`,
`parked`, and closed statuses are exempt. Fires once `readHardening` parses the table
successfully (a malformed table is `HARDENING_TABLE_INVALID` instead, above).

Walks the `## Hardening` rows in table order and counts `spec-redteam` and `spec-check` rows as
rounds, per kind, whatever their verdict; `code-redteam` rows neither count nor license.
A repository starts with 2 rounds of a kind allowed before a further round of that kind needs its
own `override` row. An `override` row licenses one later round — matched by position only, never
by reading its notes — unless its notes, trimmed, start with `stopped:` (case-insensitive): such a
row records a check stopped before it returned, and licenses nothing. The k-th round of a kind,
k past the allowed number, is licensed when the first not-yet-used licensing `override` row that
sits after the (k-1)-th round of that kind and before the k-th exists; absent one, that round gets
one warning naming the row, the kind and its ordinal (for example "spec-check 3").

This rule reports a round that is already recorded — it cannot stop a check from running, only
flag, on a later lint run, that it ran with no override row before it.

**Re-open trigger.** The allowed-rounds number is a named constant in `lint.ts`, not a
per-repository setting. When a repository that uses kb asks for another value, or the operator
rules a different bound, the number becomes a per-repository setting instead, read from the file
kb then keeps for per-repository settings (today `wiki/.wiki-contract.json`).

## Resolutions Rules

These rules run on every WK's optional "## Resolutions" body table. No table is the
common case and draws no diagnostic.

### RESOLUTIONS_TABLE_INVALID (error)

A WK's "## Resolutions" section is present but its table is malformed (header mismatch,
or a row with the wrong cell count).

### RESOLUTIONS_INVALID_VALUE (error)

A "## Resolutions" row's `cold check` cell is outside its closed value set (`pending`,
`pass`, `amended`, `fail`, `n/a`); or is `n/a` on a row whose `choice` is not `unresolved`;
or is `pending` on a row whose `choice` is `unresolved`. `n/a` is valid only when `choice`
is `unresolved`; `pending` is valid with any `choice` except `unresolved`.

### RESOLUTIONS_ROW_NUMBERING (error)

A "## Resolutions" row's `#` cell is not an integer, or the column has a gap or a
duplicate across 1..n.

### RESOLUTIONS_COLD_CHECK_PENDING (warning, status-scoped, dispatch layer only)

Scoped the same way as the Slices rules above: only in a repo with the dispatch layer set
up, and only on a WK whose `status` is `todo`, `in_progress`, `blocked`, or `review`.
`inbox`, `parked`, and closed statuses are exempt, as is any repo without the dispatch
layer. Fires once per "## Resolutions" row whose `cold check` is `pending`, naming the row:
a seat never cold-checks its own choice, so a pending row needs its launcher's cold check
to settle it before a build starts.

## Chain Doc Rule (planning layer only)

This rule runs only in a repo with the planning layer active, and only when
`wiki/dashboard/chain.md` exists. It reads the file with the same reader that builds the
dashboard pages, so lint and the pages never disagree about what the file says.

### CHAIN_DOC_SHAPE (warning)

One finding per problem in the parts of `chain.md` that code reads. The message starts with
`line N:` and names the problem:

- `updated` is missing or not a `YYYY-MM-DD` date (reported at line 1);
- an initiative heading names an id that has no record;
- an initiative has a second section (the first is used);
- a stage has a second `Gate:` line (the first is used);
- a work item line names an id that has no record.

A list line that does not start with a work item id is free text and is never a finding. A
`chain.md` that cannot be read (anything but a missing file) is one `CHAIN_DOC_SHAPE` error.

## Output Format

Lint results are reported as a list of diagnostics:

```
<severity> <file>: [<field>] <code> — <message>
```

Example:

```
error wiki/issues/WK-0001.md: [status] INVALID_ENUM — "unknown" is not a valid status value
warning wiki/issues/WK-0002.md: [depends_on] BROKEN_REFERENCE — WK-9999 does not exist
```

## Exit Codes

- `0` — no errors (warnings are allowed)
- `1` — one or more errors found
