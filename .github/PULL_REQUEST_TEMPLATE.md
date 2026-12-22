## What changes for a user, and why

<!-- Two or three sentences. Say what someone who uses GoSX can now do, or what now works, and why it matters. -->

## Why this approach

<!-- The main choice you made, and what you rejected. -->

## Test results

<!--
One row for each claim. Every claim needs a command or a scenario and a result.

| Claim | Command or scenario | Before | After |
|---|---|---|---|

A bug fix shows its new test failing on the base commit and passing with the fix.
-->

## Correctness checks

<!-- Tick each box, or write the reason on the line below it. -->

- [ ] A test covers the new behaviour and fails without the change, or behaviour did not change
- [ ] Bug fix: the new test fails on the base commit and passes with the fix, or this is not a bug fix
- [ ] The checks in AGENTS.md "Before you push" that apply to these files pass
- [ ] No test was skipped, loosened or deleted to get a pass
- [ ] Generated files were rebuilt with their command, not edited by hand, or none changed

## Counters and page size

<!--
If speed, size, memory, startup or network use can change, give before and after with the command.
Use counts that do not depend on machine load: allocations, draw calls, bytes uploaded, bytes shipped, requests.
If nothing can change, write "No effect" and why.
-->

## Pictures

<!--
For a visible 3D change, attach before and after pictures on WebGL2 and on WebGPU.
Drag them into this box. Do not commit them.
Otherwise write "No visible change".
-->

## Breaking changes and package tiers

<!--
Name each changed exported symbol or behaviour, its package tier (stable, experimental or
internal-use, from scripts/pkgmap/layers.txt), and the step a user takes to migrate.
Otherwise write "None".
-->

## Not verified

<!--
What you did not run or could not check: browsers, GPUs, operating systems, sizes.
If you checked all of it, write "nothing: " and how.
-->

## Risk and how to undo it

<!-- What could go wrong, who would notice, and how to turn it off or revert it. -->

## Related issues

<!-- Closes #123, or "None". -->

## Self-review

- [ ] I read the whole diff
- [ ] I looked at every picture above myself, or there are none
- [ ] The change has no unrelated edits, evidence files, reports or plans
- [ ] The engine code stays generic: no game rules, names or assets
