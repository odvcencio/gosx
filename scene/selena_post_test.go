//go:build !js || !wasm

package scene

import (
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena"
	"m31labs.dev/selena/artifact"
	"m31labs.dev/selena/artifact/builder"
	"m31labs.dev/selena/bindings"

	"m31labs.dev/gosx/scene/selenabuild"
)

// ---------------------------------------------------------------------------
// Helpers. Names are selenaPost-prefixed so they cannot collide with the
// selenaUniforms-prefixed helpers in selena_uniforms_test.go (same package).
// ---------------------------------------------------------------------------

func selenaPostF32sEqual(t *testing.T, name string, got any, want []float32) {
	t.Helper()
	gs, ok := got.([]float32)
	if !ok {
		t.Fatalf("%s: got %T %v, want []float32 %v", name, got, got, want)
	}
	if len(gs) != len(want) {
		t.Fatalf("%s: got %v, want %v", name, gs, want)
	}
	for i := range want {
		if math.Abs(float64(gs[i]-want[i])) > 1e-6 {
			t.Fatalf("%s: got %v, want %v", name, gs, want)
		}
	}
}

const selenaPostSurfaceSource = `
material WaveBSurface {
	param tint : color = rgb(1.0, 0.0, 0.0)
	param gain : float = 1.0
	param count : int
	surface(geo) -> Surface {
		return pbr(tint, gain, 0.1)
	}
}
`

const selenaPostSource = `
material WaveBPost kind post {
	param tint : color = rgb(1.0, 0.0, 0.0)
	param gain : float = 1.0
	param count : int
	surface(p) -> color {
		return vec4(sceneColor(p.uv).xyz * tint * gain, 1.0)
	}
}
`

// ---------------------------------------------------------------------------
// CustomPost: construction, compilation, and artifacts.
// ---------------------------------------------------------------------------

func TestSelenaWaveBCustomPostFromMaterial(t *testing.T) {
	mat := CustomMaterial{
		ShaderBackend: "selena",
		Uniforms:      map[string]any{"gain": float32(2), "tint": []float32{1, 0, 0}},
	}
	post := CustomPostFromSelenaMaterial("waveb-post", mat)
	if post.Name != "waveb-post" || post.Material == nil {
		t.Fatalf("post = %+v", post)
	}
	if post.Material.ShaderBackend != "selena" {
		t.Fatalf("material backend = %q", post.Material.ShaderBackend)
	}
	if post.Uniforms["gain"] != float32(2) {
		t.Fatalf("post uniforms = %v", post.Uniforms)
	}
	// Clones must be isolated from the caller's material.
	mat.Uniforms["gain"] = float32(99)
	mat.Uniforms["tint"].([]float32)[0] = 99
	if post.Uniforms["gain"] != float32(2) || post.Uniforms["tint"].([]float32)[0] != 1 {
		t.Fatalf("post uniforms leaked from caller: %v", post.Uniforms)
	}
	if post.Material.Uniforms["gain"] != float32(2) {
		t.Fatalf("post material uniforms leaked: %v", post.Material.Uniforms)
	}
	empty := CustomPostFromSelenaMaterial("empty", CustomMaterial{})
	if empty.Material == nil || empty.Uniforms != nil {
		t.Fatalf("empty post = %+v", empty)
	}
	// Artifact wrapper propagates a decode/validation error for an empty file.
	if _, _, err := CustomPostFromSelenaArtifact("x", SelenaArtifact{}, SelenaMaterialOptions{}); err == nil {
		t.Fatal("empty artifact: expected error")
	}
}

func TestSelenaWaveBCompileSelenaCustomPost(t *testing.T) {
	post, layout, err := CompileSelenaCustomPost("waveb-compile-post", []byte(selenaPostSource), SelenaMaterialOptions{
		Uniforms: map[string]any{
			"tint":  Vector3{X: 0, Y: 1, Z: 0},
			"gain":  2.0,
			"count": uint32(4),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if post.Name != "waveb-compile-post" || post.Material == nil {
		t.Fatalf("post = %+v", post)
	}
	if layout.Material != "WaveBPost" {
		t.Fatalf("layout material = %q", layout.Material)
	}
	selenaPostF32sEqual(t, "post tint", post.Uniforms["tint"], []float32{0, 1, 0})
	if post.Uniforms["count"] == nil {
		t.Fatal("post count uniform missing")
	}
	hasCount := false
	for _, f := range layout.UniformBlock.Fields {
		if f.Name == "count" {
			hasCount = true
		}
	}
	if !hasCount {
		t.Fatalf("post layout missing count field: %+v", layout.UniformBlock.Fields)
	}
	// Wrong-kind / invalid source errors propagate.
	if _, _, err := CompileSelenaCustomPost("bad", []byte(selenaPostSurfaceSource), SelenaMaterialOptions{}); err == nil {
		t.Fatal("surface source as post: expected error")
	}
}

func TestSelenaWaveBCustomPostFromArtifact(t *testing.T) {
	opts := SelenaMaterialOptions{
		Uniforms: map[string]any{
			"tint":  Vector3{X: 0, Y: 1, Z: 0},
			"gain":  2.0,
			"count": uint32(4),
		},
	}
	built, err := builder.Build([]byte(selenaPostSource), builder.Options{
		Path:    "waveb-post.sel",
		Targets: []selena.Target{selena.TargetWGSL, selena.TargetGLES},
	})
	if err != nil {
		t.Fatal(err)
	}
	data, err := artifact.Encode(built)
	if err != nil {
		t.Fatal(err)
	}
	file, err := DecodeSelenaArtifact(data)
	if err != nil {
		t.Fatal(err)
	}
	post, layout, err := CustomPostFromSelenaArtifact("waveb-artifact-post", file, opts)
	if err != nil {
		t.Fatal(err)
	}
	if post.Name != "waveb-artifact-post" || post.Material == nil {
		t.Fatalf("post = %+v", post)
	}
	if post.Material.ShaderBackend != "selena" {
		t.Fatalf("material backend = %q", post.Material.ShaderBackend)
	}
	if layout.Material != "WaveBPost" {
		t.Fatalf("layout material = %q", layout.Material)
	}
	if kind, ok := selenaSurfaceKind(layout); !ok || kind != "post" {
		t.Fatalf("layout kind = %q ok=%v, want post", kind, ok)
	}
	selenaPostF32sEqual(t, "artifact post tint", post.Uniforms["tint"], []float32{0, 1, 0})
	if post.Uniforms["count"] == nil {
		t.Fatal("artifact post count uniform missing")
	}
	// The artifact path must agree with compiling the same source/options.
	compiled, compiledLayout, err := CompileSelenaCustomPost("waveb-artifact-post", []byte(selenaPostSource), opts)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(post, compiled) {
		t.Fatal("artifact post differs from CompileSelenaCustomPost")
	}
	if !reflect.DeepEqual(layout, compiledLayout) {
		t.Fatal("artifact post layout differs from CompileSelenaCustomPost")
	}
}

// ---------------------------------------------------------------------------
// Artifacts: kind wrappers, layout cloning, bundles, and file builds.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// ShaderLib.
// ---------------------------------------------------------------------------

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
