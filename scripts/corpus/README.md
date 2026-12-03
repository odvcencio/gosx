# Consumer corpus

Builds and tests the real GoSX consumers against a GoSX checkout, so a
release that breaks a game is caught before it ships.

| Consumer | Visibility | Checked in hosted CI |
|---|---|---|
| Consumers listed in `manifest.tsv` with `public` unset | private | no (needs a token) |
| Consumers listed in `manifest.tsv` with `public` set | public | yes (`.github/workflows/corpus.yml`) |

## Release gate (private consumers)

A maintainer runs this before each release, from a GoSX checkout:

    scripts/corpus/run.sh -r origin/main -b -R <host>

- `-r REF` exports REF of this repo into a clean directory. `-g DIR` tests an existing checkout instead.
- `-b` reruns each failed check against the consumer's own pinned GoSX, so a pre-existing failure is not blamed on the new GoSX. A cell reads `FAIL (base PASS)` for a regression.
- `-R HOST` runs every check on a remote build host instead of the local machine (no local heavy lock needed; the host's slots cap the load). The runner copies the GoSX checkout into the consumer copy so the host can see it. Set `CORPUS_REMOTE_RUN` to a command that takes `--host HOST DIR COMMAND...` and runs the command there. Pick a host with enough disk for consumers that carry large art packs. A step may wait for a free slot first; `CORPUS_SLOT_WAIT` (default 30) minutes are added to each step timeout for that.
- `-a` keeps the existing matrix for this GoSX sha and replaces only the `-c` consumers (use it to rerun one consumer).
- `-c a,b` limits the consumers. `-k` keeps the consumer copies. `-B SEC` sets the run-time budget.
- `-s games|libraries|all` selects a consumer set (default `games`, preserving
  the existing six-consumer release gate). Combine it with `-c` to narrow a set.
- Exit status is 1 when a check regressed (with `-b`) or failed (without it), except checks listed in `known.tsv` (known consumer-side breaks, with the reason). A row may name the failing tests in a fourth column (`package:TestName,...`, the package as `go test` prints it). Then only those tests may fail: another failing test, a build failure, a panic or a timeout still fails the run. A row without that column waives the whole check. `waived.sh` makes the decision; `waived_test.sh` is its self-test.

## What it does

For each row of `manifest.tsv`, in order, never in parallel:

1. Shallow-fetches the consumer's `ref` (default `main`; pin a SHA in the manifest to freeze it) into `$CORPUS_ROOT/work/<name>`. Your own checkouts are never touched.
2. Points every `m31labs.dev/gosx[/sub]` module the consumer requires at the GoSX checkout with `go mod edit -replace`, dropping any replace the consumer had.
3. Runs five checks with `GOFLAGS=-p=2`, `-mod=mod`, `GOWORK=off`, `GOMEMLIMIT=1500MiB`:

| Check | Command |
|---|---|
| resolve | `go list -deps` over the build packages (module graph and go.sum) |
| build | `go build` over the build packages |
| vet | `go vet` over the vet packages |
| test | `go test -short -count=1 -timeout T` over the test packages in the manifest. These are the GoSX-facing packages, not the game-rule suites |
| wasm | `GOOS=js GOARCH=wasm go build` of the client packages (N/A when the consumer has none) |

If resolve fails, the other checks are skipped.

Without `-R`, the runner holds `flock` on a lock file (`CORPUS_LOCK` sets its path) while it runs one consumer's checks, and releases it between consumers. Every `go` command runs under `timeout`: 10 minutes per build, vet, resolve and wasm step (`CORPUS_STEP_TIMEOUT`), and the manifest's `test_timeout` (8 minutes) per test run. The whole run stops starting new checks after `CORPUS_BUDGET` seconds of check run time (default 3600; time spent waiting for the lock is not counted); the rest show as SKIP. Measured on one build host: about 30 minutes of check run time (summed step seconds) for six consumers with baselines (the longest test step took about 9 minutes); waiting for a free slot or lock comes on top.

## Output

`$CORPUS_ROOT/<gosx-sha>/` (`CORPUS_ROOT` sets it; set it and `CORPUS_LOCK` for your machine, the defaults in `run.sh` are maintainer paths):

- `matrix.tsv`: consumer, check, status, baseline, seconds, first error, log path.
- `matrix.md`: the matrix, the consumer commits and pinned GoSX versions, and the first error of every failing check.
- `consumers.tsv`, `logs/`.
- `consumed/<consumer>.txt`: sorted GoSX dependencies from successful native and
  WASM resolution, including transitive dependencies. Failed resolves leave no list.
- `gosx-commit`: the GoSX revision used for the run (`-dirty` marks local edits).

Refresh the checked-in dependency snapshot after a complete release run:

    scripts/corpus/consumed.sh "$CORPUS_ROOT/<gosx-sha>"

This merges the lists into `scripts/corpus/consumed.tsv` (package, sorted
comma-separated consumers, GoSX commit). Only consumers present in that output
are included; a partial run is not a complete release snapshot. The initial
snapshot uses scratch copies of local consumers and their manifest targets.
`scripts/pkgmap` rejects linked `internal-use` packages unless
`internal_use_exceptions.txt` records a reason. Transitive implementation
dependencies remain internal-use with explicit exceptions; `client/browser`
is a public experimental utility API for consumer-authored browser code.

## Changing the manifest

Columns: name, url, ref, moddir, build, vet, test, test_timeout, wasm, public,
and optional set (`games` or `libraries`; omitted means `games`). `-` disables
vet, test or WASM checks. Add a consumer by adding a row. Keep package patterns
to the ones that exercise GoSX.

The libraries set contains hyphae, kiln, sirena, gosx-studio and elio-adapter.
These start with resolve and build only, so older pins can be assessed without
changing the game release gate:

    scripts/corpus/run.sh -g . -s libraries -b -R <host>

Hyphae and kiln target the packages found importing GoSX in their local
checkouts. GoSX imports span gosx-studio's root and UI packages, so it builds
the whole module. Sirena currently requires GoSX but has no Go source import;
its whole-module build checks that dependency graph without claiming linked
GoSX code. Elio's adapter currently belongs to the root module: its row uses
moddir `.` and build pattern `./adapter/gosx` until it gets a nested module.
Origins come from each local checkout's `origin` remote.
