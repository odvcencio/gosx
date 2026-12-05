package runtimebundle

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/selena"
)

func TestLit2DReleasedSelenaScreenMaterials(t *testing.T) {
	for _, name := range []string{"present", "copy", "marker"} {
		t.Run(name, func(t *testing.T) {
			source, err := os.ReadFile(filepath.Join("../../client/runtime/lit2d/shaders", name+".sel"))
			if err != nil {
				t.Fatal(err)
			}
			result, err := selena.Compile(source, selena.CompileOptions{Targets: []selena.Target{selena.TargetWGSL, selena.TargetGLES}})
			if err != nil {
				t.Fatal(err)
			}
			if result.Layout.Kind != "screen" || result.Layout.Pipeline == nil || result.Layout.Pipeline.Blend != "opaque" {
				t.Fatalf("layout: %+v", result.Layout)
			}
			for _, artifact := range result.Artifacts {
				if artifact.Source == "" && (artifact.Vertex == "" || artifact.Fragment == "") {
					t.Fatal("missing shader stages")
				}
			}
			if name == "present" && !strings.Contains(string(source), "MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.") {
				t.Fatal("missing pixelcore attribution")
			}
		})
	}
}

func TestLit2DChunkIsOptional(t *testing.T) {
	found := false
	for _, entry := range outputs {
		for _, source := range entry.sources {
			if !strings.Contains(source.rel, "/lit2d/") {
				continue
			}
			if entry.name != "bootstrap-feature-lit2d.js" {
				t.Fatalf("lit2d source leaked into %s", entry.name)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("missing lit2d chunk")
	}
}

func TestLit2DNoticeSurvivesMinification(t *testing.T) {
	code := normalizeGeneratedCode("void 0;", "bootstrap-feature-lit2d.js.map", false)
	if !strings.Contains(code, lit2DNotice) {
		t.Fatal("shipped chunk lost pixelcore notice")
	}
}

// The chunk is compiled into the runtime cache and the bundle lock, never
// written to client/js.
func TestLit2DChunkIsBuildOnly(t *testing.T) {
	const name = "bootstrap-feature-lit2d.js"
	var entry *output
	for i := range outputs {
		if outputs[i].name == name {
			entry = &outputs[i]
		}
	}
	if entry == nil || !entry.buildOnly {
		t.Fatalf("%s must be a build-only output", name)
	}
	dir := shippedClientJS(t)
	if present := checkedInFiles(filepath.Join(dir, name)); len(present) != 0 {
		t.Fatalf("build-only output is checked in: %v", present)
	}
	if !strings.Contains(chunksManifestJSON(), "\"buildOnly\": true") {
		t.Fatal("chunks.json does not record the build-only flag")
	}
	data, err := bundleLock(dir)
	if err != nil {
		t.Fatal(err)
	}
	var lock BundleLock
	if err := json.Unmarshal(data, &lock); err != nil {
		t.Fatal(err)
	}
	// The OpenGame adapter's chunks are build-only too.
	otherBuildOnly := map[string]bool{}
	for _, other := range []string{"bootstrap-feature-opengame.js", "bootstrap-feature-opengame-sdk.js"} {
		otherBuildOnly["client/js/"+other] = true
		otherBuildOnly["client/js/"+other+".map"] = true
	}
	built, err := buildBundle(dir, *entry, "esbuild", false)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(built.code))
	found := false
	for _, out := range lock.Outputs {
		if out.Path == "client/js/"+name {
			found = true
			if !out.BuildOnly || out.SHA256 != hex.EncodeToString(sum[:]) || out.Size != int64(len(built.code)) {
				t.Fatalf("lock entry does not describe the compiled chunk: %+v", out)
			}
		} else if out.BuildOnly && out.Path != "client/js/"+name+".map" && !otherBuildOnly[out.Path] {
			t.Fatalf("unexpected build-only lock entry %s", out.Path)
		}
	}
	if !found {
		t.Fatal("lock has no entry for the build-only chunk")
	}
}
