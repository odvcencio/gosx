package bundle

import (
	"image/color"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// lineScene draws horizontal lines through the middle of the frame, one object
// per line. Each line spans from z0 to z1 from left to right.
func lineScene(materials []engine.RenderMaterial, lines ...[2]float64) engine.RenderBundle {
	b := engine.RenderBundle{
		Background: "#000000", Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100}, Materials: materials,
		Environment: engine.RenderEnvironment{ToneMapping: "none"},
	}
	for i, z := range lines {
		b.Objects = append(b.Objects, engine.RenderObject{ID: "line", MaterialIndex: i, VertexOffset: i * 2, VertexCount: 2})
		b.WorldPositions = append(b.WorldPositions, -20, 0.03, z[0], 20, 0.03, z[1])
		b.WorldColors = append(b.WorldColors, 1, 1, 1, 1, 1, 1, 1, 1)
	}
	return b
}

func drawLines(t *testing.T, b engine.RenderBundle) (lit int, middle color.RGBA) {
	t.Helper()
	device, surface := headless.New(64, 64)
	renderer, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	if err := renderer.Frame(b, 64, 64, 0); err != nil {
		t.Fatal(err)
	}
	img := device.Framebuffer()
	for y := range 64 {
		if c := img.RGBAAt(32, y); int(c.R)+int(c.G)+int(c.B) > int(middle.R)+int(middle.G)+int(middle.B) {
			middle = c
		}
		for x := range 64 {
			if c := img.RGBAAt(x, y); c.R > 40 {
				lit++
			}
		}
	}
	return lit, middle
}

func TestWorldLinesReachThePicture(t *testing.T) {
	solid := []engine.RenderMaterial{{Opacity: 1}}
	lit, full := drawLines(t, lineScene(solid, [2]float64{0, 0}))
	if lit < 60 || lit > 200 || full.R < 100 {
		t.Fatalf("a line across the frame lights %d pixels and its middle is %v", lit, full)
	}
	if lit, _ := drawLines(t, lineScene(solid, [2]float64{8, 8})); lit != 0 {
		t.Errorf("a line behind the camera lights %d pixels", lit)
	}
	// One end is behind the camera, so the near plane cuts the line.
	if lit, _ := drawLines(t, lineScene(solid, [2]float64{-20, 8})); lit < 10 {
		t.Errorf("a line that passes the camera lights %d pixels, want the part in front", lit)
	}

	b := lineScene(solid, [2]float64{0, 0})
	b.InstancedMeshes = []engine.RenderInstancedMesh{lookBox("wall", 1, 3, 2)}
	b.Materials = append(b.Materials, engine.RenderMaterial{Color: "#0000ff", Opacity: 1, Unlit: true})
	if _, middle := drawLines(t, b); middle.R > 20 {
		t.Errorf("a box in front of the line leaves it visible: %v", middle)
	}
	// The line stays in front of a see-through box behind it, because opaque
	// lines write depth.
	b.InstancedMeshes[0] = lookBox("glass", 1, 1, -3)
	b.Materials[1].Opacity = 0.9
	if _, middle := drawLines(t, b); middle.R != full.R {
		t.Errorf("a see-through box behind the line draws over it: %v, want %v", middle, full)
	}
}

func TestWorldLineMaterials(t *testing.T) {
	_, full := drawLines(t, lineScene([]engine.RenderMaterial{{Opacity: 1}}, [2]float64{0, 0}))
	_, half := drawLines(t, lineScene([]engine.RenderMaterial{{Opacity: 0.5}}, [2]float64{0, 0}))
	if half.R+20 > full.R || half.R < 20 {
		t.Errorf("a line at half opacity is %v, a full one %v", half, full)
	}
	additive := engine.RenderMaterial{Opacity: 0.5, BlendMode: "additive"}
	_, twice := drawLines(t, lineScene([]engine.RenderMaterial{additive, additive}, [2]float64{0, 0}, [2]float64{0, 0}))
	if twice.R <= half.R+20 {
		t.Errorf("two additive lines give %v, no more than one alone: %v", twice, half)
	}

	b := lineScene([]engine.RenderMaterial{additive, {Opacity: 0.5}, {Kind: "matte", Opacity: 1}}, [2]float64{}, [2]float64{}, [2]float64{})
	_, _, ranges := worldLineBufferBytes(b, [4]float32{}, false)
	if want := [3]worldLineRange{{0, 2}, {2, 2}, {4, 2}}; ranges != want {
		t.Errorf("ranges = %v, want one line in each pass: %v", ranges, want)
	}
}

// TestWorldLineColorsComeOutAsAuthored undoes each tone curve, with and without
// sRGB output. A post effect chain maps lines like everything else.
func TestWorldLineColorsComeOutAsAuthored(t *testing.T) {
	draw := func(srgb bool, mode string, effects []engine.RenderPostEffect) color.RGBA {
		b := lineScene([]engine.RenderMaterial{{Opacity: 1}}, [2]float64{0, 0})
		b.WorldColors = []float64{0.94, 0.5, 0.1, 1, 0.94, 0.5, 0.1, 1}
		b.Environment = engine.RenderEnvironment{ToneMapping: mode, Exposure: 1.7}
		b.PostEffects = effects
		// Many lines make a surface that antialiasing leaves alone.
		b.WorldPositions = nil
		b.Objects[0].VertexCount = 0
		for y := -0.5; y < 0.5; y += 0.01 {
			b.WorldPositions = append(b.WorldPositions, -20, y, 0, 20, y, 0)
			b.WorldColors = append(b.WorldColors, b.WorldColors[:8]...)
			b.Objects[0].VertexCount += 2
		}
		device, surface := headless.New(64, 64)
		renderer, err := New(Config{Device: device, Surface: surface, SRGBColors: srgb})
		if err != nil {
			t.Fatal(err)
		}
		defer renderer.Destroy()
		if err := renderer.Frame(b, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
		return device.Framebuffer().RGBAAt(32, 32)
	}
	want := [3]uint8{240, 128, 26}
	for _, srgb := range []bool{false, true} {
		for _, mode := range []string{"", "none", "aces", "reinhard", "filmic"} {
			if c := draw(srgb, mode, nil); !near([3]uint8{c.R, c.G, c.B}, want, 2) {
				t.Errorf("sRGB %t, tone mapping %q: %v, want %v", srgb, mode, c, want)
			}
		}
	}
	if c := draw(true, "", []engine.RenderPostEffect{{Kind: "tonemap", Mode: "aces"}}); near([3]uint8{c.R, c.G, c.B}, want, 2) {
		t.Errorf("a tone mapping effect leaves the line color at %v", c)
	}
}
