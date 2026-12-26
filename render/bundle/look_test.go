package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

// lookFrame draws boxes from an orthographic camera at +Z and returns the
// color at the middle. sRGB output is what a page shows.
func lookFrame(t *testing.T, env engine.RenderEnvironment, effects []engine.RenderPostEffect, materials []engine.RenderMaterial, meshes ...engine.RenderInstancedMesh) [3]uint8 {
	t.Helper()
	return lookFrameOn(t, "#000000", env, effects, materials, meshes...)
}

func lookFrameOn(t *testing.T, background string, env engine.RenderEnvironment, effects []engine.RenderPostEffect, materials []engine.RenderMaterial, meshes ...engine.RenderInstancedMesh) [3]uint8 {
	t.Helper()
	const size = 32
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	for range 2 {
		if err := r.Frame(engine.RenderBundle{
			Background:  background,
			Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -2, Right: 2, Bottom: -2, Top: 2, Near: 0.1, Far: 10},
			Environment: env, PostEffects: effects, Materials: materials, InstancedMeshes: meshes,
		}, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	c := device.Framebuffer().RGBAAt(size/2, size/2)
	return [3]uint8{c.R, c.G, c.B}
}

func lookBox(id string, material int, size, z float64) engine.RenderInstancedMesh {
	return engine.RenderInstancedMesh{ID: id, Kind: "cube", Size: 1, InstanceCount: 1, MaterialIndex: material,
		Transforms: scaledTransform(size, 0, 0, z)}
}

func near(a, b [3]uint8, tolerance int) bool {
	for i := range a {
		if d := int(a[i]) - int(b[i]); d > tolerance || d < -tolerance {
			return false
		}
	}
	return true
}

// TestUnlitColorComesOutAsAuthored draws in a dark, foggy scene. Light, fog,
// exposure and tone mapping must leave an unlit color alone.
func TestUnlitColorComesOutAsAuthored(t *testing.T) {
	want := [3]uint8{0xf0, 0x80, 0x18}
	for _, mode := range []string{"", "none", "aces", "reinhard", "filmic"} {
		env := engine.RenderEnvironment{ToneMapping: mode, Exposure: 1.7, FogColor: "#ffffff", FogDensity: 0.4}
		for _, material := range []engine.RenderMaterial{{Kind: "flat", Color: "#f08018"}, {Kind: "standard", Unlit: true, Color: "#f08018"}} {
			if got := lookFrame(t, env, nil, []engine.RenderMaterial{material}, lookBox("a", 0, 1, 0)); !near(got, want, 1) {
				t.Errorf("tone mapping %q, kind %s: %v, want %v", mode, material.Kind, got, want)
			}
		}
	}
	white := []engine.RenderMaterial{{Kind: "flat", Color: "#ffffff"}}
	if got := lookFrame(t, engine.RenderEnvironment{}, nil, white, lookBox("a", 0, 1, 0)); got != [3]uint8{255, 255, 255} {
		t.Errorf("unlit white draws %v", got)
	}
	// A post effect chain tone maps every color, as in the browser.
	effects := []engine.RenderPostEffect{{Kind: "tonemap", Mode: "aces"}}
	if got := lookFrame(t, engine.RenderEnvironment{}, effects, white, lookBox("a", 0, 1, 0)); got[0] > 240 {
		t.Errorf("with a tone mapping effect unlit white draws %v, want it mapped", got)
	}
}

// TestSceneWithoutPostEffectsMixesScreenColors: the browser tone maps each lit
// surface in its own shader, so the background stays as authored and see-through
// surfaces mix with the colors on screen.
func TestSceneWithoutPostEffectsMixesScreenColors(t *testing.T) {
	for _, mode := range []string{"", "none", "aces", "reinhard", "filmic"} {
		env := engine.RenderEnvironment{ToneMapping: mode, Exposure: 1.7}
		if got := lookFrameOn(t, "#202830", env, nil, nil); got != [3]uint8{0x20, 0x28, 0x30} {
			t.Errorf("tone mapping %q draws the background as %v", mode, got)
		}
		for _, tc := range []struct {
			material engine.RenderMaterial
			want     [3]uint8 // the front face over the background, behind it the back face of a double-sided one
		}{
			{engine.RenderMaterial{Kind: "flat", Color: "#f08018", Opacity: 0.5}, [3]uint8{136, 84, 36}},
			{engine.RenderMaterial{Kind: "flat", Color: "#f08018", Opacity: 0.5, DoubleSided: true}, [3]uint8{188, 106, 30}},
			{engine.RenderMaterial{Kind: "flat", Color: "#404040", Opacity: 1, BlendMode: "additive"}, [3]uint8{96, 104, 112}},
			{engine.RenderMaterial{Kind: "flat", Color: "#404040", Opacity: 1, BlendMode: "additive", DoubleSided: true}, [3]uint8{160, 168, 176}},
		} {
			got := lookFrameOn(t, "#202830", env, nil, []engine.RenderMaterial{tc.material}, lookBox("a", 0, 1, 0))
			if !near(got, tc.want, 1) {
				t.Errorf("tone mapping %q, %s %s draws %v, want %v", mode, tc.material.Color, tc.material.BlendMode, got, tc.want)
			}
		}
	}
	effects := []engine.RenderPostEffect{{Kind: "tonemap", Mode: "aces"}}
	if got := lookFrameOn(t, "#202830", engine.RenderEnvironment{}, effects, nil); near(got, [3]uint8{0x20, 0x28, 0x30}, 8) {
		t.Errorf("a tone mapping effect leaves the background at %v", got)
	}
}

// TestLitColorKeepsItsToneCurve compares the two places where the curve can run.
func TestLitColorKeepsItsToneCurve(t *testing.T) {
	material := []engine.RenderMaterial{{Kind: "standard", Color: "#b06030", Roughness: 0.8}}
	for _, mode := range []string{"none", "aces", "reinhard", "filmic"} {
		env := engine.RenderEnvironment{ToneMapping: mode, Exposure: 1.3, AmbientColor: "#ffffff", AmbientIntensity: 0.7}
		direct := lookFrame(t, env, nil, material, lookBox("a", 0, 1, 0))
		present := lookFrame(t, env, []engine.RenderPostEffect{{Kind: "tonemap"}}, material, lookBox("a", 0, 1, 0))
		if !near(direct, present, 1) || direct == [3]uint8{} {
			t.Errorf("tone mapping %q: the material draws %v and the present pass %v", mode, direct, present)
		}
	}
}

func TestDisplayParamsFollowTheOutput(t *testing.T) {
	scene := engine.RenderBundle{Environment: engine.RenderEnvironment{Exposure: 2}}
	effect := engine.RenderBundle{PostEffects: []engine.RenderPostEffect{{Kind: "tonemap"}}}
	screen := engine.RenderBundle{PostEffects: []engine.RenderPostEffect{{Kind: "vignette"}}}
	skipped := engine.RenderBundle{PostEffects: []engine.RenderPostEffect{{Kind: "taa"}}}
	for name, tc := range map[string]struct {
		srgb   bool
		format gpu.TextureFormat
		bundle engine.RenderBundle
		want   [4]float32
	}{
		"software encoding": {true, gpu.FormatBGRA8Unorm, scene, [4]float32{2, 2, 1, 0}},
		"hardware encoding": {true, gpu.FormatBGRA8UnormSRGB, scene, [4]float32{2, 2, 0, 0}},
		"authored colors":   {false, gpu.FormatBGRA8Unorm, scene, [4]float32{2, 2, 0, 1}},
		"post effect":       {true, gpu.FormatBGRA8Unorm, effect, [4]float32{}},
		"screen effect":     {true, gpu.FormatBGRA8Unorm, screen, [4]float32{2, 1, 1, 0}},
		"skipped effect":    {true, gpu.FormatBGRA8Unorm, skipped, [4]float32{2, 1, 1, 0}},
	} {
		r := &Renderer{srgbColors: tc.srgb, surfaceFormat: tc.format}
		if got := r.displayParams(&tc.bundle); got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
	// An sRGB surface encodes on store, so an authored color goes in decoded.
	r := &Renderer{srgbColors: true, surfaceFormat: gpu.FormatBGRA8UnormSRGB}
	if got, want := r.authoredColor(0.5, r.displayParams(&scene)), linearizeSRGB(0.5); got != want {
		t.Errorf("authored 0.5 goes in as %v, want %v", got, want)
	}
}

func TestBlendedMeshesDrawFarToNearAfterOpaqueOnes(t *testing.T) {
	const red, green, solid = 0, 1, 2
	materials := []engine.RenderMaterial{
		{Kind: "flat", Color: "#ff0000", Opacity: 0.5}, {Kind: "flat", Color: "#00ff00", Opacity: 0.5},
		{Kind: "flat", Color: "#0000ff"},
	}
	env := engine.RenderEnvironment{ToneMapping: "none"}
	front, back := lookBox("front", red, 1, 2), lookBox("back", green, 1, 0)
	wall := lookBox("wall", solid, 2, -3)

	want := lookFrame(t, env, nil, materials, wall, back, front)
	if got := lookFrame(t, env, nil, materials, front, back, wall); got != want {
		t.Errorf("the declared order changes the picture: %v and %v", got, want)
	}
	if want[0] <= want[1] || want[1] < want[2] || want[2] == 0 {
		t.Errorf("red over green over blue draws %v, want the nearest strongest and the wall behind visible", want)
	}
	// At the same depth the later ID lies on top, as in the browser.
	first, second := lookBox("a", red, 1, 0), lookBox("b", green, 1, 0)
	if got := lookFrame(t, env, nil, materials, second, first); got[1] <= got[0] {
		t.Errorf("green b over red a draws %v, want more green", got)
	}
}

func TestAdditiveMaterialsAddLight(t *testing.T) {
	env := engine.RenderEnvironment{ToneMapping: "none"}
	wall := lookBox("wall", 1, 2, -3)
	for _, glow := range []engine.RenderMaterial{
		{Color: "#ff0000", Opacity: 1, BlendMode: "additive"}, {Color: "#ff0000", Opacity: 1, RenderPass: "add"}, {Color: "#ff0000", Opacity: 1, Kind: "glow"},
	} {
		glow.Unlit = true
		materials := []engine.RenderMaterial{glow, {Kind: "flat", Color: "#0000ff"}}
		if got := lookFrame(t, env, nil, materials, lookBox("glow", 0, 1, 0), wall); got != [3]uint8{255, 0, 255} {
			t.Errorf("%+v over blue draws %v, want magenta", glow, got)
		}
	}
}

func TestMaterialLookFollowsTheBrowserRules(t *testing.T) {
	for _, tc := range []struct {
		name string
		mat  engine.RenderMaterial
		want uint8
	}{
		{"plain", engine.RenderMaterial{Opacity: 1}, 0},
		{"faded", engine.RenderMaterial{Opacity: 0.5}, lookBlended},
		{"faded cutout", engine.RenderMaterial{Opacity: 0.5, AlphaCutoff: 0.3}, 0},
		{"alpha cutout", engine.RenderMaterial{Opacity: 0.5, AlphaCutoff: 0.3, BlendMode: "alpha"}, lookBlended},
		{"opaque glass", engine.RenderMaterial{Opacity: 0.5, Kind: "glass", BlendMode: "solid"}, 0},
		{"glass", engine.RenderMaterial{Opacity: 1, Kind: "Glass"}, lookBlended},
		{"pass wins", engine.RenderMaterial{Opacity: 1, BlendMode: "additive", RenderPass: "opaque"}, 0},
		{"translucent", engine.RenderMaterial{Opacity: 1, BlendMode: " Translucent "}, lookBlended},
		{"flat glow", engine.RenderMaterial{Opacity: 1, Kind: "flat", BlendMode: "glow"}, lookUnlit | lookBlended | lookAdditive},
	} {
		if got := materialLook(tc.mat, materialOpacity(tc.mat)); got != tc.want {
			t.Errorf("%s: look = %b, want %b", tc.name, got, tc.want)
		}
	}
}

// TestBlendedPipelinesGetTheirOwnBindGroups guards a WebGPU rule: a bind group
// fits only the pipeline whose automatic layout made it.
func TestBlendedPipelinesGetTheirOwnBindGroups(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(material engine.RenderMaterial, env engine.RenderEnvironment) {
		t.Helper()
		if err := r.Frame(engine.RenderBundle{Environment: env, Materials: []engine.RenderMaterial{material},
			InstancedMeshes: []engine.RenderInstancedMesh{lookBox("a", 0, 1, 0)}}, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame(engine.RenderMaterial{Opacity: 1}, engine.RenderEnvironment{})
	if r.blended.rigid != nil {
		t.Error("an opaque scene built the blended pipelines")
	}
	frame(engine.RenderMaterial{Opacity: 0.5}, engine.RenderEnvironment{})
	first := r.blended.rigidScene
	if first == nil || first == r.litBindGrp {
		t.Fatal("the blended pipeline has no scene bind group of its own")
	}
	frame(engine.RenderMaterial{Opacity: 0.5}, engine.RenderEnvironment{EnvMap: "studio"})
	if r.blended.rigidScene == first {
		t.Error("the blended pipeline keeps the old environment map")
	}
}
