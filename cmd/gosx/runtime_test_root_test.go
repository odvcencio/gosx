package main

import (
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/runtimetest"
)

func TestRuntimeTestRootMatchesBuildStaging(t *testing.T) {
	root := runtimetest.Root(t)
	manifest, err := buildmanifest.Load(filepath.Join(root, "build.json"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	check := func(name string, got HashedAsset) {
		t.Helper()
		source := runtimetest.File(t, name+".js")
		body := runtimetest.ReadFile(t, name+".js")
		want, err := writeCachedRuntimeAsset(dir, name, source, body)
		if err != nil {
			t.Fatal(err)
		}
		want = withRuntimeIntegrity(want, body)
		if got != want {
			t.Fatalf("%s: helper metadata %+v differs from build staging %+v", name, got, want)
		}
		for _, suffix := range []string{"", ".gz", ".br"} {
			if readFile(t, filepath.Join(dir, want.File)+suffix) != string(runtimetest.ReadFile(t, name+".js"+suffix)) {
				t.Fatalf("%s%s: helper wire bytes differ from build staging", name, suffix)
			}
		}
	}
	for _, spec := range runtimeJSAssetSpecs("", &manifest.Runtime) {
		if spec.name == "hls.min" {
			continue // hls.js comes from vendor.lock.json; see vendor_assets_test.go.
		}
		check(spec.name, *spec.dest)
	}
	for _, chunk := range runtimeFeatureChunks {
		check("bootstrap-feature-"+chunk.name, manifest.Runtime.Features[chunk.name])
	}
}
