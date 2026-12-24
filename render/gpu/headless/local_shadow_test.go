package headless

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
)

func boxAt(id string, size float64, at [3]float64, casts bool) engine.RenderInstancedMesh {
	return engine.RenderInstancedMesh{
		ID: id, Kind: "cube", Size: size, InstanceCount: 1, CastShadow: casts,
		Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, at[0], at[1], at[2], 1},
	}
}

func drawLocalShadows(t *testing.T, b engine.RenderBundle) *image.RGBA {
	t.Helper()
	d, surface := newUnfilteredProbeDevice(48, 48)
	b.Environment = engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 0.02, SkyColor: "#ffffff", SkyIntensity: 0.02, GroundColor: "#ffffff", GroundIntensity: 0.02}
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	if err := r.Frame(b, 48, 48, 0); err != nil {
		t.Fatal(err)
	}
	return d.Framebuffer()
}

// TestLocalShadowsFallBehindTheirCasters looks from the origin along each axis:
// a small box two units away and one unit aside, and a wall four units away. The
// camera stands right before the place where the shadow of the box must fall.
func TestLocalShadowsFallBehindTheirCasters(t *testing.T) {
	quarter := math.Pi / 2
	for _, view := range []struct {
		name           string
		along, aside   [3]float64
		pitch, heading float64
	}{
		{"+x", [3]float64{1, 0, 0}, [3]float64{0, 1, 0}, 0, quarter},
		{"-x", [3]float64{-1, 0, 0}, [3]float64{0, 0, 1}, 0, -quarter},
		{"+y", [3]float64{0, 1, 0}, [3]float64{1, 0, 0}, -quarter, 0},
		{"-y", [3]float64{0, -1, 0}, [3]float64{0, 0, -1}, quarter, 0},
		{"+z", [3]float64{0, 0, 1}, [3]float64{-1, 0, 0}, 0, 2 * quarter},
		{"-z", [3]float64{0, 0, -1}, [3]float64{0, -1, 0}, 0, 0},
	} {
		at := func(along, aside float64) (p [3]float64) {
			for i := range p {
				p[i] = view.along[i]*along + view.aside[i]*aside
			}
			return p
		}
		for _, tc := range []struct {
			kind  string
			aside float64 // of the shadow
			extra func(*engine.RenderLight)
		}{
			{"point", 2, nil},
			{"spot", 2, nil},
			{"spot", 2, func(l *engine.RenderLight) { l.ShadowSoftness = 0.3 }},
			{"point", 2, func(l *engine.RenderLight) { l.Range = 30; l.ShadowSize = 1024 }},
			{"directional", 1, nil},
			{"rect-area", 2, func(l *engine.RenderLight) { l.Width, l.Height, l.Intensity = 0.2, 0.2, 400 }},
		} {
			receives := true
			brightness := func(casts bool, aside float64) uint8 {
				eye := at(2.7, aside)
				light := engine.RenderLight{Kind: tc.kind, Color: "#ffffff", Intensity: 20, Angle: 1, CastShadow: casts,
					DirectionX: view.along[0], DirectionY: view.along[1], DirectionZ: view.along[2]}
				if tc.kind == "directional" {
					light.Intensity = 2
				}
				if tc.extra != nil {
					tc.extra(&light)
				}
				wall := boxAt("wall", 10, at(9, 0), false)
				wall.ReceiveShadow = receives
				return drawLocalShadows(t, engine.RenderBundle{
					Camera:    engine.RenderCamera{X: eye[0], Y: eye[1], Z: eye[2], RotationX: view.pitch, RotationY: view.heading, FOV: 0.5, Near: 0.05, Far: 50},
					Materials: []engine.RenderMaterial{{Color: "#ffffff", Roughness: 1}},
					// The first directional light takes the cascades. It shines away.
					Lights: []engine.RenderLight{{Kind: "directional", CastShadow: true, Intensity: 1, DirectionX: -view.along[0], DirectionY: -view.along[1], DirectionZ: -view.along[2]}, light},
					InstancedMeshes: []engine.RenderInstancedMesh{
						boxAt("caster", 0.6, at(2, 1), true), wall,
					},
				}).RGBAAt(24, 24).R
			}
			if lit, dark := brightness(false, tc.aside), brightness(true, tc.aside); lit < 60 || dark > lit/2 {
				t.Errorf("%s %s: the wall behind the box is %d, and %d without a shadow", view.name, tc.kind, dark, lit)
			}
			if lit, beside := brightness(false, -tc.aside), brightness(true, -tc.aside); lit < 60 || beside != lit {
				t.Errorf("%s %s: the wall beside the box is %d, and %d without a shadow", view.name, tc.kind, beside, lit)
			}
			receives = false
			if lit, dark := brightness(false, tc.aside), brightness(true, tc.aside); lit != dark {
				t.Errorf("%s %s: a wall without ReceiveShadow is %d behind the box, and %d without a shadow", view.name, tc.kind, dark, lit)
			}
		}
	}
}

// TestLocalShadowMapsLeaveLitSidesAlone needs maps of the far sides: the default
// bias is too small for a map of the sides that the light reaches.
func TestLocalShadowMapsLeaveLitSidesAlone(t *testing.T) {
	scene := func(casts bool) engine.RenderBundle {
		return engine.RenderBundle{
			Camera:    engine.RenderCamera{Z: 4, FOV: 0.7, Near: 0.05, Far: 50},
			Materials: []engine.RenderMaterial{{Color: "#ffffff", Roughness: 1}},
			Lights:    []engine.RenderLight{{Kind: "point", Color: "#ffffff", Intensity: 20, Y: 3, Z: 2.2, CastShadow: casts}},
			InstancedMeshes: []engine.RenderInstancedMesh{
				boxAt("box", 2, [3]float64{}, true),
			},
		}
	}
	with, without := drawLocalShadows(t, scene(true)), drawLocalShadows(t, scene(false))
	for y := 14; y < 34; y++ {
		if a, b := with.RGBAAt(24, y), without.RGBAAt(24, y); a != b || b.R < 20 {
			t.Fatalf("row %d of the lit front is %v, and %v without a shadow", y, a, b)
		}
	}
}

// TestObjectsShowShadowsOnlyWithReceiveShadow draws the wall as an entry of
// RenderBundle.Objects, which takes its material another way than an instanced mesh.
func TestObjectsShowShadowsOnlyWithReceiveShadow(t *testing.T) {
	for _, material := range []int{0, -1} {
		for _, kind := range []string{"directional", "spot"} {
			brightness := func(casts, receives bool) uint8 {
				b := engine.RenderBundle{
					Camera:          engine.RenderCamera{X: 2, Z: -2.7, FOV: 0.5, Near: 0.05, Far: 50},
					Materials:       []engine.RenderMaterial{{Color: "#ffffff", Roughness: 1}},
					Lights:          []engine.RenderLight{{Kind: kind, Color: "#ffffff", Intensity: 20, Angle: 1, CastShadow: casts, DirectionZ: -1}},
					InstancedMeshes: []engine.RenderInstancedMesh{boxAt("caster", 0.6, [3]float64{1, 0, -2}, true)},
					Objects:         []engine.RenderObject{{ID: "wall", Kind: "model-mesh", MaterialIndex: material, VertexCount: 6, ReceiveShadow: receives}},
				}
				if kind == "directional" {
					// The sun shines aside, so that its shadow falls where the one of the spot does.
					b.Lights[0].Intensity, b.Lights[0].DirectionX = 2, 0.5
				}
				for _, corner := range [][2]float64{{-5, -5}, {5, -5}, {5, 5}, {-5, -5}, {5, 5}, {-5, 5}} {
					b.WorldPositions = append(b.WorldPositions, corner[0], corner[1], -4)
					b.WorldNormals = append(b.WorldNormals, 0, 0, 1)
					b.WorldUVs = append(b.WorldUVs, 0, 0)
					b.WorldColors = append(b.WorldColors, 1, 1, 1, 1)
				}
				return drawLocalShadows(t, b).RGBAAt(24, 24).R
			}
			lit := brightness(false, true)
			if dark := brightness(true, true); lit < 60 || int(dark) > int(lit)/2 {
				t.Errorf("material %d, %s: the wall is %d in the shadow and %d without it", material, kind, dark, lit)
			}
			if plain := brightness(true, false); plain != lit {
				t.Errorf("material %d, %s: without ReceiveShadow the wall is %d, want %d", material, kind, plain, lit)
			}
		}
	}
}
