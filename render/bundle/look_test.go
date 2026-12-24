package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// lookFrame draws boxes from an orthographic camera at +Z and returns the
// color at the middle. sRGB output is what a page shows.
func lookFrame(t *testing.T, env engine.RenderEnvironment, effects []engine.RenderPostEffect, materials []engine.RenderMaterial, meshes ...engine.RenderInstancedMesh) [3]uint8 {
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
			Background:  "#000000",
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
	if want[0] <= want[1] || want[1] <= want[2] || want[2] == 0 {
		t.Errorf("red over green over blue draws %v, want the nearest strongest and the wall behind visible", want)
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
	if r.blendedLit != nil {
		t.Error("an opaque scene built the blended pipelines")
	}
	frame(engine.RenderMaterial{Opacity: 0.5}, engine.RenderEnvironment{})
	first := r.blendedLitBindGrp
	if first == nil || first == r.litBindGrp {
		t.Fatal("the blended pipeline has no scene bind group of its own")
	}
	frame(engine.RenderMaterial{Opacity: 0.5}, engine.RenderEnvironment{EnvMap: "studio"})
	if r.blendedLitBindGrp == first {
		t.Error("the blended pipeline keeps the old environment map")
	}
}
