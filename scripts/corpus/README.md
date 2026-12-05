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

To produce evidence that a release may publish, add `-T vX.Y.Z` (see
"Release evidence" below).

- `-r REF` exports REF of this repo into a clean directory. `-g DIR` tests an existing checkout instead.
- `-b` reruns each failed check against the consumer's own pinned GoSX, so a pre-existing failure is not blamed on the new GoSX. A cell reads `FAIL (base PASS)` for a regression.
- `-R HOST` runs every check on a remote build host instead of the local machine (no local heavy lock needed; the host's slots cap the load). The runner copies the GoSX checkout into the consumer copy so the host can see it. Set `CORPUS_REMOTE_RUN` to a command that takes `--host HOST DIR COMMAND...` and runs the command there. Pick a host with enough disk for consumers that carry large art packs. A step may wait for a free slot first; `CORPUS_SLOT_WAIT` (default 30) minutes are added to each step timeout for that.
- `-a` keeps the existing matrix for this GoSX sha and replaces only the `-c` consumers (use it to rerun one consumer).
- `-c a,b` limits the consumers. `-k` keeps the consumer copies. `-B SEC` sets the run-time budget.
- `-s games|libraries|all` selects a consumer set (default `games`, preserving
  the existing six-consumer release gate). Combine it with `-c` to narrow a set.
- `-T TAG` is release mode (see "Release evidence"). It cannot be combined with `-c` or `-a`.
- Exit status is 1 when a check regressed (with `-b`) or failed (without it), except checks listed in `known.tsv` (known consumer-side breaks, with the reason). Columns: consumer, check, reason, tests, expires (an everyday run ignores `expires`). A row may name the failing tests in a fourth column (`package:TestName,...`, the package as `go test` prints it). Then only those tests may fail: another failing test, a build failure, a panic or a timeout still fails the run. A `-` in that column waives the whole check; use it only for checks that cannot name tests (build, vet, resolve and wasm output has no test names). `waived.sh` makes the decision; `waived_test.sh` is its self-test.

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
- `receipt.json`: the machine-readable receipt (see "Receipt format").
- `selected.tsv`: the consumers this run was asked to check.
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
GoSX code. Elio's adapter uses its nested `adapter/gosx` module and builds
`./...`, including its integration packages.
Origins come from each local checkout's `origin` remote.

## Release evidence

A release may publish only when a corpus run covered every consumer completely. Everyday runs still exit 0 when a consumer was skipped; release mode does not.

### What release mode (`-T`) requires

`scripts/corpus/run.sh -r origin/main -b -R <host> -T vX.Y.Z` exits 1 unless, for every consumer in the selected set (default `games`, the six-consumer gate; add `-s all` to include libraries), every check is either:

- `PASS`, or `N/A` because the manifest has no such check, or
- `FAIL` or `TIMEOUT` with a `known.tsv` waiver that names it and has not expired.

It fails, and prints each missing cell with the reason, when:

- a consumer could not be fetched or pointed at GoSX (all five cells are SKIP);
- the time budget ran out (`CORPUS_BUDGET`) and checks were skipped;
- a check failed and has no waiver, even when its baseline also failed (a failure that "never passed" is a pre-existing break, and a pre-existing break needs a waiver to ship);
- a waiver has expired: its `expires` release is the same as or older than `TAG`, or the row has no valid `expires`;
- the GoSX checkout has local edits (`-g` on a dirty tree; use `-r`).

### Receipt format

Every run (release or not) writes `$CORPUS_ROOT/<gosx-sha>/receipt.json`, beside `matrix.md`:

| Field | Meaning |
|---|---|
| `schema`, `runner_version` | Receipt format and `run.sh` version (`RUNNER_VERSION`) |
| `mode`, `release_tag` | `release` with `-T`, otherwise `check` |
| `selection`, `baseline`, `partial` | `-s` value, whether `-b` was set, whether `-c` or `-a` was used |
| `gosx` | `commit` (full sha), `dirty`, `ref`, `version` |
| `consumers[]` | `name`, `set`, `commit`, `pinned_gosx`, and `checks[]` with `check`, `status`, `baseline`, `seconds`, `detail`, `log`, `waiver` (`none`, `waived`, `expired` or `unwaived`) |
| `waivers[]` | Each `known.tsv` row applied: `consumer`, `check`, `reason`, `tests`, `expires`, `known_row` (the raw line) |
| `problems[]`, `complete` | Missing cells and failures that stop a release; `complete` is true when there are none |

### Validating a receipt

    go run ./scripts/corpus/receipt -receipt receipt.json -commit <full sha> -tag vX.Y.Z -manifest scripts/corpus/manifest.tsv

It exits 1, listing every reason, unless the receipt is a release-mode receipt for that commit and tag, from a clean and complete run, covering every `games` consumer in the manifest with all five checks (N/A only where the manifest has no such check), with no failure lacking a waiver and no expired waiver.

### Release-owner procedure

The release host is the machine that runs the private consumers. It posts a commit status for the release commit, as a maintainer does for any external gate. No new secret is involved: the poster uses a GitHub login that can already write commit statuses.

1. Land the release commit on `main` and note its full sha: `SHA=$(git rev-parse origin/main)`.
2. Run the corpus from a clean checkout: `scripts/corpus/run.sh -r "$SHA" -b -R <host> -T vX.Y.Z`. If it exits 1, fix the consumer or add a waiver, then start again from step 1: a new or extended `known.tsv` row needs a reason and an `expires` release, and must be in the release commit.
3. Validate locally: `go run ./scripts/corpus/receipt -receipt "$CORPUS_ROOT/${SHA:0:12}/receipt.json" -commit "$SHA" -tag vX.Y.Z -manifest scripts/corpus/manifest.tsv`.
4. Post the status that binds the receipt to the commit:

       gh api "repos/odvcencio/gosx/statuses/$SHA" -f state=success -f context=ci/corpus-release \
         -f description="$(scripts/corpus/evidence.sh status "$CORPUS_ROOT/${SHA:0:12}/receipt.json")"

5. Dispatch the `Release` workflow with the receipt as one JSON line:

       gh workflow run release-governed.yml -f tag=vX.Y.Z -f corpus_receipt="$(jq -c . "$CORPUS_ROOT/${SHA:0:12}/receipt.json")"

   A GitHub input holds at most 65,535 characters; a six-consumer receipt is a few kilobytes.

The workflow's `corpus-evidence` job (which `publish` needs) runs `scripts/corpus/evidence.sh verify`. It fails the release unless the newest `ci/corpus-release` status on the release commit is `success` with `receipt sha256=<digest of the supplied receipt>`, and the Go validator accepts the receipt for that commit and tag, using the manifest on the default branch. Posting a later `failure` status for the same context withdraws the evidence. Rerunning a release needs a receipt again; a receipt made for one commit never passes for another.

A commit-status poster with write access could post a status for a receipt that was never produced by a real run. The digest binds the status to one receipt, and the validator rejects a receipt that does not show a complete run, but neither proves the run happened. Treat the receipt as signed by whoever may post commit statuses.

## Tests

- `scripts/corpus/waived_test.sh`: waiver and expiry decisions.
- `scripts/corpus/run_test.sh`: runner plumbing with a fake `go` and `git`, including release mode.
- `scripts/corpus/receipt_test.sh`: receipt content and exit rules with fake run output (fetch failure, budget exhaustion, a baseline that never passed, an expired waiver, a receipt for another commit, a complete receipt) and the status binding.
- `go test ./scripts/corpus/receipt`: the validator.
