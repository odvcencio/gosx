package main

import (
	"context"
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"m31labs.dev/gosx/internal/vendorlock"
)

// vendorLockSource and newVendorFetcher are variables so tests can point the
// lock at an httptest server. Production reads the lock embedded in the binary
// and downloads over HTTPS.
var (
	vendorLockSource = vendorlock.Embedded
	newVendorFetcher = func(offline bool) vendorlock.Fetcher {
		if offline {
			return vendorlock.OfflineFetcher{}
		}
		return vendorlock.NewHTTPFetcher()
	}
)

// resolveVendored returns the verified files of a locked package from the
// runtime cache (<cache>/vendor/<name>-<version>/), downloading once on a
// miss. With offline set it never touches the network and a miss is an error.
func resolveVendored(offline bool, find func(vendorlock.Lock) (vendorlock.Package, bool), what string) (vendorlock.Resolved, error) {
	lock, err := vendorLockSource()
	if err != nil {
		return vendorlock.Resolved{}, err
	}
	pkg, ok := find(lock)
	if !ok {
		return vendorlock.Resolved{}, fmt.Errorf("vendor.lock.json has no entry for %s", what)
	}
	cacheRoot, err := runtimeCacheRoot()
	if err != nil {
		return vendorlock.Resolved{}, err
	}
	resolved, err := vendorlock.Resolve(context.Background(), cacheRoot, pkg, newVendorFetcher(offline))
	if err != nil {
		if offline {
			return vendorlock.Resolved{}, fmt.Errorf("%w\nrun `gosx build` once with network access to fill %s, then build with --offline", err, vendorlock.CacheDir(cacheRoot, pkg))
		}
		return vendorlock.Resolved{}, err
	}
	return resolved, nil
}

func resolveVendoredPackage(offline bool, name string) (vendorlock.Resolved, error) {
	return resolveVendored(offline, func(l vendorlock.Lock) (vendorlock.Package, bool) { return l.Package(name) }, name)
}

// stageVendoredHLS stages hls.js with its LICENSE under outDir/vendor/ and
// returns the verified hls.min.js path the runtime asset loop reads.
func stageVendoredHLS(offline bool, outDir string) (string, error) {
	resolved, err := resolveVendoredPackage(offline, "hls.js")
	if err != nil {
		return "", err
	}
	if _, err := resolved.Stage(outDir); err != nil {
		return "", fmt.Errorf("stage vendored hls.js: %w", err)
	}
	return resolved.Path("hls.min.js"), nil
}

// stageBuildVendored stages what a production build needs from vendor.lock.json
// and returns the hls.js path for the runtime asset loop. hls.js is skipped,
// with no download, when build.runtime.exclude lists the video role; the
// returned path is then empty and never read. Packages selected by a Go import
// (boytacean for gameboy) stage only when the project imports them.
func stageBuildVendored(cfg projectConfig, projectDir, distDir string, offline bool) (string, error) {
	hlsPath := ""
	if !cfg.Build.Runtime.excludesRole("video") {
		var err error
		hlsPath, err = stageVendoredHLS(offline, distDir)
		if err != nil {
			return "", fmt.Errorf("vendored hls.js: %w", err)
		}
	}
	if err := stageProjectVendored(projectDir, distDir, offline); err != nil {
		return "", fmt.Errorf("vendored packages: %w", err)
	}
	return hlsPath, nil
}

// stageProjectVendored stages every locked package that a project selects by
// importing its Go package (boytacean, for m31labs.dev/gosx/gameboy), under
// outDir/vendor/<name>-<version>/. Apps that do not import the package fetch
// nothing.
func stageProjectVendored(projectDir, outDir string, offline bool) error {
	lock, err := vendorLockSource()
	if err != nil {
		return err
	}
	for _, pkg := range lock.Packages {
		if pkg.Import == "" {
			continue
		}
		imported, err := projectImports(projectDir, pkg.Import)
		if err != nil {
			return err
		}
		if !imported {
			continue
		}
		name := pkg.Name
		resolved, err := resolveVendored(offline, func(l vendorlock.Lock) (vendorlock.Package, bool) { return l.Package(name) }, name)
		if err != nil {
			return err
		}
		dir, err := resolved.Stage(outDir)
		if err != nil {
			return fmt.Errorf("stage vendored %s: %w", name, err)
		}
		fmt.Printf("    %s (vendored %s %s)\n", dir, pkg.Name, pkg.Version)
	}
	return nil
}

// projectImports reports whether any non-test Go file under dir imports
// importPath. It reads import clauses only, so it needs no network and no
// module resolution. Hidden folders, build output and node_modules are skipped.
func projectImports(dir, importPath string) (bool, error) {
	found := false
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch name := d.Name(); {
			case path == dir:
			case strings.HasPrefix(name, "."), name == "node_modules", name == "dist", name == "build", name == "testdata":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return nil // a file that does not parse is the compiler's to report
		}
		for _, spec := range file.Imports {
			if p, err := strconv.Unquote(spec.Path.Value); err == nil && p == importPath {
				found = true
				return fs.SkipAll
			}
		}
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		return false, err
	}
	return found, nil
}
