//go:build !js || !wasm

package bundle

import (
	"bytes"
	"math"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

const customPostTestWGSL = `@fragment fn fragmentMain() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 1.0, 1.0); }`

func customPostTestBundle(effects ...engine.RenderPostEffect) engine.RenderBundle {
	return engine.RenderBundle{
		Camera:     engine.RenderCamera{Z: 3, FOV: math.Pi / 3, Near: 0.1, Far: 50},
		Background: "#101820",
		Materials:  []engine.RenderMaterial{{Kind: "standard", Color: "#44aaee"}},
		Lights: []engine.RenderLight{{
			Kind: "directional", Color: "#ffffff", Intensity: 1,
			DirectionX: -0.3, DirectionY: -1, DirectionZ: -0.4,
		}},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID: "cube", Kind: "cube", Size: 1, MaterialIndex: 0,
			InstanceCount: 1, Transforms: scaledTransform(1, 0, 0, 0),
		}},
		PostEffects: effects,
	}
}

// renderHeadlessFrame renders one frame on the headless device and returns a
// copy of the pixels with the diagnostics the renderer published for that frame.
func renderHeadlessFrame(t *testing.T, b engine.RenderBundle) ([]byte, []engine.RenderDiagnostic) {
	t.Helper()
	device, surface := headless.New(64, 64)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()
	if err := r.Frame(b, 64, 64, 0); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	pixels := append([]byte(nil), device.Framebuffer().Pix...)
	return pixels, append([]engine.RenderDiagnostic(nil), r.Stats().MaterialFallbacks...)
}

func distinctPixels(pix []byte) int {
	seen := map[[4]byte]bool{}
	for i := 0; i+4 <= len(pix); i += 4 {
		seen[[4]byte{pix[i], pix[i+1], pix[i+2], pix[i+3]}] = true
	}
	return len(seen)
}

func diagnosticCodes(diagnostics []engine.RenderDiagnostic) []string {
	codes := make([]string, len(diagnostics))
	for i, d := range diagnostics {
		codes[i] = d.Code + "/" + d.Target
	}
	return codes
}

// TestHeadlessCustomPostIsReportedPassthrough proves that the headless device
// draws a custom post pass as an identity passthrough and that the renderer
// says so. The frame with the pass equals the frame without it, byte for byte,
// and the frame with the pass carries one diagnostic that names the pass.
func TestHeadlessCustomPostIsReportedPassthrough(t *testing.T) {
	custom := engine.RenderPostEffect{Kind: "customPost", Name: "GravLens", FragmentWGSL: customPostTestWGSL}
	// Both frames run a neutral color grade. A frame with no post effect at all
	// takes the other path, where the materials write screen color themselves.
	neutral := engine.RenderPostEffect{Kind: "colorgrade"}
	without, withoutDiagnostics := renderHeadlessFrame(t, customPostTestBundle(neutral))
	with, diagnostics := renderHeadlessFrame(t, customPostTestBundle(neutral, custom))

	if len(withoutDiagnostics) != 0 {
		t.Fatalf("a frame with no custom pass reported %v", diagnosticCodes(withoutDiagnostics))
	}
	if distinctPixels(without) < 2 {
		t.Fatal("the test scene drew nothing, so equal frames prove nothing")
	}
	if !bytes.Equal(with, without) {
		t.Fatal("the custom pass changed pixels on the headless device; it must be an identity passthrough")
	}
	if len(diagnostics) != 1 {
		t.Fatalf("diagnostics = %v, want exactly one passthrough", diagnosticCodes(diagnostics))
	}
	d := diagnostics[0]
	if d.Code != "scene.native.custom_post_passthrough" || d.Target != "GravLens" || d.Severity != "warning" || d.Backend != "native" {
		t.Fatalf("diagnostic = %+v", d)
	}
	if !strings.Contains(d.Message, `"GravLens"`) {
		t.Fatalf("message does not name the pass: %s", d.Message)
	}
}

func TestHeadlessCustomPostWithoutWGSLIsReportedSkipped(t *testing.T) {
	skipped := engine.RenderPostEffect{Kind: "customPost"}
	without, _ := renderHeadlessFrame(t, customPostTestBundle())
	with, diagnostics := renderHeadlessFrame(t, customPostTestBundle(skipped))
	if !bytes.Equal(with, without) {
		t.Fatal("a pass with no WGSL changed pixels")
	}
	if len(diagnostics) != 1 || diagnostics[0].Code != "scene.native.custom_post_skipped" || diagnostics[0].Target != "custom" {
		t.Fatalf("diagnostics = %v, want one skipped pass named custom", diagnosticCodes(diagnostics))
	}
}

func TestHeadlessCustomPostDiagnosticsKeepDeclarationOrder(t *testing.T) {
	b := customPostTestBundle(
		engine.RenderPostEffect{Kind: "customPost", Name: "first", FragmentWGSL: customPostTestWGSL},
		engine.RenderPostEffect{Kind: "bloom", Source: "specular", Intensity: .3},
		engine.RenderPostEffect{Kind: "custompost", Name: "second"},
	)
	want := []string{
		"scene.native.custom_post_passthrough/first",
		"scene.native.specular_bloom_unsupported/",
		"scene.native.custom_post_skipped/second",
	}
	for name, got := range map[string][]engine.RenderDiagnostic{
		"PostEffectDiagnostics": PostEffectDiagnostics(b),
		"MaterialDiagnostics":   MaterialDiagnostics(b),
	} {
		codes := diagnosticCodes(got)
		if len(codes) != len(want) {
			t.Fatalf("%s = %v, want %v", name, codes, want)
		}
		for i := range want {
			if codes[i] != want[i] {
				t.Fatalf("%s = %v, want %v", name, codes, want)
			}
		}
	}
	// Two custom passes plus specular bloom, rendered: all three reach the frame.
	_, diagnostics := renderHeadlessFrame(t, b)
	if len(diagnostics) != 3 {
		t.Fatalf("rendered diagnostics = %v, want 3", diagnosticCodes(diagnostics))
	}
}

func TestCreateNativePostFXBindGroupOmitsDepthWhenNil(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	buf := &fakeBuffer{size: 16}
	before := len(d.bindGroups)
	// Vignette/color-grade shape: no depth view.
	if _, err := r.createNativePostFXBindGroup(&fakeBindGroupLayout{}, &fakeTextureView{}, nil, buf, "test.noDepth"); err != nil {
		t.Fatalf("createNativePostFXBindGroup no depth: %v", err)
	}
	entries := d.bindGroups[before].desc.Entries
	var bindings []int
	for _, e := range entries {
		bindings = append(bindings, e.Binding)
	}
	if len(bindings) != 3 || bindings[0] != 0 || bindings[1] != 1 || bindings[2] != 3 {
		t.Fatalf("no-depth bindings = %v, want [0 1 3]", bindings)
	}
	before = len(d.bindGroups)
	if _, err := r.createNativePostFXBindGroup(&fakeBindGroupLayout{}, &fakeTextureView{}, &fakeTextureView{}, buf, "test.withDepth"); err != nil {
		t.Fatalf("createNativePostFXBindGroup with depth: %v", err)
	}
	entries = d.bindGroups[before].desc.Entries
	bindings = bindings[:0]
	for _, e := range entries {
		bindings = append(bindings, e.Binding)
	}
	if len(bindings) != 4 || bindings[2] != 2 || bindings[3] != 3 {
		t.Fatalf("with-depth bindings = %v, want [0 1 2 3]", bindings)
	}
}

func TestEnsureCustomPostPipelineKeysOnFullSource(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	prefix := ""
	for len(prefix) < 200 {
		prefix += "// padding padding padding\n"
	}
	red := nativePostFXEffect{kind: nativePostFXCustom, customName: "same", customWGSL: prefix + "red", customLabel: "bundle.postfx.custom:same"}
	blue := nativePostFXEffect{kind: nativePostFXCustom, customName: "same", customWGSL: prefix + "blue", customLabel: "bundle.postfx.custom:same"}
	pipelinesBefore := len(d.pipelines)
	resRed := r.ensureCustomPostPipeline(red)
	resBlue := r.ensureCustomPostPipeline(blue)
	if resRed == nil || resBlue == nil {
		t.Fatal("custom post pipelines must build on the fake device")
	}
	if resRed == resBlue || resRed.pipeline == resBlue.pipeline {
		t.Fatal("distinct custom shaders sharing a 128-byte prefix aliased to one pipeline")
	}
	if got := len(d.pipelines) - pipelinesBefore; got != 2 {
		t.Fatalf("pipelines created = %d, want 2", got)
	}
}

func TestDOFWeightsSumToOne(t *testing.T) {
	// Parse the tap weights out of dofWGSL and require they sum to 1,
	// so a constant image is unchanged at perfect focus.
	var sum float64
	rest := dofWGSL
	for {
		i := strings.Index(rest, "textureSample(srcTexture, srcSampler, in.uv")
		if i < 0 {
			break
		}
		rest = rest[i:]
		star := strings.Index(rest, ".rgb * ")
		if star < 0 {
			break
		}
		rest = rest[star+len(".rgb * "):]
		end := 0
		for end < len(rest) && ((rest[end] >= '0' && rest[end] <= '9') || rest[end] == '.') {
			end++
		}
		w, err := strconv.ParseFloat(rest[:end], 64)
		if err != nil {
			t.Fatalf("parse DOF weight %q: %v", rest[:end], err)
		}
		sum += w
	}
	if sum <= 0 {
		t.Fatal("no DOF weights found in dofWGSL")
	}
	if math.Abs(sum-1.0) > 1e-6 {
		t.Fatalf("DOF weights sum to %v, want 1", sum)
	}
}

func TestHeadlessPostExecutorIsDeviceLocalAndReversible(t *testing.T) {
	effect := engine.RenderPostEffect{Kind: "customPost", Name: "Tint", FragmentWGSL: customPostTestWGSL}
	b := customPostTestBundle(effect)
	d, surface := headless.New(64, 64)
	r, err := New(Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	const label = "bundle.postfx.custom:Tint"
	calls := 0
	d.RegisterPostExecutor(label, func(uv [2]float32, sample func([2]float32) [3]float32) [3]float32 {
		calls++
		if uv[0] < 0 || uv[0] > 1 || uv[1] < 0 || uv[1] > 1 {
			t.Fatal("post UV out of range")
		}
		src := sample(uv)
		return [3]float32{src[0], 0, 0}
	})
	render := func() []byte {
		t.Helper()
		if err := r.Frame(b, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
		return append([]byte(nil), d.Framebuffer().Pix...)
	}
	with := render()
	if calls != 64*64 || distinctPixels(with) < 2 {
		t.Fatalf("calls %d, distinct pixels %d", calls, distinctPixels(with))
	}
	for i := 0; i < len(with); i += 4 {
		if with[i+1] != 0 || with[i+2] != 0 {
			t.Fatalf("RGB = %v, want only red", with[i:i+3])
		}
	}
	if got := r.Stats().MaterialFallbacks; len(got) != 0 {
		t.Fatalf("registered executor reported %v", got)
	}
	other, diagnostics := renderHeadlessFrame(t, b)
	if len(diagnostics) != 1 || bytes.Equal(with, other) {
		t.Fatal("registered executor leaked to another device or had no effect")
	}
	d.RegisterPostExecutor(label, nil)
	if restored := render(); !bytes.Equal(other, restored) || len(r.Stats().MaterialFallbacks) != 1 {
		t.Fatal("unregister did not restore pixels and warning")
	}
	b.PostEffects = nil
	render()
	if len(r.customPostCache) != 0 {
		t.Fatal("unused post shader retained")
	}
}

func TestCustomPostCacheTracksActiveShaderSources(t *testing.T) {
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	active := nativePostFXEffect{kind: nativePostFXCustom, customName: "locked", customWGSL: "base"}
	res := r.ensureCustomPostPipeline(active)
	for i := 0; i < 50; i++ {
		updated := nativePostFXEffect{kind: nativePostFXCustom, customName: "editor", customWGSL: strconv.Itoa(i)}
		r.pruneCustomPostPipelines([]nativePostFXEffect{active, updated})
		if r.ensureCustomPostPipeline(updated) == nil || len(r.customPostCache) != 2 || res == nil || r.ensureCustomPostPipeline(active) != res {
			t.Fatalf("active pipelines changed or leaked at iteration %d", i)
		}
	}
	r.pruneCustomPostPipelines(nil)
	if len(r.customPostCache) != 0 {
		t.Fatal("empty chain retained pipelines")
	}
}
