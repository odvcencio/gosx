## What changes for a user, and why

The routing guide says "the" where it said "teh".

## Why this approach

A one-word fix.

## Tests and results

`go test ./examples/gosx-docs/...` passes.

## Correctness checks

- [x] A test covers the change and fails without it (for a bug fix, on the base commit), or behaviour did not change
- [x] The checks in AGENTS.md "Before you push" that apply to these files pass
- [x] No test was skipped, loosened or deleted to get a pass
- [x] Generated files were rebuilt with their command, not edited by hand, or none changed

## Counters and page size

No effect: only documentation words change.

## Pictures

No visible change

## Breaking changes and package tiers

None

## Not verified

I did not preview the page on a docs server.

## Risk and how to undo it

None, revert the commit.

## Related issues

None

## Self-review

- [x] I read the whole diff
- [x] The change has no unrelated edits, evidence files, reports or plans
- [x] The engine code stays generic: no game rules, names or assets
