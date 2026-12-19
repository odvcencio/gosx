package runtimebundle

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestBundleLockMatchesCommittedOutputs(t *testing.T) {
	root := filepath.Join("..", "..")
	data, err := os.ReadFile(filepath.Join(root, LockPath))
	if err != nil {
		t.Fatal(err)
	}
	var lock BundleLock
	if err := json.Unmarshal(data, &lock); err != nil {
		t.Fatal(err)
	}
	if lock.Version != 1 || len(lock.Outputs) == 0 {
		t.Fatal("empty or unsupported lock")
	}
	for _, entry := range lock.Outputs {
		if entry.BuildOnly {
			// Compiled on demand: the lock digest below covers these bytes, and
			// nothing may be checked in. Every bundle and map is one of these.
			if _, err := os.Lstat(filepath.Join(root, entry.Path)); err == nil {
				t.Errorf("%s: build-only output is checked in", entry.Path)
			}
			if entry.GzipSize != 0 || entry.BrotliSize != 0 {
				t.Errorf("%s: build-only output records compressor-dependent sizes", entry.Path)
			}
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, entry.Path))
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != entry.SHA256 || int64(len(data)) != entry.Size {
			t.Errorf("%s: lock does not describe committed bytes", entry.Path)
		}
	}
	want, err := bundleLockWith(filepath.Join(root, "client/js"), "esbuild", os.Getenv("GOSX_BUNDLE_DEBUG") == "1", shippedOutputSet(t))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != string(want) {
		t.Fatal("lock inventory or compressed sizes differ")
	}
	t.Logf("verified %d output SHA-256 digests and sizes", len(lock.Outputs))
}

func TestCheckRejectsChangedOrMissingBundleLock(t *testing.T) {
	f, _, _ := buildFixture(t)
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.dir, "../runtime/bundle.lock.json")
	for _, missing := range []bool{false, true} {
		if missing {
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		} else if err := os.WriteFile(path, []byte("{}\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := runTool(t, "-dir", f.dir, "--check"); err == nil {
			t.Fatal("check accepted stale lock")
		}
		if !missing {
			got, err := os.ReadFile(path)
			if err != nil || string(got) != "{}\n" {
				t.Fatal("check rewrote lock")
			}
		}
	}
}
