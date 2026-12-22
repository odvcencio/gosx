# Contributing to GoSX

GoSX is a Go web framework and 3D engine (module `m31labs.dev/gosx`). It is pre-v1. This page takes you from a clone to a merged pull request. [AGENTS.md](AGENTS.md) has the full rules and the list of checks.

For a security problem, follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## Set up

You need Go at the version in `go.mod` (1.26) or newer. That is enough for most server, compiler and realtime changes.

Install the rest only when your change needs it. These are the versions CI uses:

| Tool | Version | Needed for |
|---|---|---|
| Node.js | 22.23.4 | Browser runtime tests and type checks |
| Chrome or Chromium | current stable | Browser tests in `e2e/` |
| TinyGo | 0.41.1 | `gosx` command tests and WebAssembly size checks |
| naga, glslangValidator | naga 29.0.3 | Shader tests |
| danmuji | v0.3.2 | Regenerating `*_danmuji_test.go` files |

CI runs on Linux. `make release-gate`, `make test-unit` and `make wasm-size-budget` do not pass on macOS today.

If a folder above your clone has a `go.work` file, put `GOWORK=off` in front of Go commands.

## Build

```sh
go build ./...
make build-cli        # builds ./gosx
```

For browser work, install the pinned npm packages once:

```sh
cd client/runtime && npm ci && npm run typecheck && cd ../..
```

## Run one test of each kind

Go, one test in one package:

```sh
go test ./signal -run '^TestResolveAliasPassesThroughUnknownNames$' -count=1 -v
```

Node, one browser runtime test file (after `npm ci`):

```sh
GOSX_BUILT_RUNTIME_ROOT="$(go run ./runtimetest/cmd/root)" node --test client/js/audio-mixer.test.ts
```

The first command builds the browser bundles and prints where they are. The bundles are not committed.

Browser, one end-to-end test in real Chrome. Set `GOSX_E2E_CHROME` to your Chrome binary if the test cannot find it:

```sh
GOSX_REQUIRE_CHROME=1 go test -tags e2e ./e2e -run '^TestHeldPressSurvivesRewriteWithPointer$' -count=1 -v
```

Without `GOSX_REQUIRE_CHROME=1`, a test that finds no browser is skipped and looks like a pass.

## Make a change

1. Open an issue first if the change adds a feature or a dependency, or breaks an API. See "Ask a maintainer first" in [AGENTS.md](AGENTS.md).
2. Fork the repository and branch from `main`.
3. Make one focused change. Put new browser code in TypeScript.
4. Write the test first and see it fail.
5. Run the checks that apply, from the "Before you push" table in [AGENTS.md](AGENTS.md).
6. Open a draft pull request and fill in [the template](.github/PULL_REQUEST_TEMPLATE.md).
7. Mark it ready for review when the draft jobs pass. Only the `test` check stays red on a draft.

## What CI runs

The workflow is `.github/workflows/ci.yml`. [docs/ci-gates.md](docs/ci-gates.md) says what each job proves.

| Pull request | What runs |
|---|---|
| Draft | Release gate, Go unit tests and linters, static analysis (`static-analysis`), the dependency check (`dependencies`) and the exported API check (`api-gate`). Also, when your paths need them: fuzz and desktop tests, Node tests and shader checks. |
| Ready for review | The draft jobs, plus a build of every commit (`commits-build`), the proof for a `fix` (`prove-fix`), the `gosx` command tests and race tests. Also, when your paths need them: WebAssembly, network budgets, browser tests, 3D renderer checks, macOS desktop and nested modules. |

`prove-fix` needs a test that fails on the base commit and passes with your change. If you rename a pull request to `fix: ...` or add the `no-regression-test` label after the run, re-run that job; it reads the title and labels as they are now.

The required check is `test`. It fails on every draft on purpose. On a ready pull request it passes when every job that applies has passed. A change to a workflow, `Makefile`, `go.mod` or `go.sum` makes every domain apply.

Other workflows:

- `pull-request.yml` runs on every pull request, drafts and documentation included. Its `description` check reads the filled-in template, and `repository hygiene` checks that no unwanted files are tracked.
- `corpus.yml` builds public projects that use GoSX against your change.
- `nightly.yml` runs the slow checks on `main` once a day. It does not block your pull request.

## Evidence

Every claim in a pull request needs a command and a number or result, written in the pull request text. "Faster" needs before and after counts. "Fixed" needs the test that failed before and passes now.

Do not commit evidence files, screenshots, logs, benchmark output, reports, specs or plans. Put numbers in the pull request text and drag pictures into it. `docs/` holds user guides and references only.

## Report a bug

Use the bug report form, or the rendering report form for anything that draws wrong.
