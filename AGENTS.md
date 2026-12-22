# Contributing to GoSX (agents and people)

## Upstream first

When a game needs a system that is not gameplay (game loop host, input mapping, camera, loading, settings, saves, rooms, audio mixing, asset build), build it in GoSX first and use it from there. Do not add a local copy. If GoSX's version does not fit, fix GoSX.

Do not add specs, plans, roadmaps or reports to the repo; they do not belong in the repo. `docs/` holds user guides and references only.

Write only generic engine code here: no game rules, names or assets. When you move a system out of a game, strip all of those.

## Releases

Ship releases from a clean `origin/main` using Ferrous Wheel:

    ferrous-wheel run scripts/release.fw

This runs `go run ./cmd/gosx release check` and `make release-gate` (whose ten cheap checks each guard against a past release incident; see the Makefile comment above the target), dispatches `.github/workflows/release-governed.yml`, and watches it publish the tag and release assets. Both the script and the workflow refuse a new tag on a commit that CI has not passed (`scripts/check-release-ci.sh`). Pass `--dry-run` to preview, `--skip-local-gate` if you just ran the gate, or `--fresh-receipt` to require a freshly measured docs performance receipt in CI.

The consumer corpus (`scripts/corpus/run.sh`) is optional and on-demand rather than a release blocker; run it when auditing downstream game compatibility (`scripts/corpus/README.md`). Hosted CI (`.github/workflows/corpus.yml`) runs only the public consumers.

## Breaking an exported API

GoSX is pre-v1, so clean breaks are allowed. Before you change an exported symbol, find its callers in this repo and in the consumers, migrate the in-repo callers, and list each consumer break in the PR.
