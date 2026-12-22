## What changes for a user, and why

`session.New` now returns an error for a short secret instead of starting with a weak one.

## Why this approach

An error at start is louder than a log line. Padding the secret was rejected.

## Tests and results

```
go test ./session
ok  m31labs.dev/gosx/session
```

## Correctness checks

- [x] A test fails without this change (bug fix: on the base commit), or behaviour did not change
- [ ] The "Before you push" checks in AGENTS.md that apply here pass - the browser tests need a GPU that I do not have
- [x] No test was skipped, loosened or deleted to get a pass
- [x] Generated files were rebuilt by their command, not by hand, or none changed

## Counters and page size

No effect: the check runs once at start.

## Pictures

No visible change

## Breaking changes and package tiers

`session.New` now returns `(*Manager, error)`. Package `session` is stable. Migration: handle the error, and use a secret of 32 bytes or more.

## Not verified

Consumers outside this repository were not built.

## Risk and how to undo it

A server with a short secret will not start. Revert the commit.

## Related issues

None

## Self-review

- [x] I read the whole diff
- [x] The change has no unrelated edits, evidence files, reports or plans
- [x] The engine code stays generic: no game rules, names or assets
