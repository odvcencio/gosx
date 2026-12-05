package main

import (
	"path/filepath"
	"reflect"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/runtimebundle"
	"m31labs.dev/gosx/runtimetest"
)

// The CLI and the runtime test root must stage the same scripts, or tests pass
// against a root the production build never matches.
func TestRuntimeScriptTableIsSharedWithTestRoot(t *testing.T) {
	if got, want := runtimeScriptSources(), runtimebundle.RuntimeScriptSources(); !reflect.DeepEqual(got, want) {
		t.Fatalf("CLI script table %v differs from runtimebundle table %v", got, want)
	}
	m, err := buildmanifest.Load(filepath.Join(runtimetest.Root(t), "build.json"))
	if err != nil {
		t.Fatal(err)
	}
	for name := range runtimeScriptSources() {
		if _, ok := m.Runtime.Scripts[name]; !ok {
			t.Errorf("test root lacks CLI script %q", name)
		}
	}
	if len(m.Runtime.Scripts) != len(runtimeScriptSources()) {
		t.Errorf("test root has %d scripts, CLI has %d", len(m.Runtime.Scripts), len(runtimeScriptSources()))
	}
}
