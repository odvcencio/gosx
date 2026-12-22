## What changes for a user, and why

Meshes with vertex colors keep them when fog is on, on both browser renderers.

## Why this approach

Fog is now mixed after the vertex color. A second shader variant was rejected because it doubles compile time.

## Tests and results

| Claim | Command or scenario | Before | After |
|---|---|---|---|
| Colors survive fog | `go test -tags e2e ./e2e -run TestFogVertexColor` | fail | pass |
| Shaders are valid | `make test-shaders` | pass | pass |

## Correctness checks

- [x] A test covers the change and fails without it (for a bug fix, on the base commit), or behaviour did not change
- [x] The checks in AGENTS.md "Before you push" that apply to these files pass
- [x] No test was skipped, loosened or deleted to get a pass
- [x] Generated files were rebuilt with their command, not edited by hand, or none changed

## Counters and page size

Draw calls in the test scene, before and after: 4 and 4. Bundle bytes: +112, from `go run ./cmd/buildbootstrap --check`.

## Pictures

| Renderer | Before | After |
|---|---|---|
| WebGL2 | ![before](https://github.com/user-attachments/assets/1) | ![after](https://github.com/user-attachments/assets/2) |
| WebGPU | ![before](https://github.com/user-attachments/assets/3) | ![after](https://github.com/user-attachments/assets/4) |

## Breaking changes and package tiers

None

## Not verified

No real GPU on Linux and no Safari.

## Risk and how to undo it

Fog could look darker. Revert the commit.

## Related issues

None

## Self-review

- [x] I read the whole diff
- [x] The change has no unrelated edits, evidence files, reports or plans
- [x] The engine code stays generic: no game rules, names or assets
