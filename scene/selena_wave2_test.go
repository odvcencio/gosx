//go:build !js || !wasm

package scene

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/selena"
	"m31labs.dev/selena/artifact/builder"
	"m31labs.dev/selena/bindings"

	"m31labs.dev/gosx/scene/selenabuild"
)

func TestCloneSelenaLayoutIsolatesNestedSlicesAndPointers(t *testing.T) {
	orig := bindings.Layout{
		Surface: &bindings.SurfaceHook{
			ABI:          bindings.SurfaceABI,
			Function:     "selenaSurface",
			TextureNames: []string{"tex0", "tex1"},
		},
		Pipeline: &bindings.PipelineState{Blend: "alpha", DepthTest: true},
		InstanceAttributes: []bindings.InstanceAttribute{
			{Name: "instPos", Location: 4, Type: "vec3", Offset: 0},
		},
		Requires: bindings.Requirements{
			GLExtensions:      []string{"OES_standard_derivatives"},
			GLTexSizeUniforms: []string{"_texSize_height"},
		},
	}

	cloned := cloneSelenaLayout(orig)
	cloned.Surface.TextureNames[0] = "mutated"
	cloned.Pipeline.Blend = "opaque"
	cloned.InstanceAttributes[0].Location = 99
	cloned.Requires.GLExtensions[0] = "MUTATED"
	cloned.Requires.GLTexSizeUniforms[0] = "MUTATED"

	if orig.Surface.TextureNames[0] != "tex0" {
		t.Fatalf("orig.Surface.TextureNames mutated: %v", orig.Surface.TextureNames)
	}
	if orig.Pipeline.Blend != "alpha" {
		t.Fatalf("orig.Pipeline.Blend mutated: %q", orig.Pipeline.Blend)
	}
	if orig.InstanceAttributes[0].Location != 4 {
		t.Fatalf("orig.InstanceAttributes mutated: %+v", orig.InstanceAttributes)
	}
	if orig.Requires.GLExtensions[0] != "OES_standard_derivatives" || orig.Requires.GLTexSizeUniforms[0] != "_texSize_height" {
		t.Fatalf("orig.Requires slices mutated: %+v", orig.Requires)
	}
}

func TestCompileSelenaBundleAppliesPointsWGSLFrameLayout(t *testing.T) {
	source := []byte(`
material MeshPart {
	surface(geo) -> color { return rgb(0.2, 0.3, 0.4) }
}
material PointPart kind points {
	surface(point) -> color { return rgb(1.0, 0.5, 0.2) }
}
`)
	mats, err := CompileSelenaBundle(source, SelenaMaterialOptions{Material: "MeshPart"}, SelenaMaterialOptions{Material: "PointPart"})
	if err != nil {
		t.Fatal(err)
	}
	if len(mats) != 2 {
		t.Fatalf("got %d materials, want 2", len(mats))
	}
	if !strings.Contains(mats[1].Material.VertexWGSL, "struct FrameUniforms") || !strings.Contains(mats[1].Material.FragmentWGSL, "struct FrameUniforms") {
		t.Fatal("CompileSelenaBundle points material missing runtime FrameUniforms rewrite")
	}
}

func TestCompileSelenaMaterialValidatesEnvironmentAndUniformShape(t *testing.T) {
	envSrc := []byte(`
material EnvSample {
	param envTex : texture2d
	surface(geo) -> color { return sample(envTex, geo.uv).rgb }
}
`)
	if _, _, err := CompileSelenaMaterial(envSrc, SelenaMaterialOptions{
		Uniforms: map[string]any{"envTex": SelenaEnvironmentRadiance},
	}); err == nil || !strings.Contains(err.Error(), "requires cube") {
		t.Fatalf("expected cube vs 2d environment error, got %v", err)
	}

	shapeSrc := []byte(`
material ShapeCheck {
	param gain : float = 1.0
	surface(geo) -> color { return rgb(gain, 0.0, 0.0) }
}
`)
	if _, _, err := CompileSelenaMaterial(shapeSrc, SelenaMaterialOptions{
		Uniforms: map[string]any{"gain": []float64{1, 2, 3}},
	}); err == nil {
		t.Fatal("expected uniform shape mismatch error from CompileSelenaMaterial")
	}
}

func TestSelenaArtifactKindWrappersEnforceSurfaceKind(t *testing.T) {
	src := []byte(`
material MyPoints kind points {
	surface(p) -> color { return rgb(1.0, 0.8, 0.2) }
}
material MyPost kind post {
	surface(p) -> color { return rgb(0.3, 0.4, 0.5) }
}
`)
	file, err := builder.Build(src, builder.Options{
		Path:    "multi.sel",
		Targets: []selena.Target{selena.TargetWGSL, selena.TargetGLES},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := PointsFromSelenaArtifact(file, SelenaMaterialOptions{Material: "MyPoints"}); err != nil {
		t.Fatalf("PointsFromSelenaArtifact(MyPoints) failed: %v", err)
	}
	if _, _, err := ParticleRenderFromSelenaArtifact(file, SelenaMaterialOptions{Material: "MyPoints"}); err != nil {
		t.Fatalf("ParticleRenderFromSelenaArtifact(MyPoints) failed: %v", err)
	}
	if _, _, err := PostFromSelenaArtifact(file, SelenaMaterialOptions{Material: "MyPost"}); err != nil {
		t.Fatalf("PostFromSelenaArtifact(MyPost) failed: %v", err)
	}
	if _, _, err := PointsFromSelenaArtifact(file, SelenaMaterialOptions{Material: "MyPost"}); err == nil {
		t.Fatal("expected PointsFromSelenaArtifact(MyPost) to reject post kind")
	}
	if _, _, err := PostFromSelenaArtifact(file, SelenaMaterialOptions{Material: "MyPoints"}); err == nil {
		t.Fatal("expected PostFromSelenaArtifact(MyPoints) to reject points kind")
	}
}

func TestSelenaSurfaceAcceptsPointerMipStreamUppercaseKTX2AndValidatesDataRef(t *testing.T) {
	src := surfaceRockSource(t)
	stream := &SelenaMipStream{
		Fallback:      SelenaTexture{URL: "/rock-fallback.KTX2", ColorSpace: TextureColorSpaceLinear},
		PreviewURL:    "/rock-preview.ktx2?v=1",
		RefinementURL: "/rock-fine.KTX2#m",
	}
	mat, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": stream, "roughness": 0.5},
	})
	if err != nil {
		t.Fatalf("pointer *SelenaMipStream with uppercase .KTX2 failed: %v", err)
	}
	list, _ := mat.ShaderLayout["surfaceTextures"].([]map[string]any)
	if len(list) == 0 || list[0]["previewURI"] != "/rock-preview.ktx2?v=1" {
		t.Fatalf("unexpected surfaceTextures metadata: %+v", list)
	}

	var nilStream *SelenaMipStream
	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": nilStream, "roughness": 0.5},
	}); err != nil {
		t.Fatalf("nil *SelenaMipStream should be treated as unset: %v", err)
	}

	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": DataTextureRef("invalid key"), "roughness": 0.5},
	}); err == nil {
		t.Fatal("expected invalid gosx:data: ref error on surface material")
	}
}

func TestApplyShaderLibHoistsInstancedMeshSelenaShaders(t *testing.T) {
	frag := strings.Repeat("/* instanced frag */ ", 80)
	wire := map[string]any{
		"instancedMeshes": []any{
			map[string]any{"id": "a", "customFragmentWGSL": frag},
			map[string]any{"id": "b", "customFragmentWGSL": frag},
		},
	}
	ApplyShaderLib(wire)
	lib, ok := wire["shaderLib"].(map[string]string)
	if !ok || len(lib) != 1 {
		t.Fatalf("expected 1 hoisted shaderLib entry, got %#v", wire["shaderLib"])
	}
	meshes := wire["instancedMeshes"].([]any)
	if _, hasInline := meshes[0].(map[string]any)["customFragmentWGSL"]; hasInline {
		t.Fatal("expected duplicate instancedMeshes customFragmentWGSL to be hoisted to Ref")
	}
	if ref, _ := meshes[0].(map[string]any)["customFragmentWGSLRef"].(string); !strings.HasPrefix(ref, "sl:") {
		t.Fatalf("expected customFragmentWGSLRef, got %v", ref)
	}
}

func TestSelenabuildBuildFilesRebuildsOnlyRequestedPaths(t *testing.T) {
	root := t.TempDir()
	pathA := filepath.Join(root, "a.sel")
	pathB := filepath.Join(root, "b.sel")
	srcA := []byte(`material A { surface(g) -> color { return rgb(1.0, 0.0, 0.0) } }`)
	srcB := []byte(`material B { surface(g) -> color { return rgb(0.0, 1.0, 0.0) } }`)
	if err := os.WriteFile(pathA, srcA, 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathB, srcB, 0644); err != nil {
		t.Fatal(err)
	}
	report, err := selenabuild.BuildFiles(root, selenabuild.Options{}, []string{pathA})
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Written) != 1 || report.Written[0] != "a.sel.json" {
		t.Fatalf("BuildFiles written = %v, want [a.sel.json]", report.Written)
	}
	if _, err := os.Stat(filepath.Join(root, "b.sel.json")); !os.IsNotExist(err) {
		t.Fatalf("expected b.sel.json not to be built when only a.sel was passed, err=%v", err)
	}
}
