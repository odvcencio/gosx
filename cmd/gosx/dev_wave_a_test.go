package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnsureCachedDevRuntimeWASMSkipsRecompileOnCacheHit(t *testing.T) {
	dir := t.TempDir()
	buildDir := filepath.Join(dir, "build")
	if err := os.MkdirAll(buildDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cacheBase := t.TempDir()
	origUserCacheDir := userCacheDir
	userCacheDir = func() (string, error) { return cacheBase, nil }
	t.Cleanup(func() { userCacheDir = origUserCacheDir })

	gosxRoot := testRepoRoot(t)
	wasmPath := filepath.Join(buildDir, "gosx-runtime.wasm")

	// Minimal valid go.mod referencing local GoSX so ensureWASMRuntimeDependencies succeeds on cold cache.
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/cache-test\n\ngo 1.25\nrequire m31labs.dev/gosx v0.57.5\n")
	addLocalGoSXReplace(t, dir)
	mustWriteFile(t, filepath.Join(dir, "main.go"), "package main\nfunc main() {}\n")
	tidyModule(t, dir)

	origBuild := buildRuntimeWASMFunc
	t.Cleanup(func() { buildRuntimeWASMFunc = origBuild })

	builds := 0
	fakeWASM := []byte("\x00asm\x01\x00\x00\x00fake-runtime")
	buildRuntimeWASMFunc = func(_ string, out string) error {
		builds++
		return os.WriteFile(out, fakeWASM, 0o644)
	}

	if err := ensureCachedDevRuntimeWASM(dir, gosxRoot, wasmPath); err != nil {
		t.Fatal(err)
	}
	if builds != 1 {
		t.Fatalf("expected 1 build on cold cache, got %d", builds)
	}

	// Second call with unchanged gosxRoot and valid build/gosx-runtime.wasm must skip compile.
	if err := ensureCachedDevRuntimeWASM(dir, gosxRoot, wasmPath); err != nil {
		t.Fatal(err)
	}
	if builds != 1 {
		t.Fatalf("expected local cache hit to skip compile, got %d builds", builds)
	}

	// Remove build/gosx-runtime.wasm: shared user cache must restore it without recompiling.
	if err := os.Remove(wasmPath); err != nil {
		t.Fatal(err)
	}
	if err := ensureCachedDevRuntimeWASM(dir, gosxRoot, wasmPath); err != nil {
		t.Fatal(err)
	}
	if builds != 1 {
		t.Fatalf("expected shared user cache hit to skip compile, got %d builds", builds)
	}
	got, err := os.ReadFile(wasmPath)
	if err != nil || string(got) != string(fakeWASM) {
		t.Fatalf("restored wasm mismatch: %q, %v", got, err)
	}
}

func TestDevInspectorDisabledEnvAndOptions(t *testing.T) {
	if devInspectorDisabled(DevOptions{}) {
		t.Fatal("Inspector should be enabled by default")
	}
	if !devInspectorDisabled(DevOptions{DisableInspector: true}) {
		t.Fatal("DisableInspector option should opt out")
	}
	t.Setenv("GOSX_NO_INSPECTOR", "1")
	if !devInspectorDisabled(DevOptions{}) {
		t.Fatal("GOSX_NO_INSPECTOR=1 should opt out")
	}
	t.Setenv("GOSX_NO_INSPECTOR", "")
	t.Setenv("GOSX_DEV_INSPECTOR", "0")
	if !devInspectorDisabled(DevOptions{}) {
		t.Fatal("GOSX_DEV_INSPECTOR=0 should opt out")
	}
}

func TestBuildDevGoWASMWritesManifestAndPrunesStaleHashes(t *testing.T) {
	if raceDetectorEnabled {
		t.Skip("compiler subprocesses are covered by the non-race CLI partition")
	}
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/gowasm-dev\n\ngo 1.25\n")
	mustWriteFile(t, filepath.Join(dir, "cmd", "game", "main.go"), "package main\nfunc main() {}\n")
	stale := filepath.Join(dir, "dist", "assets", "go-wasm", "game.deadbeef.wasm")
	mustWriteFile(t, stale, "\x00asm\x01\x00\x00\x00stale")

	if err := buildDevGoWASM(dir, map[string]string{"game": "./cmd/game"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("expected stale hashed wasm %s to be pruned, stat err=%v", stale, err)
	}
	manifestBytes, err := os.ReadFile(filepath.Join(dir, "dist", "build.json"))
	if err != nil || !strings.Contains(string(manifestBytes), `"game"`) {
		t.Fatalf("expected dist/build.json with game GoWASM entry, got %q, %v", string(manifestBytes), err)
	}
}
