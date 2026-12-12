//go:build water_smoke

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The summary writer must surface a write failure (for example a
// directory occupying the summary filename) instead of letting the
// caller advertise a path that was never written.
func TestWriteSummaryFileReportsCollision(t *testing.T) {
	dir := t.TempDir()
	collision := filepath.Join(dir, "summary.json")
	if err := os.Mkdir(collision, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeSummaryFile(collision, []byte("{}")); err == nil {
		t.Fatal("writeSummaryFile over a directory returned nil error")
	}
	okPath := filepath.Join(dir, "ok.json")
	if err := writeSummaryFile(okPath, []byte("{}")); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(okPath); err != nil || string(data) != "{}" {
		t.Fatalf("summary = %q, err %v", data, err)
	}
}
