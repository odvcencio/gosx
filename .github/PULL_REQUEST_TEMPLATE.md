## What changes for a user, and why

<!--
Keep every heading, and write outside these comments.
If this fixes a bug, start the title with "fix:".
Two or three sentences: what someone who uses GoSX can now do, or what now works.
-->

## Why this approach

<!-- The main choice you made, and what you rejected. -->

## Tests and results

<!--
For each claim, a filled table row or a command in `backticks`, with its result.
A bug fix shows its new test failing on the base commit and passing with the fix.

| Claim | Command or scenario | Before | After |
|---|---|---|---|
-->

## Correctness checks

<!-- Tick each box. If you cannot, write the reason on the line below it. -->

- [ ] A test covers the change and fails without it (for a bug fix, on the base commit), or behaviour did not change
- [ ] The checks in AGENTS.md "Before you push" that apply to these files pass
- [ ] No test was skipped, loosened or deleted to get a pass
- [ ] Generated files were rebuilt with their command, not edited by hand, or none changed

## Counters and page size

<!--
If speed, size, memory, startup or network use can change: before and after, with the command.
Use counts that do not depend on machine load (allocations, draw calls, bytes, requests).
Otherwise write "No effect:" and why.
-->

## Pictures

<!--
Visible 3D change: before and after pictures on WebGL2 and on WebGPU. Look at each one yourself,
drag them here and do not commit them. Otherwise write "No visible change".
-->

## Breaking changes and package tiers

<!--
Each changed exported symbol or behaviour, its package tier (stable, experimental or internal-use,
from scripts/pkgmap/layers.txt) and the step a user takes to migrate. Otherwise write "None".
-->

## Not verified

<!--
What you did not run or could not check: browsers, GPUs, operating systems, sizes.
If you checked all of it, write "nothing:" and how.
Where should a reviewer look first, and what are you unsure about?
-->

## Risk and how to undo it

<!-- What could go wrong, who would notice, and how to turn it off or revert it. -->

## Related issues

<!-- Closes #123, or "None". -->

## Self-review

<!-- Tick each box, or give the reason below it. -->

- [ ] I read the whole diff
- [ ] The change has no unrelated edits, evidence files, reports or plans
- [ ] The engine code stays generic: no game rules, names or assets
