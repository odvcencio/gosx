// Command citest owns the package partitions used by CI.
//
// Keeping discovery here instead of in shell pipelines makes a newly added
// package fail the partition validation if it is ever omitted or included
// twice. The focused race set is also validated against the current source:
// every entry must have tests and production concurrency primitives.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

const (
	cliRelativePath                   = "cmd/gosx"
	ouroborosRaceRelativePath         = "perf/ouroboros"
	exhaustiveRacePackageTimeout      = "60m"
	ouroborosScopedRacePackageTimeout = "10m"
)

type raceTarget struct {
	relativePath string
	reason       string
}

type raceSkipTarget struct {
	testName string
	reason   string
}

// prRaceTargets covers shared framework state and the server-authoritative 3D
// path. CPU-bound codecs and vector kernels remain covered by ordinary PR tests
// and by the full race run on protected-branch pushes.
var prRaceTargets = []raceTarget{
	{"auth", "concurrent in-memory credential and observer stores"},
	{"browsertest", "Chrome startup, pipe draining, cancellation, and cleanup goroutines"},
	{"client/bridge", "cross-frame and canvas event atomics"},
	{"client/vm", "shared host, material, and render caches"},
	{"crdt", "concurrent documents and vector quantizer cache"},
	{"engine/surface", "asynchronous surface hosts and registries"},
	{"engine/surface/runtime", "runtime instance registry"},
	{"engine/surface/surfacebuild", "build event hook shared with parallel surface builds"},
	{"field", "parallel volumetric field work"},
	{"game/loop", "frame scheduling, observer admission, and concurrent stop/restart"},
	{"hub", "websocket client pumps and shared connection state"},
	{"hub/scene3d", "authoritative shared Scene3D state"},
	{"physics", "shared physics acceleration data"},
	{"render/bundle", "parallel render-bundle assembly"},
	{"route", "shared parser, source, and metadata caches"},
	{"scheduled", "scheduler and watchdog goroutines"},
	{"server", "runtime caches, streaming, and revalidation state"},
	{"signal", "concurrent subscriptions, tracking, and batching"},
	{"sim", "server-authoritative simulation loop"},
	{"telemetry", "shared worker, admission, and context-bounded shutdown ownership"},
	{"telemetry/metric", "bounded registry admission and consistent histogram snapshots"},
	{"telemetry/telemetrytest", "concurrent deterministic clock and timer ownership"},
	{"scene", "parallel scene geometry work"},
}

// ouroborosRaceSkips is intentionally an exact-name allowlist, not a file or
// prefix exclusion. These tests build source identity from the real repository,
// repeatedly parsing and Brotli-compressing the complete browser-source corpus.
// The ordinary unit lane executes every one. The scoped race lane retains all
// fixture-sized evidence tests and the package's shared-state tests.
var ouroborosRaceSkips = []raceSkipTarget{
	{"TestBuildSizeEvidenceAttributesRouteAssetsAndDedupesTotals", "recomputes the real-repository source inventory before checking route attribution"},
	{"TestBuildSizeEvidenceResolvesHashedURLsWithQuery", "recomputes the real-repository source inventory before checking hashed URL resolution"},
	{"TestBuildSizeEvidenceResolvesCapabilityRuntimeVariants", "recomputes the real-repository source inventory before checking runtime variants"},
	{"TestBuildSizeEvidenceRecordsNoncanonicalUnresolvedRefs", "recomputes the real-repository source inventory before checking unresolved refs"},
	{"TestBuildSizeEvidenceRecordsNoncanonicalUnsafeManifestPaths", "recomputes the real-repository source inventory before checking unsafe paths"},
	{"TestBuildSizeEvidenceRecordsNoncanonicalSymlinkEscapedAsset", "recomputes the real-repository source inventory before checking symlink escapes"},
	{"TestBuildSizeEvidenceRejectsInventoryOverlayMismatch", "recomputes the real-repository source inventory to construct and reject a stale receipt"},
	{"TestCompatibilityAuditReceiptAndReconciliation", "recomputes and parses the real-repository compatibility inventory"},
	{"TestRunBrowserBaselineRemoteDialErrorRedactedInArtifacts", "recomputes real-repository source identity before exercising the remote dial boundary"},
}

type listedModule struct {
	Path string
}

type listedPackage struct {
	Dir          string
	ImportPath   string
	Module       *listedModule
	GoFiles      []string
	CgoFiles     []string
	TestGoFiles  []string
	XTestGoFiles []string
}

type concurrencyEvidence struct {
	tests        int
	goStatements int
	syncImports  int
}

type racePackage struct {
	listedPackage
	target   raceTarget
	evidence concurrencyEvidence
}

type scopedRacePackage struct {
	listedPackage
	testCount int
	skips     []raceSkipTarget
}

type testPlan struct {
	modulePath    string
	all           []listedPackage
	unit          []listedPackage
	cli           []listedPackage
	race          []racePackage
	fullRace      []listedPackage
	ouroborosRace scopedRacePackage
}

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "citest: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: citest verify | unit <0|1|2> | race <0..3> | cli <0|1|2> | cli-race <0|1|2> | browser <0..9> | browser-nightly <0|1> | list <unit|cli|race|full-race> | test <unit|race|full-race|ouroboros-race>")
	}

	goBinary := os.Getenv("GOSX_CI_GO")
	if goBinary == "" {
		goBinary = "go"
	}
	switch args[0] {
	case "cli":
		return runCLIShard(args[1:], goBinary, stdout, stderr)
	case "browser":
		return runBrowserShard(args[1:], goBinary, stdout, stderr)
	case "browser-nightly":
		return runNightlyBrowserShard(args[1:], goBinary, stdout, stderr)
	case "cli-race":
		return runCLIRaceShard(args[1:], goBinary, stdout, stderr)
	}
	plan, err := buildTestPlan(goBinary)
	if err != nil {
		return err
	}

	switch args[0] {
	case "verify":
		if len(args) != 1 {
			return errors.New("verify takes no arguments")
		}
		printPlan(stdout, plan)
		if err := verifyUnitShards(plan, stdout); err != nil {
			return err
		}
		if err := verifyRaceShards(plan, stdout); err != nil {
			return err
		}
		if err := verifyCLIShardPins(stdout); err != nil {
			return err
		}
		return verifyBrowserShards(stdout)
	case "unit":
		return runUnitShard(plan, args[1:], goBinary, stdout, stderr)
	case "race":
		return runRaceShard(plan, args[1:], goBinary, stdout, stderr)
	case "list":
		if len(args) != 2 {
			return errors.New("usage: citest list <unit|cli|race|full-race>")
		}
		packages, err := selectPackages(plan, args[1])
		if err != nil {
			return err
		}
		for _, pkg := range packages {
			fmt.Fprintln(stdout, pkg)
		}
		return nil
	case "test":
		if len(args) != 2 || (args[1] != "unit" && args[1] != "race" && args[1] != "full-race" && args[1] != "ouroboros-race") {
			return errors.New("usage: citest test <unit|race|full-race|ouroboros-race>")
		}
		printPlan(stderr, plan)
		var commandArgs []string
		if args[1] != "unit" {
			commandArgs = append(commandArgs, "-race")
		}
		if args[1] == "full-race" {
			commandArgs = append(commandArgs, "-timeout", exhaustiveRacePackageTimeout)
		}
		var packages []string
		if args[1] == "ouroboros-race" {
			commandArgs, packages = ouroborosRaceArgs(plan), []string{plan.ouroborosRace.ImportPath}
		} else {
			packages, err = selectPackages(plan, args[1])
			if err != nil {
				return err
			}
			commandArgs = append(commandArgs, packages...)
		}
		fmt.Fprintf(stderr, "citest: running %s tests across %d packages\n", args[1], len(packages))
		if err := runGoTest(goBinary, commandArgs, stdout, stderr); err != nil {
			return fmt.Errorf("%s tests: %w", args[1], err)
		}
		return nil
	default:
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func buildTestPlan(goBinary string) (testPlan, error) {
	packages, err := listPackages(goBinary)
	if err != nil {
		return testPlan{}, err
	}
	modulePath, err := rootModulePath(packages)
	if err != nil {
		return testPlan{}, err
	}

	cliImportPath := modulePath + "/" + cliRelativePath
	var unit, cli []listedPackage
	for _, pkg := range packages {
		if pkg.ImportPath == cliImportPath {
			cli = append(cli, pkg)
		} else {
			unit = append(unit, pkg)
		}
	}
	if len(cli) != 1 {
		return testPlan{}, fmt.Errorf("CLI partition contains %d packages, want exactly %q", len(cli), cliImportPath)
	}
	if err := validateCoverage(packages, map[string][]listedPackage{
		"unit": unit,
		"cli":  cli,
	}); err != nil {
		return testPlan{}, err
	}

	race, err := resolveRacePackages(modulePath, unit)
	if err != nil {
		return testPlan{}, err
	}
	fullRace, ouroborosRace, err := resolveExhaustiveRacePackages(modulePath, packages)
	if err != nil {
		return testPlan{}, err
	}
	return testPlan{
		modulePath:    modulePath,
		all:           packages,
		unit:          unit,
		cli:           cli,
		race:          race,
		fullRace:      fullRace,
		ouroborosRace: ouroborosRace,
	}, nil
}

func listPackages(goBinary string) ([]listedPackage, error) {
	command := exec.Command(goBinary, "list", "-json", "./...")
	var stdout, stderr bytes.Buffer
	command.Stdout = &stdout
	command.Stderr = &stderr
	if err := command.Run(); err != nil {
		return nil, fmt.Errorf("go list ./...: %w\n%s", err, strings.TrimSpace(stderr.String()))
	}

	decoder := json.NewDecoder(&stdout)
	var packages []listedPackage
	for {
		var pkg listedPackage
		if err := decoder.Decode(&pkg); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, fmt.Errorf("decode go list output: %w", err)
		}
		packages = append(packages, pkg)
	}
	sort.Slice(packages, func(i, j int) bool {
		return packages[i].ImportPath < packages[j].ImportPath
	})
	return packages, nil
}

func rootModulePath(packages []listedPackage) (string, error) {
	if len(packages) == 0 {
		return "", errors.New("go list ./... returned no packages")
	}
	var modulePath string
	for _, pkg := range packages {
		if pkg.Module == nil || pkg.Module.Path == "" {
			return "", fmt.Errorf("%s has no module path", pkg.ImportPath)
		}
		if modulePath == "" {
			modulePath = pkg.Module.Path
		}
		if pkg.Module.Path != modulePath {
			return "", fmt.Errorf("%s belongs to module %s, want %s", pkg.ImportPath, pkg.Module.Path, modulePath)
		}
	}
	return modulePath, nil
}

func validateCoverage(all []listedPackage, partitions map[string][]listedPackage) error {
	allSet := make(map[string]struct{}, len(all))
	for _, pkg := range all {
		if _, exists := allSet[pkg.ImportPath]; exists {
			return fmt.Errorf("go list returned duplicate package %s", pkg.ImportPath)
		}
		allSet[pkg.ImportPath] = struct{}{}
	}

	owners := make(map[string]string, len(all))
	for partition, packages := range partitions {
		for _, pkg := range packages {
			if _, exists := allSet[pkg.ImportPath]; !exists {
				return fmt.Errorf("%s partition contains unknown package %s", partition, pkg.ImportPath)
			}
			if owner, exists := owners[pkg.ImportPath]; exists {
				return fmt.Errorf("package %s overlaps %s and %s partitions", pkg.ImportPath, owner, partition)
			}
			owners[pkg.ImportPath] = partition
		}
	}

	var missing []string
	for importPath := range allSet {
		if _, exists := owners[importPath]; !exists {
			missing = append(missing, importPath)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return fmt.Errorf("package partition has gaps: %s", strings.Join(missing, ", "))
	}
	return nil
}

func resolveRacePackages(modulePath string, unit []listedPackage) ([]racePackage, error) {
	byImportPath := make(map[string]listedPackage, len(unit))
	for _, pkg := range unit {
		byImportPath[pkg.ImportPath] = pkg
	}

	seen := make(map[string]struct{}, len(prRaceTargets))
	race := make([]racePackage, 0, len(prRaceTargets))
	for _, target := range prRaceTargets {
		importPath := modulePath + "/" + target.relativePath
		if _, exists := seen[importPath]; exists {
			return nil, fmt.Errorf("PR race package %s is listed more than once", importPath)
		}
		seen[importPath] = struct{}{}
		if strings.TrimSpace(target.reason) == "" {
			return nil, fmt.Errorf("PR race package %s has no review reason", importPath)
		}
		pkg, exists := byImportPath[importPath]
		if !exists {
			return nil, fmt.Errorf("PR race package %s is missing or outside the unit partition", importPath)
		}
		evidence, err := inspectConcurrency(pkg)
		if err != nil {
			return nil, err
		}
		if evidence.tests == 0 {
			return nil, fmt.Errorf("PR race package %s has no tests", importPath)
		}
		if evidence.goStatements == 0 && evidence.syncImports == 0 {
			return nil, fmt.Errorf("PR race package %s has no production goroutine or sync evidence", importPath)
		}
		race = append(race, racePackage{
			listedPackage: pkg,
			target:        target,
			evidence:      evidence,
		})
	}
	return race, nil
}

func inspectConcurrency(pkg listedPackage) (concurrencyEvidence, error) {
	evidence := concurrencyEvidence{
		tests: len(pkg.TestGoFiles) + len(pkg.XTestGoFiles),
	}
	files := append(append([]string{}, pkg.GoFiles...), pkg.CgoFiles...)
	for _, name := range files {
		path := filepath.Join(pkg.Dir, name)
		source, err := os.ReadFile(path)
		if err != nil {
			return concurrencyEvidence{}, fmt.Errorf("read %s: %w", path, err)
		}
		goStatements, syncImports, err := inspectConcurrencySource(path, source)
		if err != nil {
			return concurrencyEvidence{}, err
		}
		evidence.goStatements += goStatements
		evidence.syncImports += syncImports
	}
	return evidence, nil
}

func inspectConcurrencySource(filename string, source []byte) (int, int, error) {
	file, err := parser.ParseFile(token.NewFileSet(), filename, source, 0)
	if err != nil {
		return 0, 0, fmt.Errorf("parse %s: %w", filename, err)
	}

	goStatements := 0
	ast.Inspect(file, func(node ast.Node) bool {
		if _, ok := node.(*ast.GoStmt); ok {
			goStatements++
		}
		return true
	})

	syncImports := 0
	for _, spec := range file.Imports {
		path, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			return 0, 0, fmt.Errorf("parse import in %s: %w", filename, err)
		}
		if path == "sync" || path == "sync/atomic" {
			syncImports++
		}
	}
	return goStatements, syncImports, nil
}

func resolveExhaustiveRacePackages(modulePath string, all []listedPackage) ([]listedPackage, scopedRacePackage, error) {
	ouroborosImportPath := modulePath + "/" + ouroborosRaceRelativePath
	cliImportPath := modulePath + "/" + cliRelativePath
	fullRace := make([]listedPackage, 0, len(all)-1)
	var cliRace []listedPackage
	var ouroboros listedPackage
	for _, pkg := range all {
		if pkg.ImportPath == cliImportPath {
			// The CLI package spends over 45 minutes under the race detector
			// in one process (main run 47610294662 took 2847s and runs
			// 47587824461, 47598022502, 47604415977 and 47614306806 hit the
			// 60-minute alarm), so it runs in name shards: `citest cli-race`.
			cliRace = append(cliRace, pkg)
			continue
		}
		if pkg.ImportPath == ouroborosImportPath {
			if ouroboros.ImportPath != "" {
				return nil, scopedRacePackage{}, fmt.Errorf("exhaustive race package %s is listed more than once", ouroborosImportPath)
			}
			ouroboros = pkg
			continue
		}
		fullRace = append(fullRace, pkg)
	}
	if ouroboros.ImportPath == "" {
		return nil, scopedRacePackage{}, fmt.Errorf("exhaustive race package %s is missing", ouroborosImportPath)
	}
	if err := validateCoverage(all, map[string][]listedPackage{
		"full-race":      fullRace,
		"cli-race":       cliRace,
		"ouroboros-race": {ouroboros},
	}); err != nil {
		return nil, scopedRacePackage{}, err
	}

	testNames, err := inspectTestNames(ouroboros)
	if err != nil {
		return nil, scopedRacePackage{}, err
	}
	seen := make(map[string]struct{}, len(ouroborosRaceSkips))
	for _, skip := range ouroborosRaceSkips {
		if strings.TrimSpace(skip.reason) == "" {
			return nil, scopedRacePackage{}, fmt.Errorf("Ouroboros race skip %s has no review reason", skip.testName)
		}
		if _, duplicate := seen[skip.testName]; duplicate {
			return nil, scopedRacePackage{}, fmt.Errorf("Ouroboros race skip %s is listed more than once", skip.testName)
		}
		seen[skip.testName] = struct{}{}
		if _, exists := testNames[skip.testName]; !exists {
			return nil, scopedRacePackage{}, fmt.Errorf("Ouroboros race skip %s does not name a current test", skip.testName)
		}
	}
	if len(testNames) <= len(ouroborosRaceSkips) {
		return nil, scopedRacePackage{}, fmt.Errorf("Ouroboros scoped race lane would run no tests: discovered=%d skipped=%d", len(testNames), len(ouroborosRaceSkips))
	}
	return fullRace, scopedRacePackage{
		listedPackage: ouroboros,
		testCount:     len(testNames),
		skips:         append([]raceSkipTarget(nil), ouroborosRaceSkips...),
	}, nil
}

func inspectTestNames(pkg listedPackage) (map[string]struct{}, error) {
	names := make(map[string]struct{})
	files := append(append([]string{}, pkg.TestGoFiles...), pkg.XTestGoFiles...)
	for _, name := range files {
		path := filepath.Join(pkg.Dir, name)
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", path, err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || !strings.HasPrefix(fn.Name.Name, "Test") {
				continue
			}
			names[fn.Name.Name] = struct{}{}
		}
	}
	return names, nil
}

func raceSkipPattern(skips []raceSkipTarget) string {
	names := make([]string, 0, len(skips))
	for _, skip := range skips {
		names = append(names, regexp.QuoteMeta(skip.testName))
	}
	return "^(" + strings.Join(names, "|") + ")$"
}

func selectPackages(plan testPlan, partition string) ([]string, error) {
	var packages []string
	switch partition {
	case "unit":
		packages = make([]string, 0, len(plan.unit))
		for _, pkg := range plan.unit {
			packages = append(packages, pkg.ImportPath)
		}
	case "cli":
		packages = make([]string, 0, len(plan.cli))
		for _, pkg := range plan.cli {
			packages = append(packages, pkg.ImportPath)
		}
	case "race":
		packages = make([]string, 0, len(plan.race))
		for _, pkg := range plan.race {
			packages = append(packages, pkg.ImportPath)
		}
	case "full-race":
		packages = make([]string, 0, len(plan.fullRace))
		for _, pkg := range plan.fullRace {
			packages = append(packages, pkg.ImportPath)
		}
	default:
		return nil, fmt.Errorf("unknown package partition %q", partition)
	}
	return packages, nil
}

func printPlan(w io.Writer, plan testPlan) {
	fmt.Fprintf(
		w,
		"citest: partition verified module=%s total=%d unit=%d cli=%d pr-race=%d full-race=%d ouroboros-race-tests=%d ouroboros-race-skips=%d\n",
		plan.modulePath,
		len(plan.all),
		len(plan.unit),
		len(plan.cli),
		len(plan.race),
		len(plan.fullRace),
		plan.ouroborosRace.testCount,
		len(plan.ouroborosRace.skips),
	)
	fmt.Fprintf(w, "citest: cli %s\n", plan.cli[0].ImportPath)
	for _, pkg := range plan.race {
		fmt.Fprintf(
			w,
			"citest: race %s tests=%d goroutines=%d sync-imports=%d reason=%q\n",
			pkg.ImportPath,
			pkg.evidence.tests,
			pkg.evidence.goStatements,
			pkg.evidence.syncImports,
			pkg.target.reason,
		)
	}
	fmt.Fprintf(w, "citest: scoped race %s runs=%d skips=%d\n", plan.ouroborosRace.ImportPath, plan.ouroborosRace.testCount-len(plan.ouroborosRace.skips), len(plan.ouroborosRace.skips))
	for _, skip := range plan.ouroborosRace.skips {
		fmt.Fprintf(w, "citest: scoped race skip %s reason=%q\n", skip.testName, skip.reason)
	}
}

// A test's shard comes from a hash of its name, so adding a test never moves
// another one. Hashing the name picks a bucket in [0, 100); the cutoffs turn
// buckets into shards. Cutoffs are uneven on purpose: a lane that carries other
// steps (documentation checks, perf gates) takes a smaller share of tests.
// Pins override the hash for tests whose measured cost the hash cannot spread.
type shardLayout struct {
	name    string
	cutoffs []int          // len = shard count - 1, ascending, each in (0, 100)
	pins    map[string]int // test name -> shard, takes precedence over the hash
}

func (l shardLayout) count() int { return len(l.cutoffs) + 1 }

func (l shardLayout) shardOf(name string) int {
	if shard, ok := l.pins[name]; ok {
		return shard
	}
	sum := sha256.Sum256([]byte(name))
	bucket := int(binary.BigEndian.Uint16(sum[:2])) % 100
	for shard, cutoff := range l.cutoffs {
		if bucket < cutoff {
			return shard
		}
	}
	return len(l.cutoffs)
}

// validatePins fails on a pin that names no current test or targets a shard
// that does not exist.
func (l shardLayout) validatePins(current map[string]bool) error {
	for name, shard := range l.pins {
		if !current[name] {
			return fmt.Errorf("%s shard pin %q names no current test", l.name, name)
		}
		if shard < 0 || shard >= l.count() {
			return fmt.Errorf("%s shard pin %q targets shard %d, want 0..%d", l.name, name, shard, l.count()-1)
		}
	}
	return nil
}

// split assigns every name to exactly one shard. It fails on a duplicate or
// malformed name, a pin that names no current test or an out-of-range shard,
// and an empty shard, so a layout that drifts from the source stops the build.
func (l shardLayout) split(names []string) ([][]string, error) {
	for i, cutoff := range l.cutoffs {
		if cutoff <= 0 || cutoff >= 100 || (i > 0 && cutoff <= l.cutoffs[i-1]) {
			return nil, fmt.Errorf("%s shard cutoffs %v must ascend within (0, 100)", l.name, l.cutoffs)
		}
	}
	seen := make(map[string]bool, len(names))
	for _, name := range names {
		if strings.ContainsAny(name, " \t/") || seen[name] {
			return nil, fmt.Errorf("invalid or duplicate %s test name %q", l.name, name)
		}
		seen[name] = true
	}
	if err := l.validatePins(seen); err != nil {
		return nil, err
	}
	shards := make([][]string, l.count())
	for _, name := range names {
		shard := l.shardOf(name)
		shards[shard] = append(shards[shard], name)
	}
	for i := range shards {
		if len(shards[i]) == 0 {
			return nil, fmt.Errorf("%s shard %d contains no tests", l.name, i)
		}
		sort.Strings(shards[i])
	}
	return shards, nil
}

// splitPackages assigns every package path to exactly one shard. Unlike
// split, it allows "/" inside package paths. It fails on duplicate, empty, or
// whitespace-containing names, a pin that names no current package or an
// out-of-range shard, and an empty shard.
func (l shardLayout) splitPackages(names []string) ([][]string, error) {
	for i, cutoff := range l.cutoffs {
		if cutoff <= 0 || cutoff >= 100 || (i > 0 && cutoff <= l.cutoffs[i-1]) {
			return nil, fmt.Errorf("%s shard cutoffs %v must ascend within (0, 100)", l.name, l.cutoffs)
		}
	}
	seen := make(map[string]bool, len(names))
	for _, name := range names {
		if name == "" || strings.ContainsAny(name, " \t") || seen[name] {
			return nil, fmt.Errorf("invalid or duplicate %s package name %q", l.name, name)
		}
		seen[name] = true
	}
	if err := l.validatePins(seen); err != nil {
		return nil, err
	}
	shards := make([][]string, l.count())
	for _, name := range names {
		shard := l.shardOf(name)
		shards[shard] = append(shards[shard], name)
	}
	for i := range shards {
		if len(shards[i]) == 0 {
			return nil, fmt.Errorf("%s shard %d contains no packages", l.name, i)
		}
		sort.Strings(shards[i])
	}
	return shards, nil
}

// unitLayout spreads the non-CLI unit packages across three CI runners.
// Shard 0 also runs fmt-check, lint-deterministic, verify-danmuji,
// test-ci-partitions, TestV1CorpusContract, test-telemetry, test-island-aot,
// test-wasmgen, and test-editor (~95s), so it gets a smaller cutoff and keeps
// scripts/pkgmap (which checks BASE_SHA) without taking a 4-minute package.
// Measured in CI run 51259520274: perf/ouroboros 239s, perf/budget 236s,
// scripts/provefix 139s.
var unitLayout = shardLayout{name: "unit", cutoffs: []int{24, 62}, pins: map[string]int{
	"scripts/pkgmap":   0,
	"perf/ouroboros":   1,
	"scripts/provefix": 1,
	"perf/budget":      2,
}}

// splitPlanPackages assigns every package to one shard of layout. The layout
// names packages by their path below the module root, and the root itself ".".
func splitPlanPackages(layout shardLayout, plan testPlan, packages []listedPackage) ([][]string, error) {
	relNames := make([]string, len(packages))
	for i, pkg := range packages {
		if pkg.ImportPath == plan.modulePath {
			relNames[i] = "."
		} else {
			relNames[i] = strings.TrimPrefix(pkg.ImportPath, plan.modulePath+"/")
		}
	}
	relShards, err := layout.splitPackages(relNames)
	if err != nil {
		return nil, err
	}
	shards := make([][]string, len(relShards))
	for i, relShard := range relShards {
		shards[i] = make([]string, len(relShard))
		for j, rel := range relShard {
			shards[i][j] = plan.importPath(rel)
		}
	}
	return shards, nil
}

func (p testPlan) importPath(rel string) string {
	if rel == "." {
		return p.modulePath
	}
	return p.modulePath + "/" + rel
}

func splitUnitPackages(plan testPlan) ([][]string, error) {
	return splitPlanPackages(unitLayout, plan, plan.unit)
}

// raceHeavy lists, for each race shard, its slowest packages in the order they
// start. A long package that starts last would run alone while the other CPUs
// wait. perf/ouroboros, which has its own flags, and raceAlone run after the
// others. Seconds are means of ci runs 51603627753, 51611967592 and 51618260950,
// less the repeated work that later changes removed. Measure again from the log
// of a full run before moving a package.
var raceHeavy = [][]string{
	{ // shard 0
		"perf/budget",                   // 643s
		"route",                         // 184s
		"examples/gosx-docs",            // 148s
		"game/audio/speech/voicerender", // 115s
		"assetpipe/texture",             // 87s
		"scripts/apigate",               // 87s
		"buildmanifest",                 // 85s
		"physics",                       // 32s
	},
	{ // shard 1
		"internal/runtimebundle",                // 549s
		"scripts/provefix",                      // 236s
		"scripts/pkgmap",                        // 141s
		"scripts/staticgate",                    // 107s
		"netplay",                               // 100s
		"examples/gosx-docs/app/demos/eulerian", // 96s
		"render/bundle",                         // 58s
		"assetpipe",                             // 56s
		"hub",                                   // 36s
	},
	{ // shard 2
		"island",              // 308s
		"scene/preview",       // 228s
		"scene",               // 166s
		".",                   // 139s
		"render/gpu/headless", // 131s
		"internal/budgetci",   // 129s
		"perf/ouroboros",      // 110s
		"telemetry",           // 99s
		"internal/uirecipe",   // 60s
		"scene/harness",       // 56s
		"internal/claimcheck", // 48s
		"imagepipe",           // 27s
	},
	{ // shard 3
		"ir",                                   // 633s
		"perf/wire",                            // 367s
		"examples/gosx-docs/internal/beachgen", // 123s
		"assetpipe/texture/bc7",                // 94s
		"client/vm",                            // 70s
		"examples/gosx-docs/app/demos/beacon",  // 64s
		"internal/webgpulimits",                // 34s
		"scripts/depgate",                      // 32s
		"hub/redis",                            // 84s; runs alone
	},
}

// raceAlone packages run by themselves, after the others of their shard. A test
// of hub/redis allows a change of 9 MiB 5s to pass, and under the race detector
// that is too short while other packages keep the CPUs busy (run 51586554258).
var raceAlone = []string{"hub/redis"}

// raceLayout spreads the exhaustive race run (every package but cmd/gosx,
// which has its own lanes) across CI runners.
var raceLayout = shardLayout{name: "race", cutoffs: []int{25, 50, 75}, pins: pinsOf(raceHeavy)}

func pinsOf(shards [][]string) map[string]int {
	pins := make(map[string]int)
	for shard, names := range shards {
		for _, name := range names {
			pins[name] = shard
		}
	}
	return pins
}

// splitRacePackages covers the full-race packages and perf/ouroboros, whose
// scoped run has its own flags.
func splitRacePackages(plan testPlan) ([][]string, error) {
	shards, err := splitPlanPackages(raceLayout, plan, append(slices.Clone(plan.fullRace), plan.ouroborosRace.listedPackage))
	if err != nil {
		return nil, err
	}
	for i, shard := range shards {
		order := make(map[string]int, len(raceHeavy[i]))
		for at, name := range raceHeavy[i] {
			order[plan.importPath(name)] = at - len(raceHeavy[i])
		}
		slices.SortStableFunc(shard, func(a, b string) int { return order[a] - order[b] })
	}
	return shards, nil
}

// ouroborosRaceArgs are the go test arguments of the perf/ouroboros race run,
// without the reviewed real-repository recomputations.
func ouroborosRaceArgs(plan testPlan) []string {
	return []string{
		"-race", "-timeout", ouroborosScopedRacePackageTimeout,
		"-skip", raceSkipPattern(plan.ouroborosRace.skips),
		plan.ouroborosRace.ImportPath,
	}
}

// raceShardArgs returns the go test arguments of each run of one race shard.
// The shards together run what `test full-race` and `test ouroboros-race` run.
func raceShardArgs(plan testPlan, index int) ([][]string, error) {
	shards, err := splitRacePackages(plan)
	if err != nil {
		return nil, err
	}
	flags := []string{"-race", "-timeout", exhaustiveRacePackageTimeout}
	together := slices.Clone(flags)
	var after [][]string
	for _, pkg := range shards[index] {
		switch {
		case pkg == plan.ouroborosRace.ImportPath:
			after = append(after, ouroborosRaceArgs(plan))
		case slices.ContainsFunc(raceAlone, func(name string) bool { return pkg == plan.importPath(name) }):
			after = append(after, append(slices.Clone(flags), pkg))
		default:
			together = append(together, pkg)
		}
	}
	return append([][]string{together}, after...), nil
}

func runRaceShard(plan testPlan, args []string, goBinary string, stdout, stderr io.Writer) error {
	index, err := shardIndex(args, raceLayout)
	if err != nil {
		return err
	}
	runs, err := raceShardArgs(plan, index)
	if err != nil {
		return err
	}
	fmt.Fprintf(stderr, "citest: running race shard %d/%d in %d runs\n", index, raceLayout.count(), len(runs))
	var failed []error
	for _, run := range runs {
		if err := runGoTest(goBinary, run, stdout, stderr); err != nil {
			failed = append(failed, fmt.Errorf("race shard %d: %w", index, err))
		}
	}
	return errors.Join(failed...)
}

func runUnitShard(plan testPlan, args []string, goBinary string, stdout, stderr io.Writer) error {
	index, err := shardIndex(args, unitLayout)
	if err != nil {
		return err
	}
	shards, err := splitUnitPackages(plan)
	if err != nil {
		return err
	}
	fmt.Fprintf(stderr, "citest: running unit shard %d/%d across %d packages\n", index, len(shards), len(shards[index]))
	if err := runGoTest(goBinary, shards[index], stdout, stderr); err != nil {
		return fmt.Errorf("unit shard %d: %w", index, err)
	}
	return nil
}

func verifyUnitShards(plan testPlan, w io.Writer) error {
	shards, err := splitUnitPackages(plan)
	if err != nil {
		return err
	}
	fmt.Fprintf(w, "citest: unit shards verified packages=%d shards=%s\n", len(plan.unit), shardSizes(shards))
	return nil
}

func verifyRaceShards(plan testPlan, w io.Writer) error {
	shards, err := splitRacePackages(plan)
	if err != nil {
		return err
	}
	fmt.Fprintf(w, "citest: race shards verified packages=%d shards=%s\n", len(plan.fullRace)+1, shardSizes(shards))
	return nil
}

func shardSizes(shards [][]string) string {
	sizes := make([]string, len(shards))
	for i, shard := range shards {
		sizes[i] = strconv.Itoa(len(shard))
	}
	return strings.Join(sizes, "/")
}

// cliLayout: lane 0 also runs the documentation example tests, the tutorial
// build and the docs-site compile (about 250s), so it takes the smaller share.
//
// The six tests in lane 1 build the same TinyGo runtime. Only the first one in a
// process compiles it (reuseCompiledRuntime), so keep them in one lane: each
// further lane with one of them repeats more than a minute of work.
//
// Seconds are means of ci runs 51603627753, 51611967592 and 51618260950, less the
// compiles that the tests no longer repeat. Measure again from the -v output of a
// full run before moving a pin.
var cliLayout = shardLayout{name: "CLI", cutoffs: []int{10, 20}, pins: map[string]int{
	"TestRunInitStrictFormsBuildAndServe": 0, // 28s

	"TestRunBuildRelocatedBundleRendersSiblingFragment":      1, // 173s
	"TestRunBuildProdPreservesFileModuleHooksInStaticExport": 1, // 48s
	"TestRuntimeCacheMatchesEveryCommittedOutput":            1, // 24s
	"TestControllerInputAssetsAcrossBuildModes":              1, // 15s
	"TestRunBuildProdPrerenderDisabledKeepsServerAndAssets":  1, // 11s
	"TestRunBuildProdHandlesRelativeProjectDir":              1, // 10s
	"TestRunInitStarterFormPrerenderAndCSRF":                 1, // 9s
	"TestRunBuildProdSkipsLoadAndActionsUnlessOptedIn":       1, // 6s

	"TestDefaultBuildWritesProductionStarterBundle": 2, // 74s
	"TestCompiledPagesCorpus":                       2, // 44s
}}

// raceCLILayout splits the same tests for the race detector, which slows them
// unevenly: compression in the test process takes about ten times as long, while
// the compilers that the tests start take the same time. Seconds are those of
// main run 51560866131, less the runtime compiles that the tests no longer
// repeat. Six tests of lane 2 call t.Parallel and overlap only in one process.
var raceCLILayout = shardLayout{name: "cli-race", cutoffs: []int{38, 68}, pins: map[string]int{
	"TestRunBuildProdSkipsLoadAndActionsUnlessOptedIn": 0, // 255s
	"TestBuildLeavesExcludedFoldersOutOfTheArtifact":   0, // 95s

	"TestRuntimeCacheMatchesEveryCommittedOutput":       1, // 293s
	"TestGoWASMBuildCompilesHashesCompressesAndReports": 1, // 138s

	"TestCompiledPagesCorpus":                                             2, // 109s
	"TestGoWASMBuildTagsSelectSource":                                     2, // 107s
	"TestGoWASMBuildTagsApplyToDiscoveryAndWASMOnly":                      2, // 83s
	"TestRunExportWritesOutFolderWithoutPrecompressedCopiesAndSingleFile": 2, // 74s
	"TestGoWASMOnlyCustomOutputAndMissingConfig":                          2, // 54s
	"TestGoWASMOnlyBuildSkipsApplicationAndPreservesFullOutput":           2, // 54s
	"TestInitTemplatesTeachStrictSyntax":                                  2, // 45s
	"TestRunCheckAcceptsDocsAppPages":                                     2, // 42s
}}

// browserLayout: shard 0 also runs the Ouroboros media smoke, the perf driver
// tests and the perf budget gate (about 300s), so it takes the smaller share.
//
// Seconds are means of ci runs 51603627753, 51611967592 and 51618260950, less the
// work that the tests no longer repeat. The pins bring each job to about 11
// minutes of tests; the limit is 30. Shard 1 has the production builds: the first
// one compiles the TinyGo runtime, about 90s, and builds the production docs, and
// the others reuse both. Shard 2 has the tests of gosx dev on the docs site,
// whose first start compresses the WASM module of the site.
var browserLayout = shardLayout{name: "browser", cutoffs: []int{10, 20, 30, 40, 50, 60, 70, 80, 90}, pins: map[string]int{
	"TestScene3DInstancedShadowFacePixels": 0, // 79s
	"TestScene3DSplatSettings":             0, // 55s
	"TestScene3DPostEffectsKeepBrightness": 0, // 37s
	"TestScene3DMirrorGlassPixels":         0, // 14s
	"TestScene3DOpticsAgXPixels":           0, // 14s

	"TestDeferredIslandsHydrate":                           1, // 236s
	"TestDocsGalleryInitializesPageOwnedDemoScripts":       1, // 116s
	"TestPrefixedProductionBuild":                          1, // 37s
	"TestProductionBuildHydratesStrictIsland":              1, // 24s
	"TestProductionBuildRunsMixedTinyGoAndStandardGoWASM":  1, // 23s
	"TestScene3DVisBufferShadowPixels":                     1, // 21s
	"TestProductionBuildLoadsNavigationAndRuntimeOnDemand": 1, // 14s
	"TestProductionBuildHydratesIslandsAcrossFiles":        1, // 12s
	"TestScene3DXRStereoPixels":                            1, // 10s
	"TestScene3DSharpenPixels":                             1, // 10s
	"TestDocsHomeSceneCanvasesStayBounded":                 1, // 5s
	"TestPlaygroundCounterHydratesAndUpdates":              1, // 3s
	"TestMotionMaterialProgramShips":                       1, // 2s
	"TestPlaygroundDirectLoadMetadataAndMobileHeader":      1, // 2s

	"TestScene3DShadowsMatchAfterLiveUpdate":                2, // 76s
	"TestGameStressSmoke":                                   2, // 49s; too slow when it runs first on a cold machine, so it follows the docs tests
	"TestScene3DOutputSettings":                             2, // 49s
	"TestDocsRoomsDemoPlaysAFullRoundWithABot":              2, // 38s
	"TestWaterRendererLifecycle":                            2, // 37s
	"TestDocsSiteServes":                                    2, // 28s
	"TestOrreryDeclarativeAnimationPauseResume":             2, // 27s
	"TestMotionSpinAnimates":                                2, // 25s
	"TestWaterUnsupportedHonesty":                           2, // 22s
	"TestMotionMaterialProgramDev":                          2, // 21s
	"TestScene3DRadianceCascadesLampPixels":                 2, // 14s
	"TestDocsRendererBenchControlsRemainVisible":            2, // 14s
	"TestScene3DSWRasterPixels":                             2, // 13s
	"TestDocsMobileNavigationWorksWithoutDisclosureRuntime": 2, // 12s
	"TestOrreryReducedMotionDisablesToggleTruthfully":       2, // 12s
	"TestDocsAccessibilityInvariants":                       2, // 11s
	"TestWebGPUHonestyGate":                                 2, // 11s
	"TestDocsScenePosterDemoLayouts":                        2, // 8s
	"TestWaterPixelParitySnapshot":                          2, // 0s

	"TestScene3DWarmupCounts":                             3, // 242s
	"TestScene3DCommandTurnsOnAChunkFoundThroughTheIndex": 3, // 100s
	"TestScene3DGPUDrivenPixels":                          3, // 93s
	"TestScene3DOceanFileLoadsWithTheOcean":               3, // 55s
	"TestScene3DOceanWithBootstrapJS":                     3, // 24s
	"TestScene3DSpectralSeaLiesWhereGoHasIt":              3, // 22s
	"TestScene3DClusteredLightPixels":                     3, // 38s

	"TestScene3DShadowSettings":                       4, // 217s
	"TestScene3DInstanceSettings":                     4, // 109s
	"TestScene3DSplatLiveSettings":                    4, // 66s
	"TestScene3DOffscreenWorkerPixels":                4, // 51s
	"TestScene3DClusterHierarchyStaysWithinItsMemory": 4, // 30s

	"TestScene3DFoliagePixelsOnWebGPU":        5, // 149s
	"TestScene3DLazyPixels":                   5, // 141s
	"TestScene3DValueSettings":                5, // 121s
	"TestScene3DClusterHierarchyCastsShadows": 5, // 72s
	"TestShaderWarmupRemovesFirstUseHitches":  5, // 46s

	"TestScene3DSelenaSettings":     6, // 167s
	"TestScene3DEffectSettings":     6, // 113s
	"TestScene3DStreamSettings":     6, // 66s
	"TestScene3DSWRasterWatertight": 6, // 48s
	"TestScene3DObjectBatchPixels":  6, // 37s
	"TestScene3DStudioProbePixels":  6, // 26s

	"TestScene3DLazyFeaturesOnWebGPU":                    7, // 127s
	"TestScene3DViewsPixels":                             7, // 102s
	"TestScene3DNightSkyDrawsStarsMoonAndMoonlitSea":     7, // 97s
	"TestScene3DClusterHierarchyMovedCopyTakesItsShadow": 7, // 50s
	"TestScene3DVisBufferMeshPixels":                     7, // 17s

	"TestScene3DTracedSettings":            8, // 379s
	"TestScene3DMotionCommands":            8, // 54s
	"TestScene3DWaterWakesRoundedPool":     8, // 28s
	"TestScene3DSelenaParticlesOnlyPixels": 8, // 4s

	"TestScene3DLightSettings":                  9, // 141s
	"TestScene3DPostSettings":                   9, // 99s
	"TestScene3DPipelineIDBCache":               9, // 53s
	"TestScene3DXRSkyPixels":                    9, // 26s
	"TestScene3DSelenaPostChainHighlightPixels": 9, // 13s
}}

const (
	browserRelativePath = "e2e"
	browserBuildTag     = "e2e"
)

func shardIndex(args []string, layout shardLayout) (int, error) {
	usage := fmt.Errorf("usage: citest %s <0..%d>", strings.ToLower(layout.name), layout.count()-1)
	if len(args) != 1 {
		return 0, usage
	}
	index, err := strconv.Atoi(args[0])
	if err != nil || index < 0 || index >= layout.count() {
		return 0, usage
	}
	return index, nil
}

// runShard runs shard index of what split makes of the discovered tests.
func runShard(layout shardLayout, split func([]string) ([][]string, error), index int, goBinary string, flags []string, pkg string, stdout, stderr io.Writer) error {
	listArgs := append(append([]string{"test"}, tagFlags(flags)...), "-list", ".", pkg)
	list := exec.Command(goBinary, listArgs...)
	list.Stderr = stderr
	output, err := list.Output()
	if err != nil {
		return fmt.Errorf("discover %s tests: %w", layout.name, err)
	}
	shards, err := split(discoveredTests(string(output)))
	if err != nil {
		return err
	}
	total := 0
	for _, shard := range shards {
		total += len(shard)
	}
	names := make([]string, len(shards[index]))
	for i, name := range shards[index] {
		names[i] = regexp.QuoteMeta(name)
	}
	pattern := "^(" + strings.Join(names, "|") + ")$"
	fmt.Fprintf(stderr, "citest: %s shard %d runs %d of %d tests/seed corpora\n", layout.name, index, len(names), total)
	if err := runGoTest(goBinary, append(slices.Clone(flags), "-run", pattern, pkg), stdout, stderr); err != nil {
		return fmt.Errorf("%s shard %d: %w", layout.name, index, err)
	}
	return nil
}

// Discover runnable tests with the same Go tool and build tags used to execute
// them, including examples and fuzz seed corpora. All three jobs run all subtests.
func runCLIShard(args []string, goBinary string, stdout, stderr io.Writer) error {
	index, err := shardIndex(args, cliLayout)
	if err != nil {
		return err
	}
	return runShard(cliLayout, cliLayout.split, index, goBinary, []string{"-v", "-timeout", "25m"}, "./cmd/gosx", stdout, stderr)
}

// cliRaceTimeout bounds each race shard. A shard that hangs fails after this
// time with Go's goroutine dump, not after the 60-minute full-package alarm.
const cliRaceTimeout = "40m"

// runCLIRaceShard runs one name shard of the CLI tests under the race detector.
func runCLIRaceShard(args []string, goBinary string, stdout, stderr io.Writer) error {
	index, err := shardIndex(args, raceCLILayout)
	if err != nil {
		return err
	}
	return runShard(raceCLILayout, raceCLILayout.split, index, goBinary, []string{"-race", "-v", "-timeout", cliRaceTimeout}, "./"+cliRelativePath, stdout, stderr)
}

// runBrowserShard runs one share of the pull request part of the e2e browser
// suite. -v prints each test's duration so the layout can be rebalanced from a
// CI log.
func runBrowserShard(args []string, goBinary string, stdout, stderr io.Writer) error {
	index, err := shardIndex(args, browserLayout)
	if err != nil {
		return err
	}
	fmt.Fprintf(stderr, "citest: %d tests run only at night (citest browser-nightly <n>)\n", len(browserNightly))
	return runBrowserPart(browserLayout, index, "30m", goBinary, stdout, stderr, func(names []string) ([][]string, error) {
		pull, _, err := e2eSuite.split(names)
		return pull, err
	})
}

// runNightlyBrowserShard runs one share of the nightly part.
func runNightlyBrowserShard(args []string, goBinary string, stdout, stderr io.Writer) error {
	index, err := shardIndex(args, browserNightlyLayout)
	if err != nil {
		return err
	}
	return runBrowserPart(browserNightlyLayout, index, browserNightlyTimeout, goBinary, stdout, stderr, func(names []string) ([][]string, error) {
		_, night, err := e2eSuite.split(names)
		return night, err
	})
}

func runBrowserPart(layout shardLayout, index int, timeout, goBinary string, stdout, stderr io.Writer, split func([]string) ([][]string, error)) error {
	if err := warmBrowserBuildCache(goBinary, stderr); err != nil {
		return err
	}
	return runShard(layout, split, index, goBinary,
		[]string{"-tags", browserBuildTag, "-v", "-timeout", timeout}, "./"+browserRelativePath, stdout, stderr)
}

// Docs readiness includes dev asset staging. Warm both native programs and
// the standard-Go browser runtime before the unchanged 45s readiness checks.
// The JavaScript runtime comes last. Compiling it takes 20s or more, and the
// first test that serves it may allow only 12s. Test binaries and the gosx
// command cache it apart, so each gets its own warm-up.
func warmBrowserBuildCache(goBinary string, stderr io.Writer) error {
	for _, pkg := range []string{"./cmd/gosx", "./examples/gosx-docs", "./client/wasm"} {
		warm := exec.Command(goBinary, "build", "-o", os.DevNull, pkg)
		if pkg == "./client/wasm" {
			// Match prepareDevAssetsWithPrograms, retaining the selected Go tool,
			// GOCACHE, GOMODCACHE and toolchain environment from this CI run.
			warm.Env = make([]string, 0, len(os.Environ())+4)
			for _, entry := range os.Environ() {
				key, _, _ := strings.Cut(entry, "=")
				if key != "GOOS" && key != "GOARCH" && key != "GOWORK" && key != "GOFLAGS" {
					warm.Env = append(warm.Env, entry)
				}
			}
			warm.Env = append(warm.Env, "GOOS=js", "GOARCH=wasm", "GOWORK=off", "GOFLAGS=-mod=mod -buildvcs=false")
		}
		warm.Stdout, warm.Stderr = stderr, stderr
		fmt.Fprintf(stderr, "citest: warming build cache: go build %s\n", pkg)
		if err := warm.Run(); err != nil {
			return fmt.Errorf("warm build cache %s: %w", pkg, err)
		}
	}
	for _, args := range [][]string{{"run", "./runtimetest/cmd/root"}, {"test", "-count=1", "./runtimetest"}} {
		warm := exec.Command(goBinary, args...)
		warm.Stdout, warm.Stderr = stderr, stderr
		fmt.Fprintf(stderr, "citest: compiling the JavaScript runtime: go %s\n", strings.Join(args, " "))
		if err := warm.Run(); err != nil {
			return fmt.Errorf("compile the JavaScript runtime: %w", err)
		}
	}
	return nil
}

// tagFlags keeps only the build-tag flag pair: listing needs the tag but not
// the timeout or -v.
func tagFlags(flags []string) []string {
	for i := 0; i+1 < len(flags); i++ {
		if flags[i] == "-tags" {
			return flags[i : i+2]
		}
	}
	return nil
}

// discoveredTests keeps the runnable test names from `go test -list` output,
// dropping the trailing "ok" line.
func discoveredTests(output string) []string {
	var names []string
	for _, name := range strings.Split(output, "\n") {
		name = strings.TrimSpace(name)
		if strings.HasPrefix(name, "Test") || strings.HasPrefix(name, "Example") || strings.HasPrefix(name, "Fuzz") {
			names = append(names, name)
		}
	}
	return names
}

// verifyCLIShardPins checks that every CLI pin names a test in cmd/gosx. It
// reads source rather than running `go test -list`, so it needs no compile.
// Files with build tags are included, which is a superset of what any one run
// lists; that is enough to catch a renamed or deleted pinned test.
func verifyCLIShardPins(w io.Writer) error {
	names, err := testNamesInDir(cliRelativePath)
	if err != nil {
		return err
	}
	current := make(map[string]bool, len(names))
	for _, name := range names {
		current[name] = true
	}
	for _, layout := range []shardLayout{cliLayout, raceCLILayout} {
		if err := layout.validatePins(current); err != nil {
			return err
		}
		fmt.Fprintf(w, "citest: %s shard pins verified pins=%d\n", layout.name, len(layout.pins))
	}
	return nil
}

// verifyBrowserShards checks both parts of the browser suite against the e2e
// test source: every Test function lands in exactly one shard of one part,
// every nightly test has a pull request test for its feature, every pin is
// current and both parts are balanced.
func verifyBrowserShards(w io.Writer) error {
	names, err := browserTestNames(browserRelativePath)
	if err != nil {
		return err
	}
	return e2eSuite.verify(names, w)
}

// browserTestNames reads Test functions from the e2e package source. Every
// file there carries the e2e build tag, so parsing all of them matches what
// `go test -tags e2e -list` reports, without compiling the package.
func browserTestNames(dir string) ([]string, error) {
	names, err := testNamesInDir(dir)
	if err != nil {
		return nil, err
	}
	filtered := names[:0]
	for _, name := range names {
		if strings.HasPrefix(name, "Test") && name != "TestMain" {
			filtered = append(filtered, name)
		}
	}
	return filtered, nil
}

// testNamesInDir returns the Test, Fuzz and Example functions declared in the
// directory's _test.go files, sorted and without duplicates.
func testNamesInDir(dir string) ([]string, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*_test.go"))
	if err != nil {
		return nil, err
	}
	var names []string
	seen := make(map[string]bool)
	for _, path := range files {
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", path, err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil {
				continue
			}
			for _, prefix := range []string{"Test", "Fuzz", "Example"} {
				if strings.HasPrefix(fn.Name.Name, prefix) && !seen[fn.Name.Name] {
					seen[fn.Name.Name] = true
					names = append(names, fn.Name.Name)
				}
			}
		}
	}
	sort.Strings(names)
	return names, nil
}
