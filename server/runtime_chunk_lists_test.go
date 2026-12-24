package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/scenechunks"
)

// Every registered Scene3D chunk of a built app must be served.
func TestEveryRegisteredSceneChunkIsServedFromABuild(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "assets", "runtime")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	asset := func(file string) buildmanifest.HashedAsset {
		if err := os.WriteFile(filepath.Join(dir, file), []byte("//"), 0o644); err != nil {
			t.Fatal(err)
		}
		return buildmanifest.HashedAsset{File: file}
	}
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{}
	typed := reflect.ValueOf(&manifest.Runtime).Elem()
	for _, spec := range scenechunks.All() {
		if spec.FeatureAsset {
			manifest.Runtime.Features[spec.FeatureName] = asset(spec.ChunkFile)
		}
	}
	for i := range typed.NumField() {
		if field := typed.Field(i); field.Type() == reflect.TypeOf(buildmanifest.HashedAsset{}) {
			name := typed.Type().Field(i).Name
			field.Set(reflect.ValueOf(asset(name + ".js")))
		}
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	app := New()
	for _, spec := range scenechunks.All() {
		if _, ok := app.runtimeCompatBuiltPath(root, spec.ChunkFile); !ok {
			t.Errorf("a built app does not serve %s", spec.ChunkFile)
		}
	}
}
