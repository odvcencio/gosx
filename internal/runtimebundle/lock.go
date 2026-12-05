package runtimebundle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
)

// LockPath is relative to the GoSX module root.
const LockPath = "client/runtime/bundle.lock.json"

// BundleLock records the complete inventory of browser build outputs.
type BundleLock struct {
	Version int          `json:"version"`
	Outputs []LockOutput `json:"outputs"`
}

// LockOutput describes one uncompressed output and its optional wire encodings.
// Paths are relative to the GoSX module root, including maps and chunks.json.
type LockOutput struct {
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	Size       int64  `json:"size"`
	GzipSize   int64  `json:"gzipSize"`
	BrotliSize int64  `json:"brotliSize"`
	// BuildOnly marks an output that the bundler compiles into the runtime
	// cache and never writes to client/js. SHA256 and Size describe the
	// compiled bytes. The wire sizes stay 0: no sidecar is committed, and
	// compressor output varies by CPU, so a size would make --check flaky.
	// Tests that need wire sizes compress the built output.
	BuildOnly bool `json:"buildOnly,omitempty"`
}

func bundleLock(dir string) ([]byte, error) {
	return bundleLockWith(dir, "esbuild", os.Getenv("GOSX_BUNDLE_DEBUG") == "1", nil)
}

// bundleLockWith renders the lock. compiled holds bundles already built in
// this run; a bundle missing from it is built here.
func bundleLockWith(dir, minifier string, debugSourcemaps bool, compiled map[string]builtBundle) ([]byte, error) {
	lock := BundleLock{Version: 1}
	addBuilt := func(name string, data []byte) {
		sum := sha256.Sum256(data)
		lock.Outputs = append(lock.Outputs, LockOutput{
			Path:   filepath.ToSlash(filepath.Clean(filepath.Join("client/js", name))),
			SHA256: hex.EncodeToString(sum[:]), Size: int64(len(data)), BuildOnly: true,
		})
	}
	add := func(name string, compressed bool) error {
		path := filepath.Join(dir, filepath.FromSlash(name))
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		entry := LockOutput{
			Path:   filepath.ToSlash(filepath.Clean(filepath.Join("client/js", name))),
			SHA256: hex.EncodeToString(sum[:]), Size: int64(len(data)),
		}
		if compressed {
			for _, sc := range []struct {
				suffix string
				size   *int64
			}{
				{".gz", &entry.GzipSize}, {".br", &entry.BrotliSize},
			} {
				info, err := os.Stat(path + sc.suffix)
				if err == nil {
					*sc.size = info.Size()
				} else if !os.IsNotExist(err) {
					return err
				}
			}
		}
		lock.Outputs = append(lock.Outputs, entry)
		return nil
	}
	if err := add(chunksManifestRel, false); err != nil {
		return nil, err
	}
	for _, entry := range outputs {
		built, ok := compiled[entry.name]
		if !ok {
			var err error
			if built, err = buildBundle(dir, entry, minifier, debugSourcemaps); err != nil {
				return nil, err
			}
		}
		addBuilt(entry.name, []byte(built.code))
		if built.m != "" {
			addBuilt(entry.name+".map", []byte(built.m))
		}
	}
	for _, entry := range inlineAssets {
		if err := add(entry.name, true); err != nil {
			return nil, err
		}
	}
	for _, entry := range embeddedScripts {
		if err := add(entry.output, false); err != nil {
			return nil, err
		}
	}
	sort.Slice(lock.Outputs, func(i, j int) bool { return lock.Outputs[i].Path < lock.Outputs[j].Path })
	data, err := json.MarshalIndent(lock, "", "  ")
	return append(data, '\n'), err
}

func updateBundleLock(dir string, check bool) error {
	return updateBundleLockWith(dir, check, "esbuild", os.Getenv("GOSX_BUNDLE_DEBUG") == "1", nil)
}

func updateBundleLockWith(dir string, check bool, minifier string, debugSourcemaps bool, compiled map[string]builtBundle) error {
	want, err := bundleLockWith(dir, minifier, debugSourcemaps, compiled)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, "../runtime/bundle.lock.json")
	got, err := os.ReadFile(path)
	if err == nil && bytes.Equal(got, want) {
		return generateRuntimePaths(dir, want, check)
	}
	if check {
		return fmt.Errorf("runtime bundle lock is stale: %s; run go run ./cmd/buildbootstrap", path)
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(path, want, 0o644); err != nil {
		return err
	}
	return generateRuntimePaths(dir, want, check)
}
