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
