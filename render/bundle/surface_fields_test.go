package bundle

import (
	"bytes"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// wall is a square in the x-y plane that faces +Z.
func wall(id string, material int, transform []float64) engine.RenderInstancedMesh {
	return engine.RenderInstancedMesh{ID: id, MaterialIndex: material, InstanceCount: 1, Transforms: transform,
		Vertices: &engine.RenderMeshVertices{
			Positions: []float64{-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0},
			Normals:   []float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1},
			UVs:       []float64{0, 1, 1, 1, 1, 0, 0, 0},
			Indices:   []uint32{0, 1, 2, 0, 2, 3},
		}}
}

// turned is a half turn about the y axis.
func turned() []float64 { return []float64{-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1} }

func TestDoubleSidedMaterialShowsItsBack(t *testing.T) {
	env := engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 0.4, SkyColor: "#000000", GroundColor: "#000000"}
	one := engine.RenderMaterial{Kind: "standard", Color: "#c08040", Roughness: 0.7}
	both := one
	both.DoubleSided = true
	shot := func(material engine.RenderMaterial, transform []float64) [3]uint8 {
		return lookFrame(t, env, nil, []engine.RenderMaterial{material}, wall("wall", 0, transform))
	}
	front := shot(one, scaledTransform(1, 0, 0, 0))
	if front == ([3]uint8{}) {
		t.Fatal("the front draws nothing")
	}
	if got := shot(one, turned()); got != ([3]uint8{}) {
		t.Errorf("the back of a one-sided wall draws %v", got)
	}
	// The normal of a back face turns to the camera, so both sides look alike.
	for name, transform := range map[string][]float64{"front": scaledTransform(1, 0, 0, 0), "back": turned()} {
		if got := shot(both, transform); !near(got, front, 1) {
			t.Errorf("the %s of a double-sided wall draws %v, want %v", name, got, front)
		}
	}
}

// TestDoubleSidedMaterialCastsFromItsBack hangs a wall with its back to the light.
func TestDoubleSidedMaterialCastsFromItsBack(t *testing.T) {
	// Lying flat, facing down.
	down := []float64{1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1.2, 0, 1}
	for _, static := range []bool{false, true} {
		_, frame := newVertexRenderer(t)
		shot := func(doubleSided, casts bool) []byte {
			b := vertexScene(engine.RenderInstancedMesh{Kind: "none"})
			b.Materials = append(b.Materials, engine.RenderMaterial{Kind: "standard", Color: "#ffffff", AlphaCutoff: 0.5, DoubleSided: doubleSided})
			w := wall("wall", 1, down)
			w.CastShadow, w.StaticShadow = casts, static
			b.InstancedMeshes[0] = w
			// Look past the wall, at the floor alone.
			b.Camera = engine.RenderCamera{Y: 0.9, Z: 3, RotationX: 0.5, FOV: 0.8, Near: 0.1, Far: 20}
			return frame(b)
		}
		if bytes.Equal(shot(true, false), shot(true, true)) {
			t.Errorf("static %v: a double-sided wall casts no shadow from its back", static)
		}
		if !bytes.Equal(shot(false, false), shot(false, true)) {
			t.Errorf("static %v: a one-sided wall casts a shadow from its back", static)
		}
	}
}

func TestEmissiveColor(t *testing.T) {
	color := func(r, g, b float64) *[3]float64 { return &[3]float64{r, g, b} }
	for name, tc := range map[string]struct {
		material engine.RenderMaterial
		want     [3]uint8
	}{
		"own color":     {engine.RenderMaterial{Color: "#ff0000", Emissive: 1}, [3]uint8{255, 0, 0}},
		"emissiveColor": {engine.RenderMaterial{Color: "#000000", Emissive: 1, EmissiveColor: color(0, 1, 0)}, [3]uint8{0, 255, 0}},
		"strength":      {engine.RenderMaterial{Color: "#000000", Emissive: 0.5, EmissiveColor: color(0, 1, 0)}, [3]uint8{0, 188, 0}},
		"black":         {engine.RenderMaterial{Color: "#000000", Emissive: 1, EmissiveColor: color(0, 0, 0)}, [3]uint8{}},
		"invalid":       {engine.RenderMaterial{Color: "#ff0000", Emissive: 1, EmissiveColor: color(0, math.NaN(), 0)}, [3]uint8{255, 0, 0}},
		"negative":      {engine.RenderMaterial{Color: "#ff0000", Emissive: 1, EmissiveColor: color(0, -1, 0)}, [3]uint8{255, 0, 0}},
	} {
		// A black metal reflects nothing, so the emission is all there is to see.
		tc.material.Kind, tc.material.Metalness = "standard", 1
		env := engine.RenderEnvironment{ToneMapping: "none", SkyColor: "#000000", GroundColor: "#000000"}
		if got := lookFrame(t, env, nil, []engine.RenderMaterial{tc.material}, lookBox("a", 0, 1, 0)); !near(got, tc.want, 1) {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
}

// TestNormalScale tilts a wall with one normal map texel, at several strengths
// and from both sides.
func TestNormalScale(t *testing.T) {
	const size = 32
	shot := func(normalMap string, scale *float64, transform []float64) [3]uint8 {
		t.Helper()
		device, surface := headless.New(size, size)
		r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
		if err != nil {
			t.Fatal(err)
		}
		defer r.Destroy()
		if err := r.RegisterRGBATexture("tilt", []byte{208, 128, 230, 255}, 1, 1); err != nil {
			t.Fatal(err)
		}
		if err := r.Frame(engine.RenderBundle{
			Background:  "#000000",
			Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -2, Right: 2, Bottom: -2, Top: 2, Near: 0.1, Far: 10},
			Environment: engine.RenderEnvironment{AmbientColor: "#000000", SkyColor: "#000000", GroundColor: "#000000"},
			Lights:      []engine.RenderLight{{Kind: "directional", Color: "#ffffff", Intensity: 1.5, DirectionX: -1, DirectionZ: -1}},
			Materials: []engine.RenderMaterial{{Kind: "standard", Color: "#808080", Roughness: 1, DoubleSided: true,
				NormalMap: normalMap, NormalScale: scale}},
			InstancedMeshes: []engine.RenderInstancedMesh{wall("wall", 0, transform)},
		}, size, size, 0); err != nil {
			t.Fatal(err)
		}
		c := device.Framebuffer().RGBAAt(size/2, size/2)
		return [3]uint8{c.R, c.G, c.B}
	}
	scale := func(v float64) *float64 { return &v }
	facing := scaledTransform(1, 0, 0, 0)
	plain, full := shot("", nil, facing), shot("tilt", nil, facing)
	if full[0] < plain[0]+15 {
		t.Fatalf("the map does not turn the wall to the light: %v and %v", plain, full)
	}
	if got := shot("tilt", scale(1), facing); got != full {
		t.Errorf("strength 1 draws %v, want %v", got, full)
	}
	if got := shot("tilt", scale(0), facing); !near(got, plain, 1) {
		t.Errorf("strength 0 draws %v, want the plain wall %v", got, plain)
	}
	if got := shot("tilt", scale(0.5), facing); got[0] <= plain[0]+3 || got[0] >= full[0]-3 {
		t.Errorf("strength 0.5 draws %v, want between %v and %v", got, plain, full)
	}
	if got := shot("tilt", scale(-1), facing); got[0] >= plain[0]-15 {
		t.Errorf("strength -1 draws %v, want darker than %v", got, plain)
	}
	// The half turn reverses the tangent, and the browser keeps it reversed on a
	// back face, so there the same texel tilts away from the light.
	if got := shot("tilt", nil, turned()); got[0] >= plain[0]-15 {
		t.Errorf("the back draws %v, want darker than %v", got, plain)
	}
}
