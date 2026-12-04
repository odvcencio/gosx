package runtimebundle

import (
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
