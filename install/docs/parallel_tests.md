# Parallel tests

Test time dominates a dispatch run: the worker runs the full suite once before it delivers, the host runs
the registered validation on every delivery, and CI, where the repo has it, runs the same suite. On an 8-vCPU host, one full suite took 514 s serial (1,264 tests) and 133 s with 4 workers
(1,383 tests passed, a later suite revision with more tests); the registered validation went from 587 s
to 129 s. Before that change, suite runs were about 27 of a 35-minute implement run. The fix is to run
the full suite in parallel everywhere it runs, from one setting.

## One setting

The worker count lives once, in the suite's own config file. Never in a handoff, never in a registered
validation command's `argv` or `env` (`wiki/.dispatch/validation.json`), never in a CI file. The host
runs each registered command's `argv` as written, directly and not through a shell, and kb adds no
flags; the worker's full run before it delivers, the host's registered validation, the merge-result run, the
hand run after a merge, and CI where the repository has it all run the same suite, so a value in the
suite config reaches every runner of the full suite and a value anywhere else reaches one.

## Suite runs in a build chain

One table of every run of a test suite in a build chain: who starts it, where it runs, when, and what
only it catches.

| Run | Who starts it | Where it runs | When | What only it catches |
|-----|----------------|----------------|------|------------------------|
| Worker's run | The worker | The worker jail | Focused tests while it edits; the full test command once, on its final diff, before every implement delivery and fix-up | Nothing the host validation misses; a failure it catches is repaired inside the worker's own run and costs no fix-up |
| Host validation | The host | The validation jail | Every implement delivery and fix-up | A red delivery, which is never merged; when it is red, the same steps also run on the delivery's base commit, to tell whether the delivery introduced the failure |
| Merge-result run | The host | The validation jail | Only when the merge is not a fast-forward and the target branch changed more than wiki record files since the branch was cut | Two branches green alone and red together |
| Hand run after a merge | The orchestrator | The host, no jail | After a merge | Green in the jail and red on the host |
| CI | The repo's own CI | CI's own runner | On the repo's own CI trigger, where the repo has one | Whatever the repo's CI is configured to catch |

A code review runs no suite.

## Lane rule

The full suites running at once, times the worker cap of one suite, stay at or under the host's vCPUs:

```
suites running at once × worker cap ≤ host vCPUs
```

Example: on 8 vCPUs with a cap of 4, two suites run at once; on 16 vCPUs with a cap of 4, four suites run
at once. Every run in the table above counts toward this, and so does a session's own run: a session runs
no full suite of its own while builds fill the host.

## pytest recipe

- Add `pytest-xdist` to the repo's test dependencies.
- In `pyproject.toml`, under `[tool.pytest.ini_options]`:

  ```toml
  [tool.pytest.ini_options]
  addopts = "-n auto --maxprocesses=4"
  ```

  If the repo already has `addopts`, add the two options to it. If the repo's pytest settings already
  live under `[tool.pytest]` (pytest 9 and later, native TOML types), write `addopts` there as a list
  instead:

  ```toml
  [tool.pytest]
  addopts = ["-n", "auto", "--maxprocesses=4"]
  ```

- `--maxprocesses` is the cap on the number of workers.
- The cap: the lane rule above sets it, the host's vCPUs divided by the number of full suites that run at
  once (4 on 8 vCPUs with two suites at once, 4 on 16 vCPUs with four).
- Gotcha: the cap also limits an explicit `-n`. With the cap at 4, `pytest -n 6` still runs 4 workers.
  To run more workers, change the cap (see "When the suite is slow again" below).
- Gotcha: `--pdb` disables the workers by itself; a debugging run with `--pdb` runs serial with no
  config change.
- Both gotchas were reported verified with pytest-xdist 3.8.0.

## vitest and jest

Vitest runs tests in parallel by default. For jest or any other runner the one-setting rule holds: put
the worker count in that runner's own config file, and cap it by the lane rule above.

## Parallel-safe tests

1. A test writes only under a temp directory it creates and owns, never to a fixed shared path such as a
   repo file or a fixed name under `/tmp`: two workers write it at once.
2. A session-scoped fixture runs once per worker, not once per run. Build shared data once per worker,
   not once per test.
3. No order dependence: every test passes alone and in any order, because the workers split the tests
   between processes.
4. A test that fails only in parallel has shared state. Find the shared state and isolate it. Never mark
   the test serial and never lower the worker count to hide it.

## When the suite is slow again

1. Check the collected test count against the last fast run.
2. Run with `--durations=<N>` (for example 60) and see whether a few tests hold the time. When no small
   set does (in the measured case the 60 slowest phases held 216 s of 513 s), cutting slow tests cannot
   fix it.
3. Check machine load: another suite or job on the host competes for the same cores.
4. Trial a higher cap: edit the cap locally, time one full run, compare. `-n` alone cannot exceed the
   cap.
5. Change the one value: commit the new cap in the suite config. Nothing else changes; every runner
   inherits it.

## Worker cadence

While it edits, the worker runs the focused tests for the code it changes. Before it delivers, it runs
the full test command once, on its final diff, not after every edit, even when its task's Validation
section names only focused tests. A failure this run catches is repaired inside the worker's own run and
costs no fix-up. The host runs the registered validation on every delivery.
