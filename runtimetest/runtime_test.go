package runtimetest_test

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/runtimetest"
)

func TestRootBuildLayoutAndRepresentations(t *testing.T) {
	root := runtimetest.Root(t)
	m, err := buildmanifest.Load(filepath.Join(root, "build.json"))
	if err != nil {
		t.Fatal(err)
	}
	if m.Runtime.BundleLockDigest == "" || m.Runtime.Bootstrap.File == "" || m.Runtime.Features["video"].File == "" {
		t.Fatal("missing runtime inventory or lock digest")
	}
	if got := runtimetest.File(t, "bootstrap.js"); got != filepath.Join(root, "assets", "runtime", m.Runtime.Bootstrap.File) {
		t.Fatalf("bootstrap layout = %s", got)
	}
	data, err := os.ReadFile(filepath.Join(root, "runtime-test-files.json"))
	if err != nil {
		t.Fatal(err)
	}
	var files map[string]string
	if err := json.Unmarshal(data, &files); err != nil {
		t.Fatal(err)
	}
	for name := range files {
		if filepath.Ext(name) == ".map" && files[name] != filepath.ToSlash(filepath.Join("assets", "runtime", name)) {
			t.Fatalf("source map %s does not use the build's stable filename", name)
		}
		if filepath.Ext(name) != ".js" {
			continue
		}
		raw := runtimetest.ReadFile(t, name)
		if len(raw) == 0 {
			t.Fatalf("empty built script %s", name)
		}
		if _, ok := files[name+".gz"]; !ok {
			continue // Standalone embeds do not yet ship compressed sidecars.
		}
		gz, err := gzip.NewReader(bytes.NewReader(runtimetest.ReadFile(t, name+".gz")))
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := io.ReadAll(gz)
		gz.Close()
		if err != nil || !bytes.Equal(raw, decoded) {
			t.Fatalf("gzip differs for %s: %v", name, err)
		}
		decoded, err = io.ReadAll(brotli.NewReader(bytes.NewReader(runtimetest.ReadFile(t, name+".br"))))
		if err != nil || !bytes.Equal(raw, decoded) {
			t.Fatalf("Brotli differs for %s: %v", name, err)
		}
	}
	if m.Runtime.Bootstrap.Integrity != buildmanifest.ContentIntegrity(runtimetest.ReadFile(t, "bootstrap.js")) {
		t.Fatal("manifest integrity does not match built bytes")
	}
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			if runtimetest.Root(t) != root {
				t.Error("Root did not reuse its process-wide build")
			}
		})
	}
	wg.Wait()
	t.Logf("built runtime: %d outputs; manifest, gzip/Brotli and concurrent reuse verified", len(files))
}
