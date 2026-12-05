package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/vendorlock"
)

// useVendorCache gives a test an empty runtime cache and returns the number of
// downloads the stand-in server has served since the test started.
func useVendorCache(t *testing.T) func() int32 {
	t.Helper()
	t.Setenv(runtimeCacheEnv, t.TempDir())
	start := testVendorHits.Load()
	return func() int32 { return testVendorHits.Load() - start }
}

func testHLSVersionDir(out string) string {
	return filepath.Join(out, "vendor", "hls.js-"+testVendorVersion)
}

func TestVendorHLSColdThenWarmCacheDownloadsOnce(t *testing.T) {
	hits := useVendorCache(t)
	out := t.TempDir()
	path, err := stageVendoredHLS(false, out)
	if err != nil {
		t.Fatal(err)
	}
	if hits() != 1 {
		t.Fatalf("cold cache downloads = %d, want 1", hits())
	}
	cache, _ := runtimeCacheRoot()
	if want := filepath.Join(cache, "vendor", "hls.js-"+testVendorVersion, "hls.min.js"); path != want {
		t.Fatalf("path %s, want cache layout %s", path, want)
	}
	for _, name := range []string{"hls.min.js", "LICENSE"} {
		if _, err := os.Stat(filepath.Join(testHLSVersionDir(out), name)); err != nil {
			t.Fatalf("staged %s: %v", name, err)
		}
	}
	if _, err := stageVendoredHLS(false, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if hits() != 1 {
		t.Fatalf("warm cache downloaded again: %d", hits())
	}
}

func TestVendorDigestMismatchFailsBuildStep(t *testing.T) {
	useVendorCache(t)
	real := vendorLockSource
	t.Cleanup(func() { vendorLockSource = real })
	vendorLockSource = func() (vendorlock.Lock, error) {
		lock, err := real()
		if err != nil {
			return lock, err
		}
		pkgs := append([]vendorlock.Package(nil), lock.Packages...)
		for i := range pkgs {
			pkgs[i].SHA256 = strings.Repeat("0", 64)
		}
		lock.Packages = pkgs
		return lock, nil
	}
	_, err := stageVendoredHLS(false, t.TempDir())
	if err == nil || !strings.Contains(err.Error(), "failed integrity verification") {
		t.Fatalf("want an integrity error, got %v", err)
	}
}

func TestOfflineVendorHitUsesCacheAndMissFailsClearly(t *testing.T) {
	hits := useVendorCache(t)
	_, err := stageVendoredHLS(true, t.TempDir())
	if err == nil || !strings.Contains(err.Error(), "--offline") || !strings.Contains(err.Error(), "hls.js") {
		t.Fatalf("offline miss: want a clear --offline error naming hls.js, got %v", err)
	}
	if hits() != 0 {
		t.Fatal("offline miss reached the network")
	}
	if _, err := stageVendoredHLS(false, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	before := hits()
	if _, err := stageVendoredHLS(true, t.TempDir()); err != nil {
		t.Fatalf("offline with a warm cache: %v", err)
	}
	if hits() != before {
		t.Fatal("offline hit downloaded")
	}
}

func TestVendorGameboyFetchedOnlyWhenProjectImportsIt(t *testing.T) {
	hits := useVendorCache(t)
	plain := t.TempDir()
	mustWriteFile(t, filepath.Join(plain, "main.go"), "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println() }\n")
	out := t.TempDir()
	if err := stageProjectVendored(plain, out, false); err != nil {
		t.Fatal(err)
	}
	if hits() != 0 {
		t.Fatalf("an app without gameboy downloaded %d archives", hits())
	}
	if _, err := os.Stat(filepath.Join(out, "vendor")); err == nil {
		t.Fatal("an app without gameboy got a vendor folder")
	}

	game := t.TempDir()
	mustWriteFile(t, filepath.Join(game, "main.go"), "package main\n\nimport \"m31labs.dev/gosx/gameboy\"\n\nvar _ = gameboy.Install\n\nfunc main() {}\n")
	out = t.TempDir()
	if err := stageProjectVendored(game, out, false); err != nil {
		t.Fatal(err)
	}
	if hits() != 1 {
		t.Fatalf("gameboy app downloads = %d, want 1", hits())
	}
	dir := filepath.Join(out, "vendor", "boytacean-"+testVendorVersion)
	for _, name := range []string{"boytacean.js", "boytacean_bg.wasm", "LICENSE"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("staged %s: %v", name, err)
		}
	}
	// A test file import does not select the package.
	testOnly := t.TempDir()
	mustWriteFile(t, filepath.Join(testOnly, "x_test.go"), "package main\n\nimport _ \"m31labs.dev/gosx/gameboy\"\n")
	if got, err := projectImports(testOnly, "m31labs.dev/gosx/gameboy"); err != nil || got {
		t.Fatalf("test-only import selected boytacean: %v %v", got, err)
	}
}

func TestVendorOfflineGameboyMissFailsClearly(t *testing.T) {
	useVendorCache(t)
	game := t.TempDir()
	mustWriteFile(t, filepath.Join(game, "main.go"), "package main\n\nimport \"m31labs.dev/gosx/gameboy\"\n\nvar _ = gameboy.Install\n\nfunc main() {}\n")
	err := stageProjectVendored(game, t.TempDir(), true)
	if err == nil || !strings.Contains(err.Error(), "boytacean") || !strings.Contains(err.Error(), "--offline") {
		t.Fatalf("want an --offline error naming boytacean, got %v", err)
	}
}

func TestVideoRoleExcludedFetchesNoHLS(t *testing.T) {
	hits := useVendorCache(t)
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{"build":{"runtime":{"exclude":["video"]}}}`)
	cfg, err := loadProjectConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	path, err := stageBuildVendored(cfg, dir, out, true) // offline: a fetch would fail
	if err != nil || path != "" {
		t.Fatalf("video excluded: path %q err %v", path, err)
	}
	if hits() != 0 {
		t.Fatal("excluded video role downloaded hls.js")
	}
	if _, err := os.Stat(filepath.Join(out, "vendor")); err == nil {
		t.Fatal("excluded video role staged a vendor folder")
	}
	// Without the exclusion the same offline build must fail on the cold cache.
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{}`)
	cfg, _ = loadProjectConfig(dir)
	if _, err := stageBuildVendored(cfg, dir, out, true); err == nil {
		t.Fatal("offline cold build with video enabled must fail")
	}
}
