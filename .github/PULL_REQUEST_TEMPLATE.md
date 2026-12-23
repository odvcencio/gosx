## What changes for a user, and why

<!--
Keep every heading and write outside these comments.
Fixing a bug? Start the title with "fix:".
Say what a GoSX user can now do, or what now works.
-->

## Why this approach

<!-- Your main choice, and what you rejected. -->

## Tests and results

<!--
Each claim: a table row or a command in `backticks`, with its result.
A bug fix shows its new test failing before and passing after.

| Claim | Command or scenario | Before | After |
|---|---|---|---|
-->

## Correctness checks

<!-- Tick, or write the reason on the line below. -->

- [ ] A test fails without this change (bug fix: on the base commit), or behaviour did not change
- [ ] The "Before you push" checks in AGENTS.md that apply here pass
- [ ] No test was skipped, loosened or deleted to get a pass
- [ ] Generated files were rebuilt by their command, not by hand, or none changed

## Counters and page size

<!--
If speed, size, memory, startup or network use can change: before and after, with the command,
in counts (draw calls, bytes, allocations, requests). Otherwise "No effect:" and why.
-->

## Pictures

<!--
Visible 3D change: before and after on WebGL2 and WebGPU. Look at them, drag them here,
do not commit them. Otherwise "No visible change".
-->

## Breaking changes and package tiers

<!--
Changed symbol or behaviour, package tier (scripts/pkgmap/layers.txt) and the migration step.
Otherwise "None".
-->

## Not verified

<!--
What you did not run: browsers, GPUs, systems, sizes. If nothing: "nothing:" and how you checked.
Where should a reviewer look first, and what are you unsure about?
-->

## Risk and how to undo it

<!-- What could go wrong, who would notice, and how to revert it. -->

## Related issues

<!-- Closes #123, or "None". -->

## Self-review

<!-- Tick, or give the reason below. -->

- [ ] I read the whole diff
- [ ] The change has no unrelated edits, evidence files, reports or plans
- [ ] The engine code stays generic: no game rules, names or assets
