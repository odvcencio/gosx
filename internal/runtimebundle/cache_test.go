package runtimebundle

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestRuntimeCacheReusesAndInvalidatesBuilds(t *testing.T) {
	root := t.TempDir()
	f := &fixture{dir: filepath.Join(root, "client/js"), t: t}
	if err := os.MkdirAll(f.path("bootstrap-src"), 0o755); err != nil {
		t.Fatal(err)
	}
	source := f.writeSource("runtime.ts", "window.fixtureRuntime = 1;\n")
	useOutputs(t, chunk("fixture.js", source))
	if err := os.WriteFile(f.path(chunksManifestRel), []byte(chunksManifestJSON()), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, LockPath)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, LockPath), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	cacheRoot := t.TempDir()
	cold, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if cold.Hit {
		t.Fatal("cold build was a hit")
	}
	info, err := os.Stat(filepath.Join(cold.Root, "complete.json"))
	if err != nil {
		t.Fatal(err)
	}
	// A hit counts as a use, so an entry in use never ages out.
	longAgo := time.Now().Add(-2 * cacheMaxAge)
	if err := os.Chtimes(cold.Root, longAgo, longAgo); err != nil {
		t.Fatal(err)
	}
	warm, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if !warm.Hit || warm.Root != cold.Root {
		t.Fatal("warm build did not reuse the cache")
	}
	if used, err := os.Stat(warm.Root); err != nil || time.Since(used.ModTime()) > cacheMaxAge {
		t.Fatalf("a hit did not mark the entry as used: %v", err)
	}
	after, err := os.Stat(filepath.Join(warm.Root, "complete.json"))
	if err != nil || !after.ModTime().Equal(info.ModTime()) {
		t.Fatal("warm cache was rewritten")
	}
	key, _, err := runtimeCacheKey(root, "builder-one")
	if err != nil {
		t.Fatal(err)
	}
	other, _, err := runtimeCacheKey(root, "builder-two")
	if err != nil || key == other {
		t.Fatal("builder version did not invalidate cache")
	}
	// A damaged artifact cannot be staged merely because a receipt exists.
	if err := os.WriteFile(filepath.Join(cold.Root, "client/js/fixture.js"), []byte("corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	repaired, err := CompileCached(root, cacheRoot)
	if err != nil || repaired.Hit {
		t.Fatalf("corruption was not rebuilt: %+v, %v", repaired, err)
	}
	f.overwrite(source, "window.fixtureRuntime = 2;\n")
	unused := filepath.Join(filepath.Dir(cold.Root), "unused")
	if err := os.MkdirAll(filepath.Join(unused, "client/js"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(unused, longAgo, longAgo); err != nil {
		t.Fatal(err)
	}
	changed, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	// Storing an entry removes the unused ones and keeps the recent ones.
	if _, err := os.Stat(unused); !os.IsNotExist(err) {
		t.Fatalf("an unused entry stayed in the cache: %v", err)
	}
	if _, err := os.Stat(cold.Root); err != nil {
		t.Fatalf("a recently used entry was removed: %v", err)
	}
	if changed.Hit || changed.Root == cold.Root {
		t.Fatal("source bytes did not invalidate cache")
	}
	// The selected module controls its inventory, even if the installed CLI
	// has never seen this additional output or source.
	extra := f.writeSource("extra.ts", "window.extraRuntime = 3;\n")
	outputs = append(outputs, chunk("extra.js", extra))
	if err := os.WriteFile(f.path(chunksManifestRel), []byte(chunksManifestJSON()), 0o644); err != nil {
		t.Fatal(err)
	}
	outputs = outputs[:len(outputs)-1]
	selected, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if selected.Hit || selected.Root == changed.Root {
		t.Fatal("module inventory did not invalidate cache")
	}
	if _, err := os.Stat(filepath.Join(selected.Root, "client/js/extra.js")); err != nil {
		t.Fatal("selected module output missing:", err)
	}
	// An invalid source must fail without publishing a partial cache.
	f.overwrite(source, "const broken: = ;")
	if _, err := CompileCached(root, cacheRoot); err == nil {
		t.Fatal("invalid TypeScript accepted")
	}
	t.Log("cold miss, warm hit, source/version invalidation, corruption repair and failed-build isolation passed")
}

// Two programs that link the same builder must share one cache entry, and a
// changed builder dependency must not reuse the old one.
func TestBuilderVersionDependsOnBuilderModulesOnly(t *testing.T) {
	esbuild := &debug.Module{Path: "github.com/evanw/esbuild", Version: "v1.0.0"}
	base := builderVersionWith([]*debug.Module{esbuild})
	if got := builderVersionWith([]*debug.Module{{Path: "example.com/unrelated", Version: "v1.0.0"}, esbuild}); got != base {
		t.Error("a module that the builder does not link changed the cache key")
	}
	for name, dep := range map[string]*debug.Module{
		"version":     {Path: esbuild.Path, Version: "v1.0.1"},
		"checksum":    {Path: esbuild.Path, Version: esbuild.Version, Sum: "h1:other"},
		"replacement": {Path: esbuild.Path, Version: esbuild.Version, Replace: &debug.Module{Path: "../esbuild"}},
	} {
		if builderVersionWith([]*debug.Module{dep}) == base {
			t.Errorf("another esbuild %s kept the cache key", name)
		}
	}
}

// Go before 1.28 records no modules in the test binary of a library package, such
// as this one, so there the key takes them from go.mod. Without that, tests keep
// the old bundle after a bundler update. The test takes the recorded modules
// away, so that it checks the same path on every Go version.
func TestRuntimeCacheInTestsFollowsGoMod(t *testing.T) {
	read := readBuildInfo
	readBuildInfo = func() (*debug.BuildInfo, bool) { return &debug.BuildInfo{}, true }
	t.Cleanup(func() { readBuildInfo = read })
	root, cacheRoot := t.TempDir(), t.TempDir()
	f := &fixture{dir: filepath.Join(root, "client/js"), t: t}
	for _, dir := range []string{f.path("bootstrap-src"), filepath.Dir(filepath.Join(root, LockPath))} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	useOutputs(t, chunk("fixture.js", f.writeSource("runtime.ts", "window.fixtureRuntime = 1;\n")))
	for path, data := range map[string]string{f.path(chunksManifestRel): chunksManifestJSON(), filepath.Join(root, LockPath): "{}"} {
		if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	compile := func(goMod string) CachedRuntime {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte(goMod), 0o644); err != nil {
			t.Fatal(err)
		}
		cached, err := CompileCached(root, cacheRoot)
		if err != nil {
			t.Fatal(err)
		}
		return cached
	}
	data, err := os.ReadFile(filepath.Join("..", "..", "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	goMod := string(data)
	compile(goMod)
	if !compile(goMod + "\nrequire example.com/unrelated v1.0.0\n").Hit {
		t.Error("a module that the builder does not link changed the cache key")
	}
	if compile(goMod + "\nreplace github.com/evanw/esbuild => ../esbuild\n").Hit {
		t.Error("an esbuild replacement kept the cache key")
	}
	// The real go.mod names every module that the builder links.
	for _, module := range builderModules {
		if module == "m31labs.dev/gosx" {
			continue // the module itself has no version in its go.mod
		}
		if updated := strings.Replace(goMod, module+" v", module+" v9", 1); updated == goMod {
			t.Errorf("go.mod does not name %s", module)
		} else if compile(updated).Hit {
			t.Errorf("another version of %s kept the cache key", module)
		}
	}
	// In a workspace a program can link another version than go.mod names.
	library := compile("require (\n\tgithub.com/evanw/esbuild v0.28.1\n)\n")
	program, _, err := runtimeCacheKey(root, builderVersionWith([]*debug.Module{{Path: "github.com/evanw/esbuild", Version: "v0.28.1"}}))
	if err != nil || filepath.Base(library.Root) == program {
		t.Errorf("the test binary of a library shares its cache key with a program: %v", err)
	}
}

func TestBuilderModulesListEveryLinkedModule(t *testing.T) {
	cmd := exec.Command("go", "list", "-deps", "-f", "{{with .Module}}{{.Path}}{{end}}", ".")
	cmd.Env = append(os.Environ(), "GOWORK=off")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	linked := strings.Fields(string(out))
	slices.Sort(linked)
	if linked = slices.Compact(linked); !slices.Equal(linked, builderModules) {
		t.Fatalf("this package links %v, builderModules is %v", linked, builderModules)
	}
}
