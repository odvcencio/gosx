//go:build !windows && !js

package strictcomponent

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestReadGoSchemaDirSkipsNonRegularGoFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "props.go"), []byte("package app\ntype PageProps struct { Title string }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(dir, "input.go")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Skipf("Mkfifo unavailable: %v", err)
	}

	type result struct {
		files map[string]GoSchemaFile
		err   error
	}
	done := make(chan result, 1)
	go func() {
		files, err := ReadGoSchemaDir(dir)
		done <- result{files, err}
	}()
	select {
	case got := <-done:
		if got.err != nil {
			t.Fatalf("ReadGoSchemaDir error: %v", got.err)
		}
		pkgs := MergeGoSchemaFiles(got.files, nil)
		if _, ok := pkgs["app"]["PageProps"]; !ok {
			t.Fatalf("expected PageProps schema from regular props.go, got files=%v pkgs=%v", got.files, pkgs)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ReadGoSchemaDir blocked on non-regular input.go (FIFO)")
	}

	// Direct read of the FIFO must also return promptly.
	doneDirect := make(chan GoSchemaFile, 1)
	go func() { doneDirect <- ReadGoSchemaFile(fifo) }()
	select {
	case <-doneDirect:
	case <-time.After(5 * time.Second):
		t.Fatal("ReadGoSchemaFile blocked on FIFO")
	}
}
