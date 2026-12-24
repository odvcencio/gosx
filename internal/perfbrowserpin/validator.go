// Package perfbrowserpin validates the governed browser lanes in CI.
//
// The contract is deliberately structural. Exact text and indentation cannot
// prove that a value belongs to an action's with map, that a control applies to
// a step, or that the aggregate test job owns a dependency.
package perfbrowserpin

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

const (
	browserJobName = "browser-tests"
	wireJobName    = "wire-gates"
	goTestsJobName = "go-tests"
	stableJobName  = "scene3d-v1-browser-renderer-proof"
	adapterJobName = "scene3d-v1-adapter-proof"
	testJobName    = "test"

	latestSetupName   = "Set up Chrome"
	encoderName       = "WebAssembly encoder browser validation"
	checkoutName      = "Check out repository"
	goSetupName       = "Set up Go"
	stableGoName      = "Set up Go to build the runtime under test"
	tinyGoName        = "Install TinyGo"
	docsName          = "Browser docs E2E gate"
	docsUploadName    = "Retain browser behavior evidence"
	docsProofDir      = "${{ runner.temp }}/gosx-e2e-proof"
	ouroborosName     = "Ouroboros media metadata browser smoke"
	driverName        = "Perf driver browser tests"
	pinnedSetupName   = "Set up pinned Chromium for perf budget"
	identityName      = "Verify pinned perf browser identity"
	budgetName        = "Perf budget gate"
	uploadName        = "Upload perf budget failure diagnostics"
	stableSetupName   = "Set up stable Chrome for Testing"
	stableNodeName    = "Set up Node.js"
	stableProofName   = "Run Scene3D CUBICSPLINE browser renderer proof"
	stableDesktopName = "Run Scene3D desktop browser proof"
	stableUploadName  = "Upload Scene3D proof diagnostics"
	stableCleanName   = "Clean Scene3D proof artifacts"
	adapterSetupName  = "Set up stable Chrome for adapter proof"
	adapterProofName  = "Run Scene3D adapter hydrate browser proof"
	adapterUploadName = "Upload Scene3D adapter proof diagnostics"
	adapterCleanName  = "Clean Scene3D adapter proof artifacts"
	aggregateStepName = "All test jobs passed"
	cliShardStepName  = "CLI production-build integration tests"

	latestChromePath = "${{ steps.chrome.outputs.chrome-path }}"
	pinnedChromePath = "${{ steps.perf-chrome.outputs.chrome-path }}"
	pinnedVersion    = "${{ steps.perf-chrome.outputs.chrome-version }}"
	pinnedSnapshot   = "1688711"
	productVersion   = "154.0.8034.0"

	// Heavy lanes run on pushes and manual dispatches only, while fast checks
	// run on pull requests. The aggregate binds the draft state itself and
	// fails closed on drafts, because GitHub counts a skipped required check
	// as passed.
	pushOnlyIf      = "${{ github.event_name != 'pull_request' }}"
	draftEnvName    = "DRAFT_PULL_REQUEST"
	draftEnvBinding = "${{ github.event_name == 'pull_request' && github.event.pull_request.draft }}"

	identityRun = `sh scripts/verify-perf-browser-identity.sh \
  "$PERF_CHROME_PATH" \
  "$PERF_CHROME_VERSION" \
  %s
`
	encoderRun = `test -x "$GOSX_CHROME_BIN"
make test-wasmgen
`
	ouroborosRun = `chrome_bin="$(command -v google-chrome-stable || command -v google-chrome)"
GOSX_CHROME_BIN="$chrome_bin" go test ./examples/ouroboros-corpus -run '^TestFixtureMP4BrowserLoadsMetadata$' -count=1
`
	failureArtifactPaths = `build/perf-report.json
build/perf-server.log
build/perf-browser-identity.txt
`
	stableProofRun = `set -eu
if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
  echo "unsafe RUNNER_TEMP" >&2
  exit 2
fi
artifact_dir="${RUNNER_TEMP}/gosx-cubic-proof"
rm -rf -- "$artifact_dir"
mkdir -p "$artifact_dir"
proof_status=0
trap 'if [ "$proof_status" -eq 0 ]; then rm -rf -- "$artifact_dir"; fi' EXIT
set +e
node client/js/testdata/scene3d-cubic-spline-browser-matrix.cts "$GITHUB_WORKSPACE" "$artifact_dir"
proof_status=$?
set -e
if [ "$proof_status" -ne 0 ] && [ -f "$artifact_dir/matrix-report.json" ]; then
  cat "$artifact_dir/matrix-report.json"
fi
exit "$proof_status"
`
	stableDesktopRun = `set -eu
if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
  echo "unsafe RUNNER_TEMP" >&2
  exit 2
fi
tools="$(mktemp -d "$RUNNER_TEMP/gosx-scene-tools.XXXXXX")"
trap 'rm -rf -- "$tools"' EXIT
npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --no-save playwright-core@1.58.2
npm ci --prefix client/runtime --ignore-scripts --no-audit --no-fund
export SCENE3D_TOOLS_DIR="$tools"
node client/js/testdata/scene3d-desktop-browser.cts "$GITHUB_WORKSPACE" "$RUNNER_TEMP/gosx-cubic-proof/desktop"
node scripts/scene3d-lighting-defaults.mts --software
node scripts/scene3d-rect-webgl.mts --software
`
	stableCleanRun = `set -eu
if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
  echo "unsafe RUNNER_TEMP" >&2
  exit 2
fi
rm -rf -- "${RUNNER_TEMP}/gosx-cubic-proof"
`
	adapterProofRun = `set -eu
if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
  echo "unsafe RUNNER_TEMP" >&2
  exit 2
fi
artifact_dir="${RUNNER_TEMP}/gosx-adapter-proof"
rm -rf -- "$artifact_dir"
mkdir -p "$artifact_dir"
proof_status=0
trap 'if [ "$proof_status" -eq 0 ]; then rm -rf -- "$artifact_dir"; fi' EXIT
set +e
node client/js/testdata/scene3d-adapter-hydrate-browser.cts "$GITHUB_WORKSPACE" "$artifact_dir"
proof_status=$?
set -e
if [ "$proof_status" -ne 0 ] && [ -f "$artifact_dir/report.json" ]; then
  cat "$artifact_dir/report.json"
fi
exit "$proof_status"
`
	adapterCleanRun = `set -eu
if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
  echo "unsafe RUNNER_TEMP" >&2
  exit 2
fi
rm -rf -- "${RUNNER_TEMP}/gosx-adapter-proof"
`
)

var changeDomains = []string{"js_client", "scene3d", "nested_mods"}

var baseAggregateNeeds = []string{
	"changes",
	"release-gate",
	// The pull request gates. The first three run on every event, drafts too;
	// commits-build and prove-fix run on everything but drafts. None may be
	// skipped.
	"static-analysis",
	"dependencies",
	"api-gate",
	"commits-build",
	"prove-fix",
	"go-tests",
	"go-tests-b",
	"go-tests-c",
	"go-desktop-fuzz",
	"go-race-tests",
	// go-race-cli runs cmd/gosx under the race detector in name shards
	// on pushes; pull requests skip it.
	"go-race-cli",
	"desktop-macos",
	"go-cli-tests",
	"go-cli-tests-b",
	"go-cli-tests-c",
	// go-runtime-without-bundles runs the runtime-output tests with the
	// committed bundles deleted (make test-without-bundles). Pushes only.
	"go-runtime-without-bundles",
	"go-nested-modules",
	"js-tests",
	"js-tests-b",
	"js-tests-scene3d",
	"js-tests-scene3d-b",
	"js-tests-scene3d-c",
	"shader-validation",
	"wire-gates",
	"wasm-tests",
	"wasm-size-gates",
	"browser-tests",
	"browser-tests-b",
	// water-webgpu-certification is opt-in on a self-hosted GPU runner and
	// only runs on main/master pushes; the aggregate assertion accepts its
	// skip only while the runner is disabled or the ref cannot run it.
	"water-webgpu-certification",
}

// cliShardJobs are the CLI test lanes in citest shard order. Each runs exactly
// one share of cmd/gosx's tests, so a lane that is missing, renamed, or pointed
// at another share silently drops tests from CI.
var cliShardJobs = []string{"go-cli-tests", "go-cli-tests-b", "go-cli-tests-c"}

// jsShardJobs are the Node suite lanes. js-tests runs the runtime-NN suites
// after its other checks, js-tests-scene3d, js-tests-scene3d-b and
// js-tests-scene3d-c run the renderer contracts in three parts split by file
// name, and js-tests-b runs the
// remaining files (NODE_TEST_GROUP in the Makefile). Each runs exactly one group, so a lane that is missing,
// renamed, or pointed at another group silently drops JavaScript tests from
// CI. All run on draft pull requests that change their domain. timeout pins
// each lane's timeout-minutes; every suite lane has 10, and the
// scene3d split exists so that each part stays well under that. shader-validation
// reruns the files that need a shader validator, with the validators installed.
var jsShardJobs = []struct {
	name, step, run, timeout, domain string
	sharded                          bool
}{
	{"js-tests", "JavaScript runtime contract tests", "make test-js NODE_TEST_GROUP=runtime", "10", "js_client", false},
	{"js-tests-b", "JavaScript runtime contract tests (other suites)", "make test-js-node NODE_TEST_GROUP=other", "10", "js_client", false},
	{"js-tests-scene3d", "Scene3D renderer contract tests", "make test-js-node NODE_TEST_GROUP=scene3d", "10", "scene3d", true},
	{"js-tests-scene3d-b", "Scene3D renderer contract tests (second third)", "make test-js-node NODE_TEST_GROUP=scene3d-b", "10", "scene3d", true},
	{"js-tests-scene3d-c", "Scene3D renderer contract tests (last third)", "make test-js-node NODE_TEST_GROUP=scene3d-c", "10", "scene3d", true},
	{"shader-validation", "Validate shaders with naga and glslangValidator", "make test-shaders", "15", "scene3d", false},
}

// browserShardJob runs every e2e browser shard but the first, which the governed
// browser-tests job owns with the perf and media steps. Both run on pushes and
// manual dispatches only. browserShards must equal the shard count of
// browserLayout in internal/citest; a test there compares the matrix with it.
const (
	browserShardJob = "browser-tests-b"
	browserShards   = 10
	matrixShard     = "${{ matrix.shard }}"
)

// Validate checks a complete GitHub Actions workflow document.
func Validate(source []byte) error {
	root, err := decode(source)
	if err != nil {
		return err
	}
	if err := validateNodeShape(root, "workflow"); err != nil {
		return err
	}

	workflow, err := mapping(root, "workflow")
	if err != nil {
		return err
	}
	for _, inherited := range []string{"defaults", "env"} {
		if _, ok := workflow[inherited]; ok {
			return fmt.Errorf("workflow: forbidden inherited execution field %q", inherited)
		}
	}
	jobsNode, ok := workflow["jobs"]
	if !ok {
		return errors.New("workflow: missing jobs mapping")
	}
	jobs, err := mapping(jobsNode, "workflow.jobs")
	if err != nil {
		return err
	}
	goTestsJob, ok := jobs[goTestsJobName]
	if !ok {
		return errors.New("workflow.jobs: go-tests job is missing")
	}
	if err := validateGoTestsTimeout(goTestsJob); err != nil {
		return err
	}

	for index, name := range cliShardJobs {
		job, ok := jobs[name]
		if !ok {
			return fmt.Errorf("workflow.jobs: %s job is missing", name)
		}
		if err := validateCLIShardJob(job, name, index); err != nil {
			return err
		}
	}

	for _, shard := range jsShardJobs {
		job, ok := jobs[shard.name]
		if !ok {
			return fmt.Errorf("workflow.jobs: %s job is missing", shard.name)
		}
		if err := validateJSShardJob(job, shard.name, shard.step, shard.run, shard.timeout, shard.domain, shard.sharded); err != nil {
			return err
		}
	}

	browserJob, ok := jobs[browserJobName]
	if !ok {
		return errors.New("workflow.jobs: browser-tests job is missing")
	}
	if err := validateBrowserJob(browserJob); err != nil {
		return err
	}
	wireJob, ok := jobs[wireJobName]
	if !ok {
		return errors.New("workflow.jobs: wire-gates job is missing")
	}
	if err := validateMemoryBrowser(wireJob); err != nil {
		return err
	}
	shardJob, ok := jobs[browserShardJob]
	if !ok {
		return fmt.Errorf("workflow.jobs: %s job is missing", browserShardJob)
	}
	if err := validateBrowserShardJob(shardJob, browserShardJob); err != nil {
		return err
	}

	_, hasStableJob := jobs[stableJobName]
	if hasStableJob {
		if err := validateStableJob(jobs[stableJobName]); err != nil {
			return err
		}
	}
	adapterJob, hasAdapterJob := jobs[adapterJobName]
	if !hasAdapterJob {
		return errors.New("workflow.jobs: scene3d-v1-adapter-proof job is missing")
	}
	if err := validateAdapterJob(adapterJob); err != nil {
		return err
	}

	testJob, ok := jobs[testJobName]
	if !ok {
		return errors.New("workflow.jobs: aggregate test job is missing")
	}
	if err := validateAggregateJob(testJob, hasStableJob); err != nil {
		return err
	}
	return nil
}

func validateGoTestsTimeout(node *yaml.Node) error {
	const label = "go-tests job"
	job, err := mapping(node, label)
	if err != nil {
		return err
	}
	timeout, ok := job["timeout-minutes"]
	if !ok {
		return fmt.Errorf("%s: missing field %q", label, "timeout-minutes")
	}
	return exactInt(timeout, label+".timeout-minutes", "15")
}

func decode(source []byte) (*yaml.Node, error) {
	decoder := yaml.NewDecoder(bytes.NewReader(source))
	var document yaml.Node
	if err := decoder.Decode(&document); err != nil {
		return nil, fmt.Errorf("parse workflow YAML: %w", err)
	}
	if document.Kind != yaml.DocumentNode || len(document.Content) != 1 {
		return nil, errors.New("workflow: expected one YAML document")
	}
	var extra yaml.Node
	if err := decoder.Decode(&extra); err != io.EOF {
		if err != nil {
			return nil, fmt.Errorf("parse trailing workflow YAML: %w", err)
		}
		return nil, errors.New("workflow: multiple YAML documents are not allowed")
	}
	return document.Content[0], nil
}

func validateNodeShape(node *yaml.Node, path string) error {
	switch node.Kind {
	case yaml.AliasNode:
		return fmt.Errorf("%s: YAML aliases are not allowed in the governed workflow", path)
	case yaml.MappingNode:
		if len(node.Content)%2 != 0 {
			return fmt.Errorf("%s: malformed mapping", path)
		}
		seen := make(map[string]struct{}, len(node.Content)/2)
		for i := 0; i < len(node.Content); i += 2 {
			key := node.Content[i]
			value := node.Content[i+1]
			if key.Kind != yaml.ScalarNode || key.Tag != "!!str" {
				return fmt.Errorf("%s: mapping key must be a string", path)
			}
			if key.Value == "<<" {
				return fmt.Errorf("%s: YAML merge keys are not allowed", path)
			}
			if _, ok := seen[key.Value]; ok {
				return fmt.Errorf("%s: duplicate mapping key %q", path, key.Value)
			}
			seen[key.Value] = struct{}{}
			if err := validateNodeShape(value, path+"."+key.Value); err != nil {
				return err
			}
		}
	case yaml.SequenceNode:
		for i, child := range node.Content {
			if err := validateNodeShape(child, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateBrowserJob(node *yaml.Node) error {
	const label = "browser-tests job"
	job, err := exactMapping(node, label, "if", "runs-on", "timeout-minutes", "steps")
	if err != nil {
		return err
	}
	if err := exactString(job["if"], label+".if", pushOnlyIf); err != nil {
		return err
	}
	if err := exactString(job["runs-on"], label+".runs-on", "ubuntu-latest"); err != nil {
		return err
	}
	if err := exactInt(job["timeout-minutes"], label+".timeout-minutes", "45"); err != nil {
		return err
	}

	if err := validateExactStepRoster(job["steps"], label+".steps", browserStepContracts()); err != nil {
		return err
	}
	return validateBrowserIsolation(node)
}

type stepContract struct {
	name     string
	label    string
	validate func(*yaml.Node) error
}

func docsContract(shard string) stepContract {
	return stepContract{docsName, "browser docs E2E gate", func(node *yaml.Node) error {
		return validateDocs(node, shard)
	}}
}

func docsUploadContract(shard string) stepContract {
	return stepContract{docsUploadName, "browser behavior evidence upload", func(node *yaml.Node) error {
		return validateDocsUpload(node, shard)
	}}
}

// validateBrowserShardJob pins the matrix lane. Its shards run only their share
// of the e2e suite, on the floating browser, so they carry no pinned-browser or
// perf step. The draft gate and the timeout match browser-tests: a skipped,
// missing or shortened shard would drop tests unnoticed.
func validateBrowserShardJob(node *yaml.Node, name string) error {
	label := name + " job"
	job, err := exactMapping(node, label, "if", "runs-on", "timeout-minutes", "strategy", "steps")
	if err != nil {
		return err
	}
	if err := validateShardMatrix(job["strategy"], label+".strategy", 1, browserShards-1); err != nil {
		return err
	}
	if err := exactString(job["if"], label+".if", pushOnlyIf); err != nil {
		return err
	}
	if err := exactString(job["runs-on"], label+".runs-on", "ubuntu-latest"); err != nil {
		return err
	}
	if err := exactInt(job["timeout-minutes"], label+".timeout-minutes", "45"); err != nil {
		return err
	}
	contracts := []stepContract{
		{checkoutName, name + " checkout", validateCheckout},
		{goSetupName, name + " Go setup", validateGoSetup},
		{latestSetupName, name + " browser setup", validateLatestSetup},
		{tinyGoName, name + " TinyGo install", validateTinyGo},
		docsContract(matrixShard),
		docsUploadContract(matrixShard),
	}
	if err := validateExactStepRoster(job["steps"], label+".steps", contracts); err != nil {
		return err
	}
	if got := countContainingScalar(node, pinnedChromePath) + countContainingScalar(node, pinnedVersion) + countExactScalar(node, pinnedSnapshot); got != 0 {
		return fmt.Errorf("%s: pinned perf browser is referenced %d times, want 0", label, got)
	}
	if got := countContainingScalar(node, latestChromePath); got != 1 {
		return fmt.Errorf("%s: latest browser path is referenced %d times, want 1", label, got)
	}
	return nil
}

// validateShardMatrix requires a matrix of the shards first to last and nothing
// else, so that no shard is left out and one that fails does not stop the others.
func validateShardMatrix(node *yaml.Node, label string, first, last int) error {
	strategy, err := exactMapping(node, label, "fail-fast", "matrix")
	if err != nil {
		return err
	}
	if err := exactBool(strategy["fail-fast"], label+".fail-fast", false); err != nil {
		return err
	}
	matrix, err := exactMapping(strategy["matrix"], label+".matrix", "shard")
	if err != nil {
		return err
	}
	shards := matrix["shard"]
	if shards.Kind != yaml.SequenceNode || len(shards.Content) != last-first+1 {
		return fmt.Errorf("%s.matrix.shard: want the shards %d to %d", label, first, last)
	}
	for i, shard := range shards.Content {
		if err := exactInt(shard, fmt.Sprintf("%s.matrix.shard[%d]", label, i), strconv.Itoa(first+i)); err != nil {
			return err
		}
	}
	return nil
}

// validateCLIShardJob pins the draft gate and the shard number of a CLI lane.
// Together with the three-way citest partition, running lanes 0, 1 and 2 once
// each is what makes the CLI suite complete.
func validateCLIShardJob(node *yaml.Node, name string, shard int) error {
	label := name + " job"
	job, err := mapping(node, label)
	if err != nil {
		return err
	}
	ifNode, ok := job["if"]
	if !ok {
		return fmt.Errorf("%s: missing field \"if\"", label)
	}
	if err := exactString(ifNode, label+".if", pushOnlyIf); err != nil {
		return err
	}
	stepsNode, ok := job["steps"]
	if !ok {
		return fmt.Errorf("%s: missing field \"steps\"", label)
	}
	steps, err := namedSteps(stepsNode, label+".steps")
	if err != nil {
		return err
	}
	step, err := requiredStep(steps, cliShardStepName, label+" shard step")
	if err != nil {
		return err
	}
	fields, err := exactMapping(step.node, label+" shard step", "name", "run")
	if err != nil {
		return err
	}
	return exactString(fields["run"], label+" shard step.run", fmt.Sprintf("make test-cli CLI_SHARD=%d", shard))
}

func validateJSShardJob(node *yaml.Node, name, stepName, run, timeoutMinutes, domain string, sharded bool) error {
	label := name + " job"
	job, err := mapping(node, label)
	if err != nil {
		return err
	}
	if err := validateChangedLane(job, label, domain, false); err != nil {
		return err
	}
	timeout, ok := job["timeout-minutes"]
	if !ok {
		return fmt.Errorf("%s: missing field \"timeout-minutes\"", label)
	}
	if err := exactInt(timeout, label+".timeout-minutes", timeoutMinutes); err != nil {
		return err
	}
	stepsNode, ok := job["steps"]
	if !ok {
		return fmt.Errorf("%s: missing field \"steps\"", label)
	}
	steps, err := namedSteps(stepsNode, label+".steps")
	if err != nil {
		return err
	}
	step, err := requiredStep(steps, stepName, label+" shard step")
	if err != nil {
		return err
	}
	var fields map[string]*yaml.Node
	if sharded {
		fields, err = exactMapping(step.node, label+" shard step", "name", "env", "run")
		if err != nil {
			return err
		}
		if err := exactStringMap(fields["env"], label+" shard step.env", map[string]string{
			"NODE_TEST_SHARD": "${{ matrix.shard }}/2",
		}); err != nil {
			return err
		}
	} else {
		fields, err = exactMapping(step.node, label+" shard step", "name", "run")
		if err != nil {
			return err
		}
	}
	return exactString(fields["run"], label+" shard step.run", run)
}

func browserStepContracts() []stepContract {
	return []stepContract{
		{checkoutName, "browser checkout", validateCheckout},
		{goSetupName, "browser Go setup", validateGoSetup},
		{latestSetupName, "latest browser setup", validateLatestSetup},
		{encoderName, "WebAssembly encoder browser validation", validateEncoder},
		{tinyGoName, "browser TinyGo install", validateTinyGo},
		docsContract("0"),
		docsUploadContract("0"),
		{ouroborosName, "Ouroboros browser smoke", validateOuroboros},
		{driverName, "perf driver browser tests", validateDriver},
		{pinnedSetupName, "pinned perf browser setup", validatePinnedSetup},
		{identityName, "pinned perf browser identity", validateIdentity},
		{budgetName, "perf budget gate", validateBudget},
		{uploadName, "perf failure diagnostic upload", validateUpload},
	}
}

func stableStepContracts() []stepContract {
	return []stepContract{
		{checkoutName, "stable Scene3D renderer proof checkout", validateCheckout},
		{stableGoName, "stable Scene3D renderer proof Go setup", validateStableGoSetup},
		{stableSetupName, "stable Scene3D renderer proof setup", validateStableSetup},
		{stableNodeName, "stable Scene3D renderer proof Node setup", validateStableNode},
		{stableProofName, "stable Scene3D renderer proof", validateStableProof},
		{stableDesktopName, "stable Scene3D desktop browser proof", validateStableDesktopProof},
		{stableUploadName, "stable Scene3D diagnostic upload", validateStableUpload},
		{stableCleanName, "stable Scene3D artifact cleanup", validateStableCleanup},
	}
}

func adapterStepContracts() []stepContract {
	return []stepContract{
		{checkoutName, "Scene3D adapter proof checkout", validateCheckout},
		{goSetupName, "Scene3D adapter proof Go setup", validateGoSetup},
		{adapterSetupName, "Scene3D adapter proof browser setup", validateAdapterSetup},
		{stableNodeName, "Scene3D adapter proof Node setup", validateStableNode},
		{adapterProofName, "Scene3D adapter proof", validateAdapterProof},
		{adapterUploadName, "Scene3D adapter diagnostic upload", validateAdapterUpload},
		{adapterCleanName, "Scene3D adapter artifact cleanup", validateAdapterCleanup},
	}
}

func validateExactStepRoster(node *yaml.Node, label string, contracts []stepContract) error {
	// The roster is closed, not merely ordered. An otherwise valid extra run
	// step can persist BASH_ENV through GITHUB_ENV and turn later sh/make gates
	// into successful no-ops even when every named gate is textually exact.
	steps, err := namedSteps(node, label)
	if err != nil {
		return err
	}
	if len(steps) != len(contracts) {
		return fmt.Errorf("%s: got %d steps, want exact governed roster of %d", label, len(steps), len(contracts))
	}
	for index, contract := range contracts {
		step, err := requiredStep(steps, contract.name, contract.label)
		if err != nil {
			return err
		}
		if step.index != index {
			return fmt.Errorf("%s: step %q is at index %d, want exact governed index %d", label, contract.name, step.index, index)
		}
		if err := contract.validate(step.node); err != nil {
			return err
		}
	}
	return nil
}

func validateBrowserIsolation(node *yaml.Node) error {
	if got := countExactScalar(node, pinnedSnapshot); got != 1 {
		return fmt.Errorf("browser-tests job: numeric snapshot occurs %d times, want 1", got)
	}
	if got := countContainingScalar(node, productVersion); got != 0 {
		return fmt.Errorf("browser-tests job: product version occurs %d times, want 0", got)
	}
	if got := countContainingScalar(node, pinnedChromePath); got != 2 {
		return fmt.Errorf("browser-tests job: pinned browser path is referenced %d times, want 2", got)
	}
	if got := countContainingScalar(node, pinnedVersion); got != 1 {
		return fmt.Errorf("browser-tests job: pinned browser version is referenced %d times, want 1", got)
	}
	if got := countContainingScalar(node, latestChromePath); got != 3 {
		return fmt.Errorf("browser-tests job: latest browser path is referenced %d times, want 3", got)
	}
	return nil
}

func validateCheckout(node *yaml.Node) error {
	const label = "repository checkout"
	// No with map is intentional: the event's current revision must be checked
	// out, never an attacker-selected ref or path shared with another checkout.
	step, err := exactMapping(node, label, "name", "uses")
	if err != nil {
		return err
	}
	return exactStrings(step, label, map[string]string{
		"name": checkoutName,
		"uses": "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
	})
}

func validateGoSetup(node *yaml.Node) error {
	return validateGoSetupNamed(node, "browser Go setup", goSetupName)
}

// validateStableGoSetup pins the stable proof job's Go step, which compiles
// the runtime under test. Its fields match the browser Go setup exactly.
func validateStableGoSetup(node *yaml.Node) error {
	return validateGoSetupNamed(node, "stable Scene3D renderer proof Go setup", stableGoName)
}

func validateGoSetupNamed(node *yaml.Node, label, name string) error {
	step, err := exactMapping(node, label, "name", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": name,
		"uses": "actions/setup-go@924ae3a1cded613372ab5595356fb5720e22ba16",
	}); err != nil {
		return err
	}
	with, err := exactMapping(step["with"], label+".with", "go-version-file", "cache")
	if err != nil {
		return err
	}
	if err := exactString(with["go-version-file"], label+".with.go-version-file", "go.mod"); err != nil {
		return err
	}
	return exactBool(with["cache"], label+".with.cache", true)
}

func validateTinyGo(node *yaml.Node) error {
	const label = "browser TinyGo install"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": tinyGoName,
		"run":  "scripts/install-ci-tinygo.sh",
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"TINYGO_VERSION": "0.41.1",
	})
}

func validateDocs(node *yaml.Node, shard string) error {
	const label = "browser docs E2E gate"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": docsName,
		"run":  "make test-e2e E2E_SHARD=" + shard,
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"GOSX_E2E_CHROME":    latestChromePath,
		"GOSX_E2E_PROOF_DIR": docsProofDir,
		// A browser that fails to start must fail the job, not skip its tests.
		"GOSX_REQUIRE_CHROME": "1",
	})
}

func validateDocsUpload(node *yaml.Node, shard string) error {
	const label = "browser behavior evidence upload"
	step, err := exactMapping(node, label, "name", "if", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": docsUploadName,
		"if":   "always()",
		"uses": "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
	}); err != nil {
		return err
	}
	with, err := exactMapping(step["with"], label+".with", "name", "path", "if-no-files-found", "retention-days")
	if err != nil {
		return err
	}
	if err := exactStrings(with, label+".with", map[string]string{
		"name":              "gosx-browser-proof-${{ github.run_id }}-${{ github.run_attempt }}-" + shard,
		"path":              docsProofDir,
		"if-no-files-found": "ignore",
	}); err != nil {
		return err
	}
	return exactInt(with["retention-days"], label+".with.retention-days", "14")
}

func validateEncoder(node *yaml.Node) error {
	const label = "WebAssembly encoder browser validation"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": encoderName,
		"run":  encoderRun,
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"GOSX_CHROME_BIN": latestChromePath,
	})
}

func validateOuroboros(node *yaml.Node) error {
	const label = "Ouroboros browser smoke"
	step, err := exactMapping(node, label, "name", "run")
	if err != nil {
		return err
	}
	return exactStrings(step, label, map[string]string{
		"name": ouroborosName,
		"run":  ouroborosRun,
	})
}

func validateLatestSetup(node *yaml.Node) error {
	const label = "latest browser setup"
	// No with map is intentional: setup-chrome v1's default is the floating
	// latest snapshot used by compatibility and perf-driver coverage.
	step, err := exactMapping(node, label, "name", "id", "uses")
	if err != nil {
		return err
	}
	return exactStrings(step, label, map[string]string{
		"name": latestSetupName,
		"id":   "chrome",
		"uses": "browser-actions/setup-chrome@c785b87e244131f27c9f19c1a33e2ead956ab7ce",
	})
}

func validateDriver(node *yaml.Node) error {
	const label = "perf driver browser tests"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": driverName,
		"run":  "make test-perf-browser",
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"CHROME_PATH":            latestChromePath,
		"GOSX_CHROME_NO_SANDBOX": "1",
	})
}

func validatePinnedSetup(node *yaml.Node) error {
	return validateChromiumSetup(node, "perf", pinnedSetupName)
}

func validateChromiumSetup(node *yaml.Node, lane, name string) error {
	label := "pinned " + lane + " browser setup"
	step, err := exactMapping(node, label, "name", "id", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": name,
		"id":   lane + "-chrome",
		"uses": "browser-actions/setup-chrome@48ad923757ca74d66703209fe939badbdf80f2f4",
	}); err != nil {
		return err
	}
	return exactStringMap(step["with"], label+".with", map[string]string{
		"chrome-version": pinnedSnapshot,
	})
}

func validateIdentity(node *yaml.Node) error {
	return validateChromiumIdentity(node, "perf", identityName, "build/perf-browser-identity.txt")
}

func validateChromiumIdentity(node *yaml.Node, lane, name, receipt string) error {
	label := "pinned " + lane + " browser identity"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": name,
		"run":  fmt.Sprintf(identityRun, receipt),
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"PERF_CHROME_PATH":    "${{ steps." + lane + "-chrome.outputs.chrome-path }}",
		"PERF_CHROME_VERSION": "${{ steps." + lane + "-chrome.outputs.chrome-version }}",
	})
}

// Memory and transfer measurements share a Chromium snapshot. Check both
// the action's configuration and the executable that the memory probe uses.
func validateMemoryBrowser(node *yaml.Node) error {
	const (
		label              = "wire-gates job"
		memorySetupName    = "Install pinned Chromium for memory measurements"
		memoryIdentityName = "Verify pinned memory browser identity"
		memoryGateName     = "Check repeated mounts against page memory limits"
	)
	job, err := exactMapping(node, label, "if", "runs-on", "timeout-minutes", "steps")
	if err != nil {
		return err
	}
	if err := exactString(job["if"], label+".if", pushOnlyIf); err != nil {
		return err
	}
	steps, err := namedSteps(job["steps"], label+".steps")
	if err != nil {
		return err
	}
	setup, err := requiredStep(steps, memorySetupName, "pinned memory browser setup")
	if err != nil {
		return err
	}
	if err := validateChromiumSetup(setup.node, "memory", memorySetupName); err != nil {
		return err
	}
	identity, err := requiredStep(steps, memoryIdentityName, "pinned memory browser identity")
	if err != nil {
		return err
	}
	if err := validateChromiumIdentity(identity.node, "memory", memoryIdentityName, "build/wire-gate/memory-browser-identity.txt"); err != nil {
		return err
	}
	const gateLabel = "memory budget gate"
	gate, err := requiredStep(steps, memoryGateName, gateLabel)
	if err != nil {
		return err
	}
	if identity.index != setup.index+1 || gate.index != identity.index+1 {
		return errors.New("memory browser setup, identity and gate must be consecutive")
	}
	fields, err := exactMapping(gate.node, gateLabel, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactString(fields["run"], gateLabel+".run", "node perf/memory/run.mts --software --output build/wire-gate/memory.json"); err != nil {
		return err
	}
	return exactStringMap(fields["env"], gateLabel+".env", map[string]string{
		"GOSX_CHROME_BIN":      "${{ steps.memory-chrome.outputs.chrome-path }}",
		"GOSX_PLAYWRIGHT_CORE": "${{ github.workspace }}/client/runtime/node_modules/playwright-core",
	})
}

func validateBudget(node *yaml.Node) error {
	const label = "perf budget gate"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": budgetName,
		"run":  "make perf-budget-ci",
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"CHROME_PATH": pinnedChromePath,
	})
}

func validateUpload(node *yaml.Node) error {
	const label = "perf failure diagnostic upload"
	step, err := exactMapping(node, label, "name", "if", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": uploadName,
		"if":   "failure()",
		"uses": "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
	}); err != nil {
		return err
	}
	with, err := exactMapping(step["with"], label+".with", "name", "path", "if-no-files-found", "retention-days")
	if err != nil {
		return err
	}
	if err := exactStrings(with, label+".with", map[string]string{
		"name":              "perf-budget-diagnostics-${{ github.run_id }}-${{ github.run_attempt }}",
		"path":              failureArtifactPaths,
		"if-no-files-found": "ignore",
	}); err != nil {
		return err
	}
	return exactInt(with["retention-days"], label+".with.retention-days", "7")
}

func validateStableSetup(node *yaml.Node) error {
	const label = "stable Scene3D renderer proof setup"
	step, err := exactMapping(node, label, "name", "id", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": stableSetupName,
		"id":   "chrome",
		"uses": "browser-actions/setup-chrome@48ad923757ca74d66703209fe939badbdf80f2f4",
	}); err != nil {
		return err
	}
	return exactStringMap(step["with"], label+".with", map[string]string{
		"chrome-version": "stable",
	})
}

func validateStableNode(node *yaml.Node) error {
	const label = "stable Scene3D renderer proof Node setup"
	step, err := exactMapping(node, label, "name", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": stableNodeName,
		"uses": "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
	}); err != nil {
		return err
	}
	return exactStringMap(step["with"], label+".with", map[string]string{
		"node-version": "22.23.4",
	})
}

func validateStableProof(node *yaml.Node) error {
	const label = "stable Scene3D renderer proof"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": stableProofName,
		"run":  stableProofRun,
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"GOSX_CHROME_BIN":                  latestChromePath,
		"GOSX_EXPECTED_CHROME_VERSION":     "${{ steps.chrome.outputs.chrome-version }}",
		"GOSX_SCENE3D_CUBIC_WEBGPU_TARGET": "private-texture",
	})
}

func validateStableDesktopProof(node *yaml.Node) error {
	const label = "stable Scene3D desktop browser proof"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": stableDesktopName,
		"run":  stableDesktopRun,
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"GOSX_CHROME_BIN":              latestChromePath,
		"GOSX_EXPECTED_CHROME_VERSION": "${{ steps.chrome.outputs.chrome-version }}",
	})
}

func validateStableUpload(node *yaml.Node) error {
	const label = "stable Scene3D diagnostic upload"
	step, err := exactMapping(node, label, "name", "if", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": stableUploadName,
		"if":   "${{ failure() }}",
		"uses": "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
	}); err != nil {
		return err
	}
	with, err := exactMapping(step["with"], label+".with", "name", "path", "if-no-files-found", "retention-days")
	if err != nil {
		return err
	}
	if err := exactStrings(with, label+".with", map[string]string{
		"name":              "scene3d-v1-cubic-proof-${{ github.run_id }}-${{ github.run_attempt }}",
		"path":              "${{ runner.temp }}/gosx-cubic-proof",
		"if-no-files-found": "ignore",
	}); err != nil {
		return err
	}
	return exactInt(with["retention-days"], label+".with.retention-days", "7")
}

func validateStableCleanup(node *yaml.Node) error {
	const label = "stable Scene3D artifact cleanup"
	step, err := exactMapping(node, label, "name", "if", "run")
	if err != nil {
		return err
	}
	return exactStrings(step, label, map[string]string{
		"name": stableCleanName,
		"if":   "${{ always() }}",
		"run":  stableCleanRun,
	})
}

func validateStableJob(node *yaml.Node) error {
	const label = "stable Scene3D renderer proof job"
	job, err := exactMapping(node, label, "if", "runs-on", "timeout-minutes", "steps")
	if err != nil {
		return err
	}
	if err := exactString(job["if"], label+".if", pushOnlyIf); err != nil {
		return err
	}
	if err := exactString(job["runs-on"], label+".runs-on", "ubuntu-latest"); err != nil {
		return err
	}
	if err := exactInt(job["timeout-minutes"], label+".timeout-minutes", "10"); err != nil {
		return err
	}
	if err := validateExactStepRoster(job["steps"], label+".steps", stableStepContracts()); err != nil {
		return err
	}
	for _, forbidden := range []string{pinnedSnapshot, productVersion, "perf-chrome"} {
		if got := countContainingScalar(node, forbidden); got != 0 {
			return fmt.Errorf("%s: forbidden perf fixture %q occurs %d times", label, forbidden, got)
		}
	}
	return nil
}

func validateAdapterSetup(node *yaml.Node) error {
	const label = "Scene3D adapter proof browser setup"
	step, err := exactMapping(node, label, "name", "id", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": adapterSetupName,
		"id":   "chrome",
		"uses": "browser-actions/setup-chrome@48ad923757ca74d66703209fe939badbdf80f2f4",
	}); err != nil {
		return err
	}
	return exactStringMap(step["with"], label+".with", map[string]string{
		"chrome-version": "stable",
	})
}

func validateAdapterProof(node *yaml.Node) error {
	const label = "Scene3D adapter proof"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": adapterProofName,
		"run":  adapterProofRun,
	}); err != nil {
		return err
	}
	return exactStringMap(step["env"], label+".env", map[string]string{
		"GOSX_CHROME_BIN":              latestChromePath,
		"GOSX_EXPECTED_CHROME_VERSION": "${{ steps.chrome.outputs.chrome-version }}",
	})
}

func validateAdapterUpload(node *yaml.Node) error {
	const label = "Scene3D adapter diagnostic upload"
	step, err := exactMapping(node, label, "name", "if", "uses", "with")
	if err != nil {
		return err
	}
	if err := exactStrings(step, label, map[string]string{
		"name": adapterUploadName,
		"if":   "${{ failure() }}",
		"uses": "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
	}); err != nil {
		return err
	}
	with, err := exactMapping(step["with"], label+".with", "name", "path", "if-no-files-found", "retention-days")
	if err != nil {
		return err
	}
	if err := exactStrings(with, label+".with", map[string]string{
		"name":              "scene3d-v1-adapter-proof-${{ github.run_id }}-${{ github.run_attempt }}",
		"path":              "${{ runner.temp }}/gosx-adapter-proof",
		"if-no-files-found": "ignore",
	}); err != nil {
		return err
	}
	return exactInt(with["retention-days"], label+".with.retention-days", "7")
}

func validateAdapterCleanup(node *yaml.Node) error {
	const label = "Scene3D adapter artifact cleanup"
	step, err := exactMapping(node, label, "name", "if", "run")
	if err != nil {
		return err
	}
	return exactStrings(step, label, map[string]string{
		"name": adapterCleanName,
		"if":   "${{ always() }}",
		"run":  adapterCleanRun,
	})
}

func validateAdapterJob(node *yaml.Node) error {
	const label = "Scene3D adapter proof job"
	job, err := exactMapping(node, label, "if", "runs-on", "timeout-minutes", "steps")
	if err != nil {
		return err
	}
	if err := exactString(job["if"], label+".if", pushOnlyIf); err != nil {
		return err
	}
	if err := exactString(job["runs-on"], label+".runs-on", "ubuntu-latest"); err != nil {
		return err
	}
	if err := exactInt(job["timeout-minutes"], label+".timeout-minutes", "12"); err != nil {
		return err
	}
	if err := validateExactStepRoster(job["steps"], label+".steps", adapterStepContracts()); err != nil {
		return err
	}
	for _, forbidden := range []string{pinnedSnapshot, productVersion, "perf-chrome"} {
		if got := countContainingScalar(node, forbidden); got != 0 {
			return fmt.Errorf("%s: forbidden perf fixture %q occurs %d times", label, forbidden, got)
		}
	}
	return nil
}

func changedLaneIf(domain string, skipDrafts bool) string {
	condition := "needs.changes.outputs." + domain + " == 'true'"
	if skipDrafts {
		condition = "(!github.event.pull_request.draft && " + condition + ")"
	}
	return "${{ !cancelled() && (github.event_name != 'pull_request' || " + condition + ") }}"
}

func validateChangedLane(job map[string]*yaml.Node, label, domain string, skipDrafts bool) error {
	return exactStrings(job, label, map[string]string{
		"needs": "changes",
		"if":    changedLaneIf(domain, skipDrafts),
	})
}

func validateAggregateJob(node *yaml.Node, hasStableJob bool) error {
	const label = "aggregate test job"
	job, err := exactMapping(node, label, "if", "runs-on", "needs", "timeout-minutes", "steps")
	if err != nil {
		return err
	}
	if err := exactString(job["if"], label+".if", "${{ always() }}"); err != nil {
		return err
	}
	if err := exactString(job["runs-on"], label+".runs-on", "ubuntu-latest"); err != nil {
		return err
	}
	if err := exactInt(job["timeout-minutes"], label+".timeout-minutes", "5"); err != nil {
		return err
	}
	needsNode := job["needs"]
	if needsNode.Kind != yaml.SequenceNode {
		return fmt.Errorf("%s.needs: expected sequence", label)
	}
	want := aggregateNeeds(hasStableJob)
	got := make([]string, 0, len(needsNode.Content))
	seen := make(map[string]struct{}, len(needsNode.Content))
	for i, need := range needsNode.Content {
		if need.Kind != yaml.ScalarNode || need.Tag != "!!str" {
			return fmt.Errorf("%s.needs[%d]: expected string", label, i)
		}
		if _, ok := seen[need.Value]; ok {
			return fmt.Errorf("%s.needs: duplicate job %q", label, need.Value)
		}
		seen[need.Value] = struct{}{}
		got = append(got, need.Value)
	}
	if !slices.Equal(got, want) {
		return fmt.Errorf("%s.needs: got %v, want exact governed order %v", label, got, want)
	}
	contract := stepContract{
		name:  aggregateStepName,
		label: "aggregate dependency assertion",
		validate: func(step *yaml.Node) error {
			return validateAggregateStep(step, want)
		},
	}
	return validateExactStepRoster(job["steps"], label+".steps", []stepContract{contract})
}

func validateAggregateStep(node *yaml.Node, needs []string) error {
	const label = "aggregate dependency assertion"
	step, err := exactMapping(node, label, "name", "env", "run")
	if err != nil {
		return err
	}
	if err := exactString(step["name"], label+".name", aggregateStepName); err != nil {
		return err
	}
	expectedEnv := map[string]string{
		"EVENT_NAME":                  "${{ github.event_name }}",
		draftEnvName:                  draftEnvBinding,
		"WATER_WEBGPU_RUNNER_ENABLED": "${{ vars.WATER_WEBGPU_RUNNER != '' }}",
		"REF":                         "${{ github.ref }}",
	}
	for _, domain := range changeDomains {
		expectedEnv[strings.ToUpper(domain)] = fmt.Sprintf("${{ needs.changes.outputs.%s }}", domain)
	}
	for _, need := range needs {
		expectedEnv[aggregateResultEnv(need)] = fmt.Sprintf("${{ needs.%s.result }}", need)
	}
	if err := exactStringMap(step["env"], label+".env", expectedEnv); err != nil {
		return err
	}
	return exactString(step["run"], label+".run", aggregateRun(needs))
}

func aggregateNeeds(hasStableJob bool) []string {
	needs := slices.Clone(baseAggregateNeeds)
	if hasStableJob {
		// A workflow that includes the stable proof must also aggregate it.
		needs = slices.Insert(needs, slices.Index(needs, browserJobName), stableJobName)
	}
	needs = slices.Insert(needs, slices.Index(needs, browserJobName), adapterJobName)
	return needs
}

func aggregateResultEnv(need string) string {
	return strings.ToUpper(strings.ReplaceAll(need, "-", "_")) + "_RESULT"
}

func aggregateRun(needs []string) string {
	var run strings.Builder
	run.WriteString(`set -eu
if [ "$DRAFT_PULL_REQUEST" = true ]; then
  echo "::error title=Draft pull request::Mark the PR ready for review to run all applicable CI jobs."
  exit 1
fi

# Only an explicitly disabled domain permits a PR skip.
for result in \
`)
	for index, need := range needs {
		suffix := " \\\n"
		if index == len(needs)-1 {
			suffix = "\n"
		}
		fmt.Fprintf(&run, "  \"%s=$%s\"%s", need, aggregateResultEnv(need), suffix)
	}
	run.WriteString(`do
  case "$result" in
    *=success) continue ;;
    *=skipped)
      if [ "$EVENT_NAME" = pull_request ]; then
        case "${result%=*}" in
          js-tests|js-tests-b) [ "$JS_CLIENT" = false ] && continue ;;
          js-tests-scene3d|js-tests-scene3d-b|js-tests-scene3d-c|shader-validation) [ "$SCENE3D" = false ] && continue ;;
          go-nested-modules) [ "$NESTED_MODS" = false ] && continue ;;
          go-desktop-fuzz|desktop-macos|go-race-tests|go-race-cli|go-cli-tests|go-cli-tests-b|go-cli-tests-c|go-runtime-without-bundles|wasm-tests|wasm-size-gates|wire-gates|scene3d-v1-browser-renderer-proof|scene3d-v1-adapter-proof|browser-tests|browser-tests-b|water-webgpu-certification) continue ;;
        esac
      fi
      if [ "${result%=*}" = water-webgpu-certification ]; then
        # Trusted-refs-only job: a skip is fine when the runner is
        # disabled or this ref/event cannot run it.
        if [ "$WATER_WEBGPU_RUNNER_ENABLED" != true ]; then continue; fi
        case "$REF" in
          refs/heads/main|refs/heads/master) ;;
          *) continue ;;
        esac
      fi
      ;;
  esac
  echo "required test job did not succeed: $result" >&2
  exit 1
done
echo "All required test jobs passed."
`)
	return run.String()
}

type namedStep struct {
	node  *yaml.Node
	index int
}

func namedSteps(node *yaml.Node, label string) (map[string]namedStep, error) {
	if node.Kind != yaml.SequenceNode {
		return nil, fmt.Errorf("%s: expected sequence", label)
	}
	steps := make(map[string]namedStep, len(node.Content))
	for i, item := range node.Content {
		step, err := mapping(item, fmt.Sprintf("%s[%d]", label, i))
		if err != nil {
			return nil, err
		}
		nameNode, ok := step["name"]
		if !ok {
			return nil, fmt.Errorf("%s[%d]: every step must have a name", label, i)
		}
		if nameNode.Kind != yaml.ScalarNode || nameNode.Tag != "!!str" || nameNode.Value == "" {
			return nil, fmt.Errorf("%s[%d].name: expected non-empty string", label, i)
		}
		if _, ok := steps[nameNode.Value]; ok {
			return nil, fmt.Errorf("%s: duplicate step name %q", label, nameNode.Value)
		}
		steps[nameNode.Value] = namedStep{node: item, index: i}
	}
	return steps, nil
}

func requiredStep(steps map[string]namedStep, name, label string) (namedStep, error) {
	step, ok := steps[name]
	if !ok {
		return namedStep{}, fmt.Errorf("%s: step is missing", label)
	}
	return step, nil
}

func mapping(node *yaml.Node, label string) (map[string]*yaml.Node, error) {
	if node.Kind != yaml.MappingNode {
		return nil, fmt.Errorf("%s: expected mapping", label)
	}
	result := make(map[string]*yaml.Node, len(node.Content)/2)
	for i := 0; i < len(node.Content); i += 2 {
		result[node.Content[i].Value] = node.Content[i+1]
	}
	return result, nil
}

func exactMapping(node *yaml.Node, label string, fields ...string) (map[string]*yaml.Node, error) {
	result, err := mapping(node, label)
	if err != nil {
		return nil, err
	}
	want := make(map[string]struct{}, len(fields))
	for _, field := range fields {
		want[field] = struct{}{}
	}
	for field := range result {
		if _, ok := want[field]; !ok {
			return nil, fmt.Errorf("%s: unexpected field %q", label, field)
		}
	}
	for _, field := range fields {
		if _, ok := result[field]; !ok {
			return nil, fmt.Errorf("%s: missing field %q", label, field)
		}
	}
	return result, nil
}

func exactStrings(fields map[string]*yaml.Node, label string, expected map[string]string) error {
	for field, want := range expected {
		node, ok := fields[field]
		if !ok {
			return fmt.Errorf("%s: missing field %q", label, field)
		}
		if err := exactString(node, label+"."+field, want); err != nil {
			return err
		}
	}
	return nil
}

func exactStringMap(node *yaml.Node, label string, expected map[string]string) error {
	fields := make([]string, 0, len(expected))
	for field := range expected {
		fields = append(fields, field)
	}
	result, err := exactMapping(node, label, fields...)
	if err != nil {
		return err
	}
	return exactStrings(result, label, expected)
}

func exactString(node *yaml.Node, label, want string) error {
	if node.Kind != yaml.ScalarNode || node.Tag != "!!str" {
		return fmt.Errorf("%s: expected string %q", label, want)
	}
	if node.Value != want {
		return fmt.Errorf("%s: got %q, want %q", label, node.Value, want)
	}
	return nil
}

func exactBool(node *yaml.Node, label string, want bool) error {
	if node.Kind != yaml.ScalarNode || node.Tag != "!!bool" {
		return fmt.Errorf("%s: expected boolean %t", label, want)
	}
	wantValue := "false"
	if want {
		wantValue = "true"
	}
	if node.Value != wantValue {
		return fmt.Errorf("%s: got %q, want %q", label, node.Value, wantValue)
	}
	return nil
}

func exactInt(node *yaml.Node, label, want string) error {
	if node.Kind != yaml.ScalarNode || node.Tag != "!!int" || node.Value != want {
		return fmt.Errorf("%s: got %q, want integer %s", label, node.Value, want)
	}
	return nil
}

func countExactScalar(node *yaml.Node, target string) int {
	count := 0
	walkScalars(node, func(value string) {
		if value == target {
			count++
		}
	})
	return count
}

func countContainingScalar(node *yaml.Node, target string) int {
	count := 0
	walkScalars(node, func(value string) {
		if strings.Contains(value, target) {
			count++
		}
	})
	return count
}

func walkScalars(node *yaml.Node, visit func(string)) {
	if node.Kind == yaml.ScalarNode {
		visit(node.Value)
	}
	for _, child := range node.Content {
		walkScalars(child, visit)
	}
}
