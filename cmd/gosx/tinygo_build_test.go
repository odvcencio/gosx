package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	runtimewasm "m31labs.dev/gosx/client/runtime/wasm"
)

func TestResolveWASMCompilerRequiresTinyGoForProduction(t *testing.T) {
	compiler, path, err := resolveWASMCompiler(BuildOptions{Dev: false}, func(string) (string, error) {
		return "", errors.New("not found")
	})
	if err == nil {
		t.Fatal("expected production build to require TinyGo")
	}
	if compiler != "" || path != "" {
		t.Fatalf("expected no compiler/path on failure, got %q %q", compiler, path)
	}
	if !strings.Contains(err.Error(), "production GoSX builds require TinyGo") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestResolveWASMCompilerKeepsGoForDevBuilds(t *testing.T) {
	compiler, path, err := resolveWASMCompiler(BuildOptions{Dev: true}, func(string) (string, error) {
		t.Fatal("dev builds should not look for TinyGo")
		return "", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if compiler != wasmCompilerGo || path != "" {
		t.Fatalf("expected dev Go compiler, got %q path=%q", compiler, path)
	}
}

func TestResolveWASMCompilerUsesTinyGoForProduction(t *testing.T) {
	compiler, path, err := resolveWASMCompiler(BuildOptions{Dev: false}, func(name string) (string, error) {
		if name != "tinygo" {
			t.Fatalf("unexpected lookup %q", name)
		}
		return "/usr/local/bin/tinygo", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if compiler != wasmCompilerTinyGo || path != "/usr/local/bin/tinygo" {
		t.Fatalf("expected TinyGo compiler, got %q path=%q", compiler, path)
	}
}

func TestTinyGoBuildArgsUseSlimRuntimeByDefault(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")

	args := tinyGoBuildArgs("runtime.wasm")
	if !stringSliceContains(args, "-tags=tinygo gosx_tiny_runtime") {
		t.Fatalf("expected slim TinyGo runtime tag in args: %v", args)
	}
	if !stringSliceContains(args, "-no-debug") {
		t.Fatalf("expected -no-debug in args: %v", args)
	}
	if !stringSliceContains(args, "-panic=trap") {
		t.Fatalf("expected -panic=trap in args: %v", args)
	}
}

func TestTinyGoBuildArgsSizeGoroutineStacksForDeepIslandTrees(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")

	for _, args := range [][]string{
		tinyGoBuildArgs("runtime.wasm"),
		tinyGoBuildArgs("runtime.wasm", "gosx_tiny_islands_only"),
	} {
		if !stringSliceContains(args, "-stack-size=256KB") {
			t.Fatalf("expected 256KB goroutine stacks in args: %v", args)
		}
	}
}

// The direct batch entry applies a batch on the system stack, not on a goroutine
// stack (client/wasm/batch_direct_tinygo.go), and -stack-size sizes goroutine
// stacks only. Without the linker flag the system stack stays at wasm-ld's 64 KiB,
// and a batch that re-renders an island about 30 levels deep, or carries a JSON
// value about 105 levels deep, traps the runtime for good.
func TestTinyGoBuildArgsGiveTheSystemStackTheSizeOfAGoroutineStack(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")

	const want = "-ldflags=-extldflags=-zstack-size=262144"
	for name, args := range map[string][]string{
		"default":      tinyGoBuildArgs("runtime.wasm"),
		"islands only": tinyGoBuildArgs("runtime.wasm", "gosx_tiny_islands_only"),
		"core":         tinyGoBuildArgs("runtime.wasm", runtimeVariantBuildTags(runtimewasm.VariantCore)...),
		"engine":       tinyGoBuildArgs("runtime.wasm", runtimeVariantBuildTags(runtimewasm.VariantEngine)...),
		"collab":       tinyGoBuildArgs("runtime.wasm", runtimeVariantBuildTags(runtimewasm.VariantCollab)...),
		"full":         tinyGoBuildArgs("runtime.wasm", runtimeVariantBuildTags(runtimewasm.VariantFull)...),
	} {
		if !stringSliceContains(args, want) {
			t.Errorf("%s: expected %s in args: %v", name, want, args)
		}
	}

	// The two sizes move together: a goroutine stack of 512 KiB asks for a
	// system stack of 512 KiB.
	goroutineKiB, err := strconv.Atoi(strings.TrimSuffix(tinyGoGoroutineStackSize, "KB"))
	if err != nil {
		t.Fatalf("tinyGoGoroutineStackSize %q: %v", tinyGoGoroutineStackSize, err)
	}
	if tinyGoSystemStackBytes != goroutineKiB<<10 {
		t.Fatalf("system stack is %d bytes but goroutine stacks are %s", tinyGoSystemStackBytes, tinyGoGoroutineStackSize)
	}
}

// client/js/signal-batch.bench.mts --build runs tinygo itself. It has to link the
// stacks the shipped runtimes are linked with, or the soak measures a runtime
// that no page loads.
func TestSignalBatchBenchBuildsRuntimesWithTheStackFlagsOfTheShippedBuild(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "client", "js", "signal-batch.bench.mts"))
	if err != nil {
		t.Fatal(err)
	}
	var build string
	for _, line := range strings.Split(string(source), "\n") {
		if strings.Contains(line, `spawnSync("tinygo"`) {
			build = line
		}
	}
	if build == "" {
		t.Fatal("client/js/signal-batch.bench.mts no longer runs spawnSync(\"tinygo\", ...)")
	}
	for _, flag := range []string{"-stack-size=" + tinyGoGoroutineStackSize, tinyGoSystemStackFlag} {
		if !strings.Contains(build, `"`+flag+`"`) {
			t.Errorf("the bench's --build line lacks %s:\n%s", flag, build)
		}
	}
}

// The runtime clears scrubStackBytes of each goroutine stack when a call from
// JavaScript ends (client/wasm/stack_scrub_tinygo.go). That region must lie inside
// the stack, so it may take at most half of TinyGo's 64 KiB default and of the
// size this builder asks for.
func TestTinyGoStackScrubFitsInsideTheGoroutineStack(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "client", "wasm", "stack_scrub_tinygo.go"))
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`(?m)^const scrubStackBytes = (\d+) << 10$`).FindStringSubmatch(string(source))
	if match == nil {
		t.Fatal("client/wasm/stack_scrub_tinygo.go no longer declares `const scrubStackBytes = N << 10`")
	}
	scrubKiB, _ := strconv.Atoi(match[1])
	stackKiB, err := strconv.Atoi(strings.TrimSuffix(tinyGoGoroutineStackSize, "KB"))
	if err != nil {
		t.Fatalf("tinyGoGoroutineStackSize %q: %v", tinyGoGoroutineStackSize, err)
	}
	const tinyGoDefaultStackKiB = 64
	if scrubKiB*2 > tinyGoDefaultStackKiB || scrubKiB*2 > stackKiB {
		t.Fatalf("stack scrub of %d KiB is more than half of the %d KiB default or the %d KiB goroutine stack", scrubKiB, tinyGoDefaultStackKiB, stackKiB)
	}
}

func TestTinyGoBuildArgsCanKeepFullRuntime(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "1")

	args := tinyGoBuildArgs("runtime.wasm")
	if !stringSliceContains(args, "-tags=tinygo") {
		t.Fatalf("expected explicit TinyGo build tag in full runtime args: %v", args)
	}
	if stringSliceContains(args, "-tags=tinygo gosx_tiny_runtime") {
		t.Fatalf("did not expect slim TinyGo runtime tag in full runtime args: %v", args)
	}
	if !stringSliceContains(args, "-no-debug") {
		t.Fatalf("expected -no-debug in args: %v", args)
	}
	if !stringSliceContains(args, "-panic=trap") {
		t.Fatalf("expected -panic=trap in args: %v", args)
	}
}

func TestTinyGoBuildArgsAppendVariantTags(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")

	args := tinyGoBuildArgs("runtime.wasm", "gosx_tiny_islands_only")
	if !stringSliceContains(args, "-tags=tinygo gosx_tiny_runtime gosx_tiny_islands_only") {
		t.Fatalf("expected combined TinyGo runtime tags in args: %v", args)
	}
}

func TestAdvertisedRuntimeVariantBuildArgsUseExplicitProfiles(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")
	tests := []struct {
		variant runtimewasm.Variant
		want    string
	}{
		{runtimewasm.VariantCore, "gosx_tiny_runtime gosx_runtime_core"},
		{runtimewasm.VariantEngine, "gosx_tiny_runtime gosx_runtime_engine"},
		{runtimewasm.VariantCollab, "gosx_runtime_collab"},
		{runtimewasm.VariantFull, "gosx_runtime_full"},
	}
	for _, test := range tests {
		t.Run(string(test.variant), func(t *testing.T) {
			profile := runtimeVariantBuildTags(test.variant)
			goArgs := goWASMBuildArgs("runtime.wasm", profile...)
			if !stringSliceContains(goArgs, "-tags="+test.want) {
				t.Fatalf("standard-Go %s args = %v, want profile %q", test.variant, goArgs, test.want)
			}

			tinyArgs := tinyGoBuildArgs("runtime.wasm", profile...)
			if !stringSliceContains(tinyArgs, "-tags=tinygo "+test.want) {
				t.Fatalf("TinyGo %s args = %v, want profile %q", test.variant, tinyArgs, test.want)
			}
		})
	}
}

func TestRuntimeVariantProfilesMatchCompiledSourceFamiliesAndMasks(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")
	tests := []struct {
		variant runtimewasm.Variant
		mask    runtimewasm.FeatureMask
		want    []string
		reject  []string
	}{
		{
			variant: runtimewasm.VariantCore,
			mask:    runtimewasm.FeatureCore | runtimewasm.FeatureIslands,
			want:    []string{"runtime_variant_core.go", "engine_islands_only.go", "crdt_tiny.go", "highlight_tiny.go", "textlayout_tiny.go"},
			reject:  []string{"engine_full.go", "crdt_full.go", "highlight_full.go", "textlayout_full.go"},
		},
		{
			variant: runtimewasm.VariantEngine,
			mask:    runtimewasm.FeatureCore | runtimewasm.FeatureEngine | runtimewasm.FeatureScene3D | runtimewasm.FeatureIslands,
			want:    []string{"runtime_variant_engine.go", "engine_full.go", "crdt_tiny.go", "highlight_tiny.go", "textlayout_tiny.go"},
			reject:  []string{"engine_islands_only.go", "crdt_full.go", "highlight_full.go", "textlayout_full.go"},
		},
		{
			variant: runtimewasm.VariantCollab,
			mask:    runtimewasm.FeatureCore | runtimewasm.FeatureCollab | runtimewasm.FeatureIslands,
			want:    []string{"runtime_variant_collab.go", "engine_islands_only.go", "crdt_full.go", "highlight_tiny.go", "textlayout_tiny.go"},
			reject:  []string{"engine_full.go", "crdt_tiny.go", "highlight_full.go", "textlayout_full.go"},
		},
		{
			variant: runtimewasm.VariantFull,
			mask:    runtimewasm.FeatureCore | runtimewasm.FeatureEngine | runtimewasm.FeatureCollab | runtimewasm.FeatureScene3D | runtimewasm.FeatureIslands,
			want:    []string{"runtime_variant_full.go", "engine_full.go", "crdt_full.go", "highlight_full.go", "textlayout_full.go"},
			reject:  []string{"engine_islands_only.go", "crdt_tiny.go", "highlight_tiny.go", "textlayout_tiny.go"},
		},
	}

	for _, compiler := range []wasmCompiler{wasmCompilerGo, wasmCompilerTinyGo} {
		for _, test := range tests {
			t.Run(string(compiler)+"/"+string(test.variant), func(t *testing.T) {
				if got := runtimewasm.FeatureMaskForVariant(test.variant); got != test.mask {
					t.Fatalf("%s mask = 0x%x, want 0x%x", test.variant, got, test.mask)
				}
				tags := runtimeVariantBuildTags(test.variant)
				if compiler == wasmCompilerTinyGo {
					tags = tinyGoWASMTags(tags...)
				}
				files := goListRuntimeVariantFiles(t, tags)
				for _, name := range test.want {
					if !files[name] {
						t.Errorf("%s %s profile omitted %s (tags %v)", compiler, test.variant, name, tags)
					}
				}
				for _, name := range test.reject {
					if files[name] {
						t.Errorf("%s %s profile included incompatible %s (tags %v)", compiler, test.variant, name, tags)
					}
				}
			})
		}
	}
}

func goListRuntimeVariantFiles(t *testing.T, tags []string) map[string]bool {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "list", "-json", "-tags="+strings.Join(tags, " "), gosxModuleImportPath+"/client/wasm")
	cmd.Dir = root
	cmd.Env = setEnv(execEnvWithoutGoFlags(), "GOOS", "js")
	cmd.Env = setEnv(cmd.Env, "GOARCH", "wasm")
	cmd.Env = setEnv(cmd.Env, "GOWORK", "off")
	cmd.Env = setEnv(cmd.Env, "GOFLAGS", goModuleCommandFlags)
	body, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			t.Fatalf("go list runtime profile: %v\n%s", err, exitErr.Stderr)
		}
		t.Fatal(err)
	}
	var pkg struct {
		GoFiles []string
	}
	if err := json.Unmarshal(body, &pkg); err != nil {
		t.Fatalf("decode go list runtime profile: %v", err)
	}
	files := make(map[string]bool, len(pkg.GoFiles))
	for _, file := range pkg.GoFiles {
		files[file] = true
	}
	return files
}

func TestGoWASMBuildArgsAppendVariantTags(t *testing.T) {
	args := goWASMBuildArgs("runtime-islands.wasm", islandOnlyWASMTags(wasmCompilerGo)...)
	if !stringSliceContains(args, "-trimpath") {
		t.Fatalf("expected trimpath in args: %v", args)
	}
	if !stringSliceContains(args, "-ldflags=-s -w") {
		t.Fatalf("expected stripped linker flags in args: %v", args)
	}
	if !stringSliceContains(args, "-tags=gosx_tiny_runtime gosx_tiny_islands_only") {
		t.Fatalf("expected combined Go runtime tags in args: %v", args)
	}
	if !stringSliceContains(args, "m31labs.dev/gosx/client/wasm") {
		t.Fatalf("expected wasm package in args: %v", args)
	}
}

func TestTinyGoIslandOnlyTagsRelyOnTinyRuntimeDefault(t *testing.T) {
	args := islandOnlyWASMTags(wasmCompilerTinyGo)
	if stringSliceContains(args, "gosx_tiny_runtime") {
		t.Fatalf("did not expect duplicate TinyGo slim runtime tag: %v", args)
	}
	if !stringSliceContains(args, "gosx_tiny_islands_only") {
		t.Fatalf("expected islands-only tag: %v", args)
	}
}

func TestTinyGoWASMDependencyClosurePrunesHostShaderCompiler(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")

	packages, modules, err := tinyGoWASMDependencyClosure(".", tinyGoWASMTags()...)
	if err != nil {
		t.Fatal(err)
	}
	for _, pkg := range packages {
		if pkg.ImportPath == "m31labs.dev/gosx/scene" {
			t.Fatalf("TinyGo WASM closure unexpectedly includes host scene package: %+v", pkg)
		}
	}
	for _, module := range modules {
		if module.Path == "m31labs.dev/selena" {
			t.Fatalf("TinyGo WASM closure unexpectedly includes Selena: %+v", module)
		}
	}
}

// TestTinyGoWASMDependencyClosureExcludesGoTreeSitterAndGob is a regression
// pin for the R2 "unreachable" trap that fired on every /admin/editor load
// in production (sassafras / handoff-26-wasm-trap investigation).
//
// Root cause: engine/surface/lowering.go and ir/lower.go had no build
// constraint excluding them from the WASM client, even though both are
// host/build-time-only (their only callers — discover.go of the same package,
// compile.go, lsp/symbols.go — are all already `!js`/`!tinygo`). Importing
// either pulled github.com/odvcencio/gotreesitter (and its encoding/gob
// dependency, used by its embedded-grammar loader) into every TinyGo build
// of client/wasm. TinyGo's internal/reflectlite has a known gap —
// AssignableTo/Implements against a non-empty interface panics
// ("reflect: unimplemented: AssignableTo with interface") — that gob's
// type-info machinery (mustGetTypeInfo -> userType -> implementsInterface)
// trips during WASM boot, before any hydrate call. Combined with this
// build's `-panic=trap` TinyGo flag, that unrecoverable panic silently
// compiled to a bare `unreachable` WASM trap on every production page load.
//
// This test would have failed red before the fix (gotreesitter present as
// an external module dependency of the TinyGo client/wasm closure) and is
// green after (lowering.go is in engine/surface/surfacebuild now; see its and ir/lower.go's
// `!js`/`!tinygo` tags). tinyGoWASMDependencyClosure separates in-module
// gosx packages from external modules — gotreesitter is a third-party
// module (github.com/odvcencio/gotreesitter), so it shows up in the
// `modules` return value, not `packages` (which only reflects packages
// within m31labs.dev/gosx itself — see TestTinyGoWASMDependencyClosure
// PrunesHostShaderCompiler's m31labs.dev/selena check for the same
// pattern). encoding/gob is Go standard library, which
// tinyGoWASMDependencyClosure filters out of both return values entirely
// (`pkg.Standard` short-circuit) — gotreesitter's absence is what actually
// matters here, since gob only entered the graph transitively through it.
func TestTinyGoWASMDependencyClosureExcludesGoTreeSitterAndGob(t *testing.T) {
	t.Setenv("GOSX_TINYGO_FULL_RUNTIME", "")

	_, modules, err := tinyGoWASMDependencyClosure(".", tinyGoWASMTags()...)
	if err != nil {
		t.Fatal(err)
	}
	for _, module := range modules {
		if module.Path == "github.com/odvcencio/gotreesitter" {
			t.Fatalf("TinyGo WASM closure unexpectedly includes gotreesitter (R2 unreachable-trap regression — it drags in encoding/gob, which trips TinyGo's internal/reflectlite AssignableTo-with-interface gap): %+v", module)
		}
	}
}

func TestStandardGoWASMOptIsOptIn(t *testing.T) {
	t.Setenv("GOSX_GO_WASM_OPT", "")
	if standardGoWASMOptEnabled() {
		t.Fatal("did not expect standard Go wasm-opt by default")
	}
	t.Setenv("GOSX_GO_WASM_OPT", "1")
	if !standardGoWASMOptEnabled() {
		t.Fatal("expected standard Go wasm-opt when enabled")
	}
}

func stringSliceContains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
