package runtimebundle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/gzip"
)

// compile builds one fixture chunk the way the runtime cache does and returns
// the bytes the browser would receive.
func compile(t *testing.T, f *fixture, name string, debug bool) builtBundle {
	t.Helper()
	for _, entry := range outputs {
		if entry.name == name {
			built, err := buildBundle(f.dir, entry, "esbuild", debug)
			if err != nil {
				t.Fatalf("compile %s: %v", name, err)
			}
			return built
		}
	}
	t.Fatalf("no output %s", name)
	return builtBundle{}
}

// assertDebugAndReleaseMaps compiles each entry in debug and release mode
// and checks the debug map is restored while the release map is dropped
// (except for the compute entry, which keeps its composed map).
func assertDebugAndReleaseMaps(t *testing.T, f *fixture, src string, entries []output) {
	t.Helper()
	for _, entry := range entries {
		built := compile(t, f, entry.name, true)
		var sourceMap struct {
			Sources  []string `json:"sources"`
			Mappings string   `json:"mappings"`
		}
		if err := json.Unmarshal([]byte(built.m), &sourceMap); err != nil {
			t.Fatal(err)
		}
		if len(sourceMap.Sources) != 1 || sourceMap.Sources[0] != src || sourceMap.Mappings == "" {
			t.Fatalf("debug map for %s lost its authored source: %+v", entry.name, sourceMap)
		}
		if !strings.Contains(built.code, "sourceMappingURL="+entry.name+".map") {
			t.Fatalf("debug bundle %s does not advertise its map", entry.name)
		}
	}
	for _, entry := range entries {
		built := compile(t, f, entry.name, false)
		if entry.name == "bootstrap-feature-scene3d-compute.js" {
			var sourceMap struct {
				Sources  []string `json:"sources"`
				Mappings string   `json:"mappings"`
			}
			if err := json.Unmarshal([]byte(built.m), &sourceMap); err != nil {
				t.Fatal(err)
			}
			if len(sourceMap.Sources) != 1 || sourceMap.Sources[0] != src || sourceMap.Mappings == "" {
				t.Fatalf("compute release lost its composed source map: %+v", sourceMap)
			}
			continue
		}
		if built.m != "" {
			t.Fatalf("release built a map for %s", entry.name)
		}
		if strings.Contains(built.code, "sourceMappingURL") {
			t.Fatalf("release %s advertises an invalid map", entry.name)
		}
	}
}

func TestSceneReleaseDropsMapsAndDebugRestoresComposedMaps(t *testing.T) {
	f := newFixture(t)
	src := f.writeSource("scene.js", "(function () {\n  const scale = 2;\n  window.__gosx_map_test = function(value) { return value * scale; };\n})();\n")
	entries := []output{
		chunk("bootstrap-feature-scene3d.js", src),
		chunk("bootstrap-feature-scene3d-webgl.js", src),
		chunk("bootstrap-feature-scene3d-webgpu.js", src),
		chunk("bootstrap-feature-scene3d-compute.js", src),
		chunk("bootstrap-feature-scene3d-postfx-webgpu.js", src),
	}
	useOutputs(t, entries...)
	assertDebugAndReleaseMaps(t, f, src, entries)
	// A build writes none of them: bundles and maps are not committed.
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if present := checkedInFiles(f.path(entry.name)); len(present) != 0 {
			t.Fatalf("build wrote %v", present)
		}
	}
}

// TestSceneReleaseDropsMapsAndDebugRestoresComposedMapsSynthetic covers the
// synthetic scene3d chunks and the core bootstrap bundles with the same
// debug/release compile checks. These fake chunks are not run through
// runTool: their names are not part of the production fixture set and would
// fail its closure symbol ownership checks.
func TestSceneReleaseDropsMapsAndDebugRestoresComposedMapsSynthetic(t *testing.T) {
	f := newFixture(t)
	src := f.writeSource("scene.js", "(function () {\n  const scale = 2;\n  window.__gosx_map_test = function(value) { return value * scale; };\n})();\n")
	entries := []output{
		chunk("bootstrap.js", src),
		chunk("bootstrap-runtime.js", src),
		chunk("bootstrap-lite.js", src),
		chunk("bootstrap-feature-engines.js", src),
		chunk("bootstrap-feature-hubs.js", src),
		chunk("bootstrap-feature-scene3d-deformable.js", src),
		chunk("bootstrap-feature-scene3d-gltf.js", src),
		chunk("bootstrap-feature-scene3d-animation.js", src),
		chunk("bootstrap-feature-scene3d-webgpu-crowd.js", src),
		chunk("bootstrap-feature-scene3d-command.js", src),
		chunk("bootstrap-feature-scene3d-crowd.js", src),
		chunk("bootstrap-feature-scene3d-ocean-fft.js", src),
		chunk("bootstrap-feature-scene3d-animation-graph.js", src),
		chunk("bootstrap-feature-scene3d-terrain.js", src),
	}
	useOutputs(t, entries...)
	assertDebugAndReleaseMaps(t, f, src, entries)
}

// build_test.go covers the build itself: what --check calls stale, what the
// compressed sidecars must hold, and whether one run of the build is
// reproducible.
//
// This tool writes every shipped client bundle. A defect here corrupts
// bootstrap.js, bootstrap-lite.js, bootstrap-runtime.js, every
// bootstrap-feature-*.js, and each .br, .gz and .map sibling. `make test-js`
// only ran the tool in --check mode, which detects staleness but not wrongness.

// buildFixture writes two synthetic chunks and returns the fixture. One chunk
// is large and repetitive, so both compressors beat it and the sidecar tests
// have sidecars to inspect.
func buildFixture(t *testing.T) (*fixture, string, string) {
	t.Helper()
	f := newFixture(t)
	head := f.writeSource("10-head.js", "(function () {\n  \"use strict\";\n")
	body := f.writeSource("20-body.js", compressibleSource("fixtureHelper", 200))
	tail := f.writeSource("30-tail.js", "  window.__gosx_fixture = fixtureHelper0(1, 2);\n})();\n")
	small := f.writeSource("40-small.js", "(function () {\n  window.__gosx_small = 1;\n})();\n")

	large := chunk("fixture-large.js", head, body, tail)
	tiny := chunk("fixture-small.js", small)
	useOutputs(t, large, tiny)
	return f, large.name, tiny.name
}

func gunzip(t *testing.T, raw []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("open gzip stream: %v", err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read gzip stream: %v", err)
	}
	return out
}

func unbrotli(t *testing.T, raw []byte) []byte {
	t.Helper()
	out, err := io.ReadAll(brotli.NewReader(bytes.NewReader(raw)))
	if err != nil {
		t.Fatalf("read brotli stream: %v", err)
	}
	return out
}

// TestBuildCompilesBundlesWithoutWritingThem states what one build produces:
// no bundle, map or sidecar in client/js, one chunk manifest, and a lock that
// records the digest and size of each compiled output.
func TestBuildCompilesBundlesWithoutWritingThem(t *testing.T) {
	f, large, small := buildFixture(t)

	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("build: %v", err)
	}
	for _, name := range []string{large, small} {
		if present := checkedInFiles(f.path(name)); len(present) != 0 {
			t.Errorf("build wrote %v; bundles are compiled, not committed", present)
		}
	}
	if _, err := os.Stat(f.path(chunksManifestRel)); err != nil {
		t.Errorf("build wrote no chunk manifest: %v", err)
	}

	built := compile(t, f, large, false)
	code := []byte(built.code)
	if len(code) == 0 {
		t.Fatal("build compiled an empty bundle")
	}
	if !bytes.HasSuffix(code, []byte("\n")) {
		t.Error("bundle does not end with a newline; the retired Node pipeline always ended with one")
	}
	if !strings.Contains(built.code, "__gosx_fixture") {
		t.Error("bundle lost the tail source")
	}
	if bytes.Contains(code, []byte("one line of prose that repeats")) {
		t.Error("bundle kept a comment; the build must drop comment-only lines")
	}

	lockData, err := os.ReadFile(filepath.Join(f.dir, "../runtime/bundle.lock.json"))
	if err != nil {
		t.Fatalf("build wrote no lock: %v", err)
	}
	var lock BundleLock
	if err := json.Unmarshal(lockData, &lock); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(code)
	found := false
	for _, out := range lock.Outputs {
		if out.Path != "client/js/"+large {
			continue
		}
		found = true
		if !out.BuildOnly || out.SHA256 != hex.EncodeToString(sum[:]) || out.Size != int64(len(code)) || out.GzipSize != 0 || out.BrotliSize != 0 {
			t.Errorf("lock entry does not describe the compiled bundle: %+v", out)
		}
	}
	if !found {
		t.Errorf("lock does not list %s", large)
	}
}

// TestBuildRemovesCheckedInBundleFiles proves the build cleans up. A bundle,
// map or sidecar left from an earlier build would be served in place of the
// compiled output.
func TestBuildRemovesCheckedInBundleFiles(t *testing.T) {
	f, large, small := buildFixture(t)
	var planted []string
	for _, name := range []string{large, small} {
		for _, suffix := range []string{"", ".map", ".gz", ".br"} {
			path := f.path(name + suffix)
			if err := os.WriteFile(path, []byte("left from an earlier build"), 0o644); err != nil {
				t.Fatal(err)
			}
			planted = append(planted, path)
		}
	}
	err := runTool(t, "-dir", f.dir, "--check")
	if err == nil || !strings.Contains(err.Error(), large) || !strings.Contains(err.Error(), "not committed") {
		t.Fatalf("--check accepted committed bundle files, or did not name them: %v", err)
	}
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("build: %v", err)
	}
	for _, path := range planted {
		if _, err := os.Stat(path); err == nil {
			t.Errorf("build kept %s", path)
		}
	}
}

// TestBuildIsReproducible proves two runs over one source tree agree byte for
// byte. The lock records each compiled digest, so a build that changed bytes
// without a source change would make every --check run report a false staleness.
func TestBuildIsReproducible(t *testing.T) {
	f, large, _ := buildFixture(t)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("first build: %v", err)
	}
	first := map[string][]byte{chunksManifestRel: f.read(chunksManifestRel)}
	lockPath := "../runtime/bundle.lock.json"
	first[lockPath] = f.read(lockPath)
	code := compile(t, f, large, false)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("second build: %v", err)
	}
	for rel, want := range first {
		if got := f.read(rel); !bytes.Equal(got, want) {
			t.Errorf("%s changed between two builds of the same sources (%d bytes then %d)", rel, len(want), len(got))
		}
	}
	if again := compile(t, f, large, false); again.code != code.code || again.m != code.m {
		t.Error("the compiled bundle changed between two builds of the same sources")
	}
}

// TestCheckIsCleanAfterABuild is the baseline for every staleness case below.
func TestCheckIsCleanAfterABuild(t *testing.T) {
	f, _, _ := buildFixture(t)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("build: %v", err)
	}
	if err := runTool(t, "-dir", f.dir, "--check"); err != nil {
		t.Fatalf("--check reports stale right after a build: %v", err)
	}
}

// TestCheckReportsStaleWhenASourceChanges is the case the gate exists for. The
// compiled digest changes, so the committed lock no longer matches.
func TestCheckReportsStaleWhenASourceChanges(t *testing.T) {
	f, _, _ := buildFixture(t)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("build: %v", err)
	}

	f.appendSource("bootstrap-src/20-body.js", "  function addedAfterTheBuild() { return 7; }\n")

	err := runTool(t, "-dir", f.dir, "--check")
	if err == nil {
		t.Fatal("--check passed after a source file changed")
	}
	for _, part := range []string{"lock is stale", "bootstrap-src/20-body.js", "fixture-large.js", "client/js/testdata/perf-loader"} {
		if !strings.Contains(err.Error(), part) {
			t.Errorf("missing %q in %v", part, err)
		}
	}
	if strings.Contains(err.Error(), "fixture-small.js") {
		t.Errorf("unaffected bundle reported as stale: %v", err)
	}

	// A rebuild must clear it. This is the second half of the contract: the gate
	// tells a reader to run the build, so the build has to satisfy the gate.
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("rebuild: %v", err)
	}
	if err := runTool(t, "-dir", f.dir, "--check"); err != nil {
		t.Fatalf("--check still reports stale after the rebuild: %v", err)
	}
}

// TestCheckReportsStaleForEachArtifactClass walks the committed artifacts the
// gate guards: the chunk manifest, the lock, and any bundle file that someone
// commits again.
func TestCheckReportsStaleForEachArtifactClass(t *testing.T) {
	cases := []struct {
		name    string
		damage  func(f *fixture, large string)
		wantHit string
	}{
		{
			name:    "committed bundle code",
			damage:  func(f *fixture, large string) { f.overwrite(large, "// committed\n") },
			wantHit: "fixture-large.js",
		},
		{
			name:    "committed source map",
			damage:  func(f *fixture, large string) { f.overwrite(large+".map", "{}") },
			wantHit: "fixture-large.js",
		},
		{
			name:    "committed gzip sidecar",
			damage:  func(f *fixture, large string) { f.overwrite(large+".gz", "not a gzip stream") },
			wantHit: "fixture-large.js",
		},
		{
			name:    "committed brotli sidecar",
			damage:  func(f *fixture, large string) { f.overwrite(large+".br", "not brotli") },
			wantHit: "fixture-large.js",
		},
		{
			name:    "chunk manifest",
			damage:  func(f *fixture, large string) { f.remove(chunksManifestRel) },
			wantHit: chunksManifestRel,
		},
		{
			name:    "lock",
			damage:  func(f *fixture, large string) { f.overwrite("../runtime/bundle.lock.json", "{}\n") },
			wantHit: "lock is stale",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f, large, _ := buildFixture(t)
			if err := runTool(t, "-dir", f.dir); err != nil {
				t.Fatalf("build: %v", err)
			}
			tc.damage(f, large)
			err := runTool(t, "-dir", f.dir, "--check")
			if err == nil {
				t.Fatalf("--check passed with a damaged %s", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantHit) {
				t.Errorf("--check does not name %s; got: %v", tc.wantHit, err)
			}
		})
	}
}

// TestCheckWritesNothing proves the gate is read only. CI runs it on a checkout
// and then trusts `git status`, so a --check run that touched a file would
// report a false diff, or hide a real one.
func TestCheckWritesNothing(t *testing.T) {
	f, large, _ := buildFixture(t)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("build: %v", err)
	}
	lockPath := "../runtime/bundle.lock.json"
	before := map[string][]byte{chunksManifestRel: f.read(chunksManifestRel), lockPath: f.read(lockPath)}
	f.appendSource("bootstrap-src/20-body.js", "  function addedAfterTheBuild() { return 7; }\n")
	if err := runTool(t, "-dir", f.dir, "--check"); err == nil {
		t.Fatal("--check passed after a source change")
	}
	for rel, want := range before {
		if got := f.read(rel); !bytes.Equal(got, want) {
			t.Errorf("--check rewrote %s; the gate must not write", rel)
		}
	}
	if present := checkedInFiles(f.path(large)); len(present) != 0 {
		t.Errorf("--check wrote %v", present)
	}
}

// TestChunkManifestListsEveryChunkAndSource pins the machine-readable manifest.
// The JS size gates and the acorn cross-check read chunks.json, so a manifest
// that drifts from the table sends those tools at the wrong file list.
func TestChunkManifestListsEveryChunkAndSource(t *testing.T) {
	f, large, small := buildFixture(t)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatalf("build: %v", err)
	}
	manifest := string(f.read(chunksManifestRel))
	for _, want := range []string{large, small, "bootstrap-src/20-body.js", "bootstrap-src/40-small.js"} {
		if !strings.Contains(manifest, want) {
			t.Errorf("chunks.json does not list %q", want)
		}
	}
	if manifest != chunksManifestJSON() {
		t.Error("the written chunks.json differs from chunksManifestJSON()")
	}
}

// TestShippedManifestMatchesTheChunkTable checks the committed chunks.json
// against the table in the source. --check covers this too. The test states it
// so `go test` alone catches a hand edit of the generated file.
func TestShippedManifestMatchesTheChunkTable(t *testing.T) {
	dir := shippedClientJS(t)
	committed, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(chunksManifestRel)))
	if err != nil {
		t.Fatalf("read committed chunks.json: %v", err)
	}
	if string(committed) != chunksManifestJSON() {
		t.Error("committed client/js/bootstrap-src/chunks.json is stale; run `go run ./cmd/buildbootstrap`")
	}
}

// TestShippedSourceFilesAllExist proves every path in the chunk table resolves.
// A renamed source file must fail here, not produce a shorter bundle.
func TestShippedSourceFilesAllExist(t *testing.T) {
	dir := shippedClientJS(t)
	for _, entry := range outputs {
		for _, src := range entry.sources {
			if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(src.rel))); err != nil {
				t.Errorf("chunk %s names %s, which does not exist: %v", entry.name, src.rel, err)
			}
		}
	}
}

// TestNoBundleFilesAreCommitted checks the shipped client/js directory. The
// CLI compiles every bundle into its runtime cache, so none of them, and no
// source map or sidecar, may sit in the tree. --check says the same; this
// states it for `go test` alone.
func TestNoBundleFilesAreCommitted(t *testing.T) {
	dir := shippedClientJS(t)
	for _, entry := range outputs {
		if present := checkedInFiles(filepath.Join(dir, entry.name)); len(present) != 0 {
			t.Errorf("%s: committed files %v", entry.name, present)
		}
	}
}

// TestEmitWritesBundlesOutsideClientJS covers the release packager's input:
// -emit writes each bundle, map and sidecar to another directory, decodes back
// to the compiled bundle, and leaves client/js untouched.
func TestEmitWritesBundlesOutsideClientJS(t *testing.T) {
	f, large, small := buildFixture(t)
	out := filepath.Join(t.TempDir(), "emitted")
	if err := runTool(t, "-dir", f.dir, "-emit", out); err != nil {
		t.Fatalf("emit: %v", err)
	}
	code, err := os.ReadFile(filepath.Join(out, large))
	if err != nil {
		t.Fatal(err)
	}
	if string(code) != compile(t, f, large, false).code {
		t.Error("emitted bundle differs from the compiled bundle")
	}
	if _, err := os.Stat(filepath.Join(out, small)); err != nil {
		t.Errorf("emit wrote no %s: %v", small, err)
	}
	if _, err := os.Stat(filepath.Join(out, large+".map")); err != nil {
		t.Errorf("emit wrote no source map: %v", err)
	}
	gz, err := os.ReadFile(filepath.Join(out, large+".gz"))
	if err != nil || !bytes.Equal(gunzip(t, gz), code) {
		t.Errorf("emitted gzip sidecar does not decode to the bundle: %v", err)
	}
	br, err := os.ReadFile(filepath.Join(out, large+".br"))
	if err != nil || !bytes.Equal(unbrotli(t, br), code) {
		t.Errorf("emitted brotli sidecar does not decode to the bundle: %v", err)
	}
	for _, name := range []string{large, small} {
		if present := checkedInFiles(f.path(name)); len(present) != 0 {
			t.Errorf("emit wrote %v into the source directory", present)
		}
	}
}

func TestClassicMTSChunksHaveNoRawExports(t *testing.T) {
	dir := shippedClientJS(t)
	rawExportRE := regexp.MustCompile(`(^|[;\n\}])[ \t]*export[ \t]+`)
	targets := map[string]bool{
		"bootstrap-feature-scene3d-sw-raster.js":         true,
		"bootstrap-feature-scene3d-visbuffer-tile.js":    true,
		"bootstrap-feature-scene3d-radiance-cascades.js": true,
		"bootstrap-feature-scene3d-optics.js":            true,
		"bootstrap-feature-scene3d-planar-reflector.js":  true,
		"bootstrap-feature-scene3d-studio-ibl.js":        true,
	}
	seen := 0
	for _, entry := range outputs {
		if !targets[entry.name] {
			continue
		}
		seen++
		built, err := buildCompactedTypeScriptChunkWithMap(dir, entry, false)
		if err != nil {
			t.Fatalf("build %s: %v", entry.name, err)
		}
		if loc := rawExportRE.FindStringIndex(built.code); loc != nil {
			start := loc[0] - 20
			if start < 0 {
				start = 0
			}
			end := loc[1] + 40
			if end > len(built.code) {
				end = len(built.code)
			}
			t.Fatalf("%s leaked raw ES export syntax: %q", entry.name, built.code[start:end])
		}
	}
	if seen != len(targets) {
		t.Fatalf("checked %d classic .mts chunks, want %d", seen, len(targets))
	}
}
