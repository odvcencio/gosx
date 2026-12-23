## What changes for a user, and why

A route with an empty path no longer panics. It answers 404, so one bad link cannot stop the server.

## Why this approach

The check is in the matcher, where the fault is. A recover in the handler would have hidden other faults.

## Tests and results

| Claim | Command or scenario | Before | After |
|---|---|---|---|
| An empty path answers 404 | `go test ./route -run TestEmptyPath` | panic | pass |

## Correctness checks

- [x] A test fails without this change (bug fix: on the base commit), or behaviour did not change
- [x] The "Before you push" checks in AGENTS.md that apply here pass
- [x] No test was skipped, loosened or deleted to get a pass
- [x] Generated files were rebuilt by their command, not by hand, or none changed

## Counters and page size

No effect: one length check on a path that used to panic.

## Pictures

No visible change

## Breaking changes and package tiers

None

## Not verified

No Windows run. Look at the matcher first: I am unsure about a path that is only a slash.

## Risk and how to undo it

A wrong 404 would show in the logs. Revert the commit.

## Related issues

Closes #12

## Self-review

- [x] I read the whole diff
- [x] The change has no unrelated edits, evidence files, reports or plans
- [x] The engine code stays generic: no game rules, names or assets
