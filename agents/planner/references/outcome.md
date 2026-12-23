# Outcome plan

Use this depth when the launch names the outcome depth, or names no depth. The worker that builds the
plan chooses its own mechanism. Write what must be true and how it will be shown, not how to build it.

## What a slice section says

- The behavior the slice must give, in the terms its user sees, and the behavior that must not change.
- For each requirement, the evidence that shows it: what a test must show, which wrong behavior it must
  reject, and any input or class of inputs it must use. For a setting, a test sets a value other than the
  default. One check may serve several requirements; not every clause needs its own test. The worker
  chooses the rest of the test data, the assertions and the structure.
- The boundary: the write scope, chosen from source you read and traced through the callers and
  dependencies, never from a directory listing; and what the slice must not touch.
- What the worker cannot find alone: the commits it starts from, the files to read first, the rulings that
  bind it, and the assumptions you could not check, named as such.
- No step list, no names of functions to create, and no file layout the requirement does not need.

## Build rules the slice section carries

- The write scope is the limit. A need outside it stops the build.
- A failure is shown by a test first: it fails before the change and passes after it.
- No test is weakened, skipped or re-pinned without a named stale premise and a replacement check.
- The suite never loses a pass and never gains a failure or a skip.
- The plan says when the build stops: the same failure after repeated fixes, or a regression the build
  caused. The numbers are the repository's limits, not the plan's.
- A review finding is fixed only when it comes with a concrete failing case.
- A live proof does not change after it starts.

## The report the slice section asks for

Measured evidence only: what changed, each test that failed before and passes after, the commands run with
the tail of their output, and a list of what the worker did not verify.

## Size

One slice is the normal shape; the builder works alone. The driver, not the plan, splits work that turns
out larger. The cold checks are a minimum, not a loop: a second round runs only for a reason the Exit
section names.
