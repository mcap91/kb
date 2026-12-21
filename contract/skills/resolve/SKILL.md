---
name: resolve
description: Before you escalate a question to the operator, resolve it from evidence. Runs the resolution chain (records, rules, code, reference systems, web), makes the call, records it, and keeps working; only the five operator-only cases go to the operator, through the repo's escalation template. Use before you ask the operator a question, and when the user says "/resolve", "resolve it yourself", "you could have figured this out", or "why are you asking me".
---

# Resolve

Before you escalate a question to the operator, resolve it from evidence. Record what you
chose and why, and continue the work.

The operator reviews your choices **after** you make them, by asking questions about your
record — not before, by answering yours. A clear record is the deliverable; a list of
options is not.

## Invocation

```
/resolve [question]
```

With no argument, resolve the question you are about to put to the operator, or the last
question, option list, or "Approve?" you put to them. If there are several, resolve each one.

## Workflow

### 1. Name the question

One sentence. Then one line: what changes in the work depending on the answer.

### 2. Check the operator-only cases first

Decide first whether the question is one of the five cases under "What still goes to the
operator". If it is, or if you cannot tell which it is, stop here: do not choose an answer,
and do not write a Resolutions row whose `choice` is anything but `unresolved`. Search only
to fill the template's "what was searched or tried, and what was found" line. Reply with the
escalation template; its first line is the first line of your reply.

### 3. Search

Search until the answer is clear. The order is your choice; skip what cannot help.

- **Records** — the repo's wiki or tracker (kb-wiki `search` if available), `docs/`,
  decision records, the work item itself.
- **Rules** — the engineering rules in `docs/engineering_guidelines.md` when the repo has it,
  and the repo's own rules file, `AGENTS.md` / `CLAUDE.md`, and accepted decisions. A rule that
  answers the question ends the search. When rules leave a tie, the simplest option with the
  smallest blast radius wins.
- **Code** — read it. For a broad sweep, run a kb-dispatch `explore_code` handoff.
- **Reference systems** — any comparable codebase or catalog the repo names as a
  reference. Check what it does for the same problem.
- **Web** — only when the answer depends on external facts (library behavior, versions,
  APIs).

Every claim carries a citation: `file:line`, a record id, or a URL. Each citation names one
file that exists; write two files as two citations. A slash-joined pair such as
`AGENTS.md/CLAUDE.md` and a glob such as `wiki/**/*.md` are not citations. A search handoff's
task states the question, the output fields you need, and "cite every claim". Budget: at most
four search handoffs.

Search legs that need a separate reader run as kb-dispatch handoffs: `explore_code` for
code, `research` for the web. Never start an in-session subagent for them in a repository
with kb-dispatch. In a repository without kb-dispatch, an in-session read-only subagent may
run them, unless a rule of the repository or of your launcher forbids it; such a rule
always wins.

/resolve is for host-side interactive seats (planner, interactive orchestrator, overseer); a
headless planner may invoke it too, and follows step 5's headless rule. Jailed workers and
the headless orchestrator do not invoke it.

### 4. Choose

Pick what the evidence supports. If the evidence is split, pick the simplest, most
reversible option and say that is why.

### 5. Cold check

You never check your own choice with a reader you steer. A headless seat, launched by
another session: write `pending` in the row's `cold check` and continue; whoever launched
you, or the operator, settles the row and writes the cell. A `pending` row stays open until
someone settles it, and no build starts while it is open. An interactive seat, with the
operator in session: run the check as one kb-dispatch `redteam` handoff (in a repository
without kb-dispatch, one fresh read-only subagent), given only the choice and its evidence,
asked to refute it. Apply its amendments. A refuted choice is chosen again once and checked
again the same way; for a headless seat, the launcher sends the row back to a planner pass.
A second refutation goes to the operator.

### 6. Record

One row per question:

```
| # | date | seat | question | searched | evidence | options | choice | reason | cold check |
|---|---|---|---|---|---|---|---|---|---|
```

Copy the header exactly; kb lint rejects any other spelling.

- `#`: the next integer after the last row (first row is 1). Never renumber or edit old rows.
  The one later edit is a `pending` cold check cell, set by whoever ran the check.
- `date`: `YYYY-MM-DD`.
- `seat`: your session id, only if it already appears in your context (your prompt or a message from
  the launcher). Do not run a command to find it. If it does not appear, leave the cell empty.
  Never guess a role or seat.
- `searched`: where you searched, with citations.
- `cold check`: `pending`, `pass`, `amended`, or `fail`. Use `n/a` only when `choice` is
  `unresolved` (no evidence found); `pending` is never valid when `choice` is `unresolved`.
  A choice that failed two checks is `fail`; say "escalated" in `reason`. Write `cold check`
  values and `unresolved` bare, without backticks.
- A row for an operator-only question has `choice` `unresolved` and says "escalated" in
  `reason`.
- Write a literal `|` inside a cell as `\|`.

If your role may edit the work item, append the row to its `## Resolutions` section. If the
section is absent, add it (heading, header, separator) at the end of the file. Run the repo's
wiki lint if it has one. Otherwise put the row in your reply. Then one line: `Resolved: <choice>. Continuing with <next step>.`
Then continue.

## What still goes to the operator

Only these:

- an action that is irreversible or outward-facing (publish, push, delete, send, spend
  beyond a stated budget);
- a change to the approved spec's objective, scope, or acceptance criteria;
- what the operator wants (intent, priority, taste) when no record states it;
- a choice that failed two cold checks;
- work stopped at a limit (a fix-up limit, a slice limit).

For each, write the statement in `wiki/templates/escalation.md`, the only form for a
question to the operator. Its first line opens `Operator action needed: yes`, and it is the
first line of your reply. Write the line as plain text, with no markdown emphasis (`**`,
`_`), heading, backticks, or quote marker around it or any part of it, and put no text
before it (no preamble, no heading, no summary). Do not add a Resolutions row that decides
the question.

Resolve everything else in the same turn and keep working.

## Do not

- Present options for a question you can resolve.
- Write or change rules. You record resolutions; humans write rules.
- Hide a resolution. Every choice made under this skill is recorded.
