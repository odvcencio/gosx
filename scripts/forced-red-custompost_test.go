//go:build forcedred

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A bundle-compilation failure must report status 2 without leaking
// the scratch runtime directory created for the build.
func TestForcedRedRunCleansRuntimeDirOnBuildFailure(t *testing.T) {
	scratch := t.TempDir()
	t.Setenv("TMPDIR", scratch)
	empty := t.TempDir()
	t.Chdir(empty)
	if code := run(); code != 2 {
		t.Fatalf("run() = %d, want 2 on build failure", code)
	}
	matches, err := filepath.Glob(filepath.Join(scratch, "forced-red-runtime*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 0 {
		t.Fatalf("runtime directories leaked: %v", matches)
	}
	if _, err := os.Stat(scratch); err != nil {
		t.Fatal(err)
	}
}
