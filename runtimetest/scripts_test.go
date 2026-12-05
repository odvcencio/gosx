package runtimetest_test

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/runtimebundle"
	"m31labs.dev/gosx/runtimetest"
)

// The server serves navigation, host scripts, inspectors and the audio worklet
// only through build.json Runtime.Scripts, so the test root must list them all.
func TestRootStagesEveryRuntimeScript(t *testing.T) {
	root := runtimetest.Root(t)
	m, err := buildmanifest.Load(filepath.Join(root, "build.json"))
	if err != nil {
		t.Fatal(err)
	}
	for name := range runtimebundle.RuntimeScriptSources() {
		asset, ok := m.Runtime.Scripts[name]
		if !ok {
			t.Errorf("build.json Runtime.Scripts lacks %q", name)
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, "assets", "runtime", asset.File))
		if err != nil {
			t.Errorf("script %q: %v", name, err)
			continue
		}
		if want := name + "." + buildmanifest.ContentHash(data) + ".js"; asset.File != want || asset.Hash != buildmanifest.ContentHash(data) {
			t.Errorf("script %q file/hash = %s/%s, want %s", name, asset.File, asset.Hash, want)
		}
		if asset.Size != int64(len(data)) || asset.Integrity != buildmanifest.ContentIntegrity(data) {
			t.Errorf("script %q size/integrity does not match its file", name)
		}
		for _, sidecar := range []struct {
			suffix string
			size   int64
		}{{".gz", asset.GzipSize}, {".br", asset.BrotliSize}} {
			body, err := os.ReadFile(filepath.Join(root, "assets", "runtime", asset.File+sidecar.suffix))
			if os.IsNotExist(err) {
				if sidecar.size != 0 {
					t.Errorf("script %q records a %s size but has no file", name, sidecar.suffix)
				}
				continue
			}
			if err != nil || int64(len(body)) != sidecar.size || bytes.Equal(body, data) {
				t.Errorf("script %q %s sidecar: err=%v size=%d recorded=%d", name, sidecar.suffix, err, len(body), sidecar.size)
			}
		}
	}
	if len(m.Runtime.Scripts) != len(runtimebundle.RuntimeScriptSources()) {
		t.Errorf("build.json lists %d scripts, table has %d", len(m.Runtime.Scripts), len(runtimebundle.RuntimeScriptSources()))
	}
}
