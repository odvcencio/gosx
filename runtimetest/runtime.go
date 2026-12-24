// Package runtimetest builds GoSX runtime assets for tests, including tests in
// consumer modules. Import it only from test binaries: it links the bundler.
package runtimetest

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"m31labs.dev/gosx/internal/runtimetestroot"
)

// Root returns a read-only runtime build root with build.json and hashed,
// precompressed JavaScript in assets/runtime, as staged by gosx build. It also
// provides export compatibility files in static/gosx for browser fixtures.
// Compilation is cached under os.UserCacheDir()/gosx/runtime/javascript (or
// GOSX_RUNTIME_CACHE); staging and compilation happen once per process.
// No WASM compiler, listener, network access, or committed bundle is needed.
// Runtime sources must be available in the importing GoSX module's directory;
// builds using -trimpath must run from a GoSX source checkout.
func Root(tb testing.TB) string {
	tb.Helper()
	root, err := runtimetestroot.Root()
	if err != nil {
		tb.Fatalf("build GoSX test runtime: %v", err)
	}
	return root
}

// File returns a built script or sidecar by its source output basename, such
// as bootstrap.js, navigation-managed.js, or navigation-runtime.min.js.gz.
func File(tb testing.TB, name string) string {
	tb.Helper()
	root := Root(tb)
	files, err := fileList(root)
	if err != nil {
		tb.Fatal(err)
	}
	file, ok := files[name]
	if !ok {
		tb.Fatalf("no built runtime output %q", name)
	}
	return filepath.Join(root, filepath.FromSlash(file))
}

// fileLists holds the decoded file list of each root. A root is named after
// its contents, so its list cannot change.
var fileLists sync.Map

func fileList(root string) (map[string]string, error) {
	if files, ok := fileLists.Load(root); ok {
		return files.(map[string]string), nil
	}
	data, err := os.ReadFile(filepath.Join(root, "runtime-test-files.json"))
	if err != nil {
		return nil, err
	}
	var files map[string]string
	if err := json.Unmarshal(data, &files); err != nil {
		return nil, err
	}
	fileLists.Store(root, files)
	return files, nil
}

// ReadFile reads a built script or sidecar and fails the test on error.
func ReadFile(tb testing.TB, name string) []byte {
	tb.Helper()
	data, err := os.ReadFile(File(tb, name))
	if err != nil {
		tb.Fatal(err)
	}
	return data
}
