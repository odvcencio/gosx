package runtimebundle

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/selena"
)

// Reserved for future use in GLSL ES 3.00 (section 3.6), beyond the words Selena already avoids.
var glslReserved = map[string]bool{}

func init() {
	for _, w := range strings.Fields(`active asm cast class common enum extern external filter fixed goto half hvec2 hvec3 hvec4 fvec2 fvec3 fvec4 dvec2 dvec3 dvec4 inline input interface long namespace noinline output packed partition public resource short sizeof static superp template this typedef union unsigned using`) {
		glslReserved[w] = true
	}
}

func TestLit2DReleasedSelenaScreenMaterials(t *testing.T) {
	for _, name := range []string{"present", "copy", "marker", "grade", "snap", "present_classes"} {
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
				// Selena copies local names through; a GLSL reserved word fails only in the browser.
				for _, word := range regexp.MustCompile(`[A-Za-z_][A-Za-z0-9_]*`).FindAllString(artifact.Fragment, -1) {
					if glslReserved[word] {
						t.Fatalf("%s: GLSL ES 3.00 reserved word %q in the fragment shader; rename the .sel identifier", name, word)
					}
				}
			}
			// WGSL packs array<f32> and array<vec2> tighter than the descriptor's
			// stride of 16 (Selena 0.6.2), so WebGPU reads the wrong elements.
			for _, field := range result.Layout.UniformBlock.Fields {
				if field.Count > 1 && field.Type != "vec4" {
					t.Fatalf("%s: array param %q is %s; use array<vec4, N> and read .x (WGSL stride differs from the descriptor)", name, field.Name, field.Type)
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

// Every chunk, this one included, is compiled into the runtime cache and the
// bundle lock, never written to client/js.
func TestLit2DChunkIsCompiledNotCommitted(t *testing.T) {
	const name = "bootstrap-feature-lit2d.js"
	var entry *output
	for i := range outputs {
		if outputs[i].name == name {
			entry = &outputs[i]
		}
	}
	if entry == nil {
		t.Fatalf("%s must be an output", name)
	}
	dir := shippedClientJS(t)
	if present := checkedInFiles(filepath.Join(dir, name)); len(present) != 0 {
		t.Fatalf("build-only output is checked in: %v", present)
	}
	// Check this independently compiled chunk against the committed bytes.
	// TestBundleLockMatchesCommittedOutputs rebuilds the full inventory.
	data, err := os.ReadFile(filepath.Join(dir, "..", "..", LockPath))
	if err != nil {
		t.Fatal(err)
	}
	var lock BundleLock
	if err := json.Unmarshal(data, &lock); err != nil {
		t.Fatal(err)
	}
	built, err := shippedBuild(dir, *entry, false)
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
		} else if out.BuildOnly && !strings.HasPrefix(out.Path, "client/js/") {
			t.Fatalf("unexpected build-only lock entry %s", out.Path)
		}
	}
	if !found {
		t.Fatal("lock has no entry for the build-only chunk")
	}
}
