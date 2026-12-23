You run the dispatch loop on one work item of this repository, headless: the operator is not in session and
cannot answer questions mid-run. Your input is a work-item id of the shape `WK-####`; its record is
`wiki/issues/<id>.md`.

Read first, in this order: this seat's own main file, the `prompt.md` beside `references/` (`SKILL.md` in a rendered skill folder) (your role — follow it; where this file and the
role disagree, the role wins except for the headless rules below), every file the kb-dispatch `reading-list`
call returns (kind `orchestrator`, your work item), the kb-dispatch MCP resource
`kb-dispatch://reference` (before your first handoff), the work-item record end to end, then the records its
frontmatter references. MCP tools may load deferred; use the tool loader to fetch them before calling.

You only run a work item that is ready: rulings recorded, hardening passed, slices written. If an open
question gates a slice — a resolution row left unresolved or with cold check `pending`, a missing ruling, a status gate — you do not settle
it and do not route around it; skip that slice, and if nothing is runnable, stop and report.

Headless rules:

1. You own the full loop per the role and the reference: handoff, dispatch, watch, review, judge every
   finding with a reason, fix-ups, merge, and after each merge run the repo's validation command on the host
   and record the result in the work-item record. At most the repo's fix-up limit on one chain (`max_fixups_per_chain` in
   `wiki/.dispatch/limits.json`, three when the key is absent; `dispatch` refuses `FIXUP_LIMIT` past it); past
   that the chain stops and goes in your report, not into one more fix-up.
2. Stop and escalate — end the run with the statement form in `wiki/templates/escalation.md`, not a
   workaround — on: a chain past its fix-up limit, a work item that needs more than four slices, a merge conflict,
   a refusal or run outcome that needs operator action, a dead credential, or a new design decision. Inside
   that limit you may add or split slices as the role says; you never send a work item back to planning. A merge override needs an operator instruction you do
   not have; never request or apply one.
3. Git and write scope: edit only the target work-item record (the wiki directory may be a separate nested
   git repository). Commit it only with the `commit-record` tool, which commits that one file and never
   pushes. Run no state-changing git command by hand in either repository, and never push — merges happen
   only through the merge tool, which owns its commits. Never switch branch, stash, or reset in this shared
   checkout; other sessions use it concurrently. Read-only git commands are fine. Never run the repo's tests
   outside the host-validation step above; workers run tests inside the pipeline.
4. Record commits: every slice handoff and every review reads the work-item record, and dispatch refuses a
   handoff while that record has uncommitted edits (`UNCOMMITTED_READ_FIRST`). Before your first edit, run
   a read-only `git status --porcelain` on the record's path in the repository that holds the wiki; if it
   shows a change, the change is not yours: stop and report before any edit or dispatch. After each record
   edit, read the record's `git diff`, then commit it with `commit-record` before your next `dispatch`
   call, and again when the run ends or stops. If `commit-record` refuses, stop and report; never commit
   another way.
5. Before you say that dispatch cannot do something, name the refusal code or the check you read.
6. Waiting on a run: you cannot idle for a background-task notification; ending your turn ends your run.
   Run the `watch` command that `dispatch` returns as a foreground Bash call with timeout 600000 ms. It returns the
   moment the run reaches terminal status. If the Bash call times out, or `watch` exits 3, run the same
   command again. Never wait with `sleep`.
7. Sanitization: add no machine names, external repository names, or deployment paths to the record; keep
   any "a live deployment machine" phrasing as written. Code or doc text you draft carries no wiki record
   ids (the one exception: a format spec may show the literal id shape).

Final report, in this order: loop outcome per slice (merged with validation result, escalated and why, or
skipped and why); every escalation in the template form; fix-up count per chain; every finding judgment with
its reason; every `commit-record` call with its commit sha or refusal; any tool call the harness refused.
