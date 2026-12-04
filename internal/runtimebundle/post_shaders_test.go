package runtimebundle

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/selena/parse"
)

func TestSelenaPostShaderPackingPreservesSharedBytes(t *testing.T) {
	for _, post := range selenaPostShaders {
		source := "const " + post.exportName + " = `@fragment fn fragmentMain() -> @location(0) vec4<f32> { let unchangedColor = vec4<f32>(1.0); return unchangedColor; }`;\n"
		if got := packBuiltinWGSL(source); got != source {
			t.Errorf("%s was rewritten by the browser packer", post.name)
		}
	}
}

func TestSelenaPostCheckRejectsStaleArtifactsAndSource(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "client/js")
	for _, rel := range []string{"client/js/bootstrap-src", "client/runtime/scene3d/post", "render/bundle"} {
		if err := os.MkdirAll(filepath.Join(root, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	entry := output{name: "post.js"}
	artifacts := []string{"client/runtime/scene3d/webgpu-post-shaders.ts", "render/bundle/tonemap_modes.go"}
	for _, post := range selenaPostShaders {
		source := "../runtime/scene3d/post/" + post.name + ".sel"
		data, err := os.ReadFile(filepath.Join(shippedClientJS(t), source))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, source), data, 0o644); err != nil {
			t.Fatal(err)
		}
		entry.sources = append(entry.sources, sourceFile("../runtime/scene3d/"+post.browserFile))
		artifacts = append(artifacts, "client/runtime/scene3d/"+post.browserFile, "render/bundle/"+post.name+".wgsl")
	}
	useOutputs(t, entry)
	if err := generateSelenaPostShaders(dir, false); err != nil {
		t.Fatal(err)
	}
	if err := generateSelenaPostShaders(dir, true); err != nil {
		t.Fatal(err)
	}
	for _, artifact := range artifacts {
		t.Run(artifact, func(t *testing.T) {
			path := filepath.Join(root, artifact)
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			for _, missing := range []bool{false, true} {
				if missing {
					err = os.Remove(path)
				} else {
					err = os.WriteFile(path, []byte("stale"), 0o644)
				}
				if err != nil {
					t.Fatal(err)
				}
				if err := generateSelenaPostShaders(dir, true); err == nil || !strings.Contains(err.Error(), path) {
					t.Fatalf("--check accepted stale/missing artifact: %v", err)
				}
				data, err := os.ReadFile(path)
				if missing && !os.IsNotExist(err) || !missing && (err != nil || string(data) != "stale") {
					t.Fatal("--check changed the artifact")
				}
				if err := os.WriteFile(path, original, 0o644); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
	path := filepath.Join(root, "client/runtime/scene3d/post/compose-present.sel")
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// Changing a constant must invalidate both WGSL and host name lookups.
	changed := strings.Replace(string(source), "return 2i", "return 7i", 1)
	if changed == string(source) {
		t.Fatal("mutation did not change the source")
	}
	if err := os.WriteFile(path, []byte(changed), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := generateSelenaPostShaders(dir, true); err == nil {
		t.Fatal("--check accepted changed Selena source")
	}
	if err := generateSelenaPostShaders(dir, false); err != nil {
		t.Fatal(err)
	}
	if err := generateSelenaPostShaders(dir, true); err != nil {
		t.Fatal(err)
	}
	for _, artifact := range artifacts[:2] {
		data, err := os.ReadFile(filepath.Join(root, artifact))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), "return 7") {
			t.Errorf("%s did not follow the source constant", artifact)
		}
	}
}

func TestToneMapModesRejectInvalidConstants(t *testing.T) {
	for _, source := range []string{
		"fn toneMapCode_aces() -> int { return toneMapCode_aces() }",
		"fn toneMapCode_aces() -> int { return 1i + 2i }",
		"fn toneMapCode_aces() -> float { return 1.0 }",
		"fn toneMapCode_none() -> int { return 0i }",
	} {
		program, err := parse.Program([]byte(source))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := toneMapModes(program); err == nil {
			t.Fatalf("accepted invalid table: %s", source)
		}
	}
}

// The generators skip a shader whose browser file no chunk requests, so that
// fixture tests can install a narrow outputs table. This test keeps the real
// table from dropping one: a dropped entry would also drop its --check.
func TestRealOutputsRequestEveryGeneratedShader(t *testing.T) {
	requested := map[string]bool{}
	for _, entry := range outputs {
		for _, source := range entry.sources {
			requested[source.rel] = true
		}
	}
	var files []string
	for _, post := range selenaPostShaders {
		files = append(files, post.browserFile)
	}
	for _, kernel := range elioKernels {
		files = append(files, kernel.browserFile)
	}
	for _, file := range files {
		if !requested["../runtime/scene3d/"+file] {
			t.Errorf("no output chunk lists ../runtime/scene3d/%s, so buildbootstrap neither generates nor checks it", file)
		}
	}
}
