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

// Go records no modules in the test binary of a library package, such as this
// one, so there the key takes them from go.mod. Without that, tests keep the old
// bundle after a bundler update.
func TestBuilderVersionInTestsFollowsGoMod(t *testing.T) {
	root := t.TempDir()
	version := func(goMod string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte(goMod), 0o644); err != nil {
			t.Fatal(err)
		}
		return builderVersion(root)
	}
	const goMod = "module m31labs.dev/gosx\n\nrequire (\n\tgithub.com/evanw/esbuild v0.28.1\n\texample.com/unrelated v1.0.0\n)\n"
	base := version(goMod)
	if version(strings.Replace(goMod, "unrelated v1.0.0", "unrelated v1.1.0", 1)) != base {
		t.Error("a module that the builder does not link changed the cache key")
	}
	if version(strings.Replace(goMod, "v0.28.1", "v0.28.2", 1)) == base {
		t.Error("another esbuild version kept the cache key")
	}
	if version(goMod+"\nreplace github.com/evanw/esbuild => ../esbuild\n") == base {
		t.Error("an esbuild replacement kept the cache key")
	}
	if builderVersionWith([]*debug.Module{{Path: "github.com/evanw/esbuild", Version: "v0.28.1"}}) == base {
		t.Error("the test binary of a library shares its cache key with a program")
	}

	// The real go.mod names every module that the builder links.
	data, err := os.ReadFile(filepath.Join("..", "..", "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	var named []string
	for _, module := range requiredModules(string(data)) {
		named = append(named, module.Path)
	}
	slices.Sort(named)
	if named = slices.Compact(named); !slices.Equal(named, builderModules) {
		t.Fatalf("go.mod names %v, builderModules is %v", named, builderModules)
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
