package runtimebundle

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRuntimePathsGeneratedFromLockAndCheckedWithoutWriting(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "client/js")
	for _, name := range []string{"client/js", "client/runtime/host", "game/audio/worklet"} {
		if err := os.MkdirAll(filepath.Join(root, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	lock := BundleLock{Version: 1, Outputs: []LockOutput{
		{Path: "client/runtime/host/navigation-runtime.min.js", SHA256: strings.Repeat("a", 64)},
		{Path: "game/audio/worklet/processor.js", SHA256: strings.Repeat("b", 64)},
	}}
	data, err := json.Marshal(lock)
	if err != nil {
		t.Fatal(err)
	}
	if err := generateRuntimePaths(dir, data, false); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"client/runtime/host/runtime_paths_gen.go", "game/audio/worklet/runtime_paths_gen.go"} {
		if err := generateRuntimePaths(dir, data, true); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(root, name)
		original, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("stale\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := generateRuntimePaths(dir, data, true); err == nil {
			t.Fatalf("check accepted stale %s", name)
		}
		if got, err := os.ReadFile(path); err != nil || string(got) != "stale\n" {
			t.Fatalf("check rewrote %s", name)
		}
		if err := os.WriteFile(path, original, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
