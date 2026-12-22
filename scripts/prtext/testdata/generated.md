## What changes for a user, and why

`session.New` now refuses a short secret instead of starting with a weak one.

## Why this approach

An error at start is louder than a log line.

## Tests and results

| Claim | Command or scenario | Before | After |
|---|---|---|---|
| A short secret is refused | `go test ./session -run TestShortSecret` | fail | pass |

## Correctness checks


- [x] A test covers the change and fails without it (for a bug fix, on the base commit), or behaviour did not change
- [ ] The checks in AGENTS.md "Before you push" that apply to these files pass
- [x] No test was skipped, loosened or deleted to get a pass
- [x] Generated files were rebuilt with their command, not edited by hand, or none changed

The browser checks were not run: they need a GPU that I do not have.

## Counters and page size

No effect: the check runs once at start.

## Pictures

No visible change

## Breaking changes and package tiers

`session.New` returns an error too. Package `session` is stable. Migration: handle the error.

### Breaking Changes

This PR contains breaking changes. Please review carefully.

## Not verified

No Windows run. Look first at the length check.

## Risk and how to undo it

A server with a short secret will not start. Revert the commit.

## Related issues

None

## Self-review

<!-- Tick each box, or give the reason below it. -->

- [x] I read the whole diff
- [x] The change has no unrelated edits, evidence files, reports or plans
- [x] The engine code stays generic: no game rules, names or assets
