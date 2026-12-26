package bundle

import (
	"bytes"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// TestSeaShowsTheScene looks at the water in front of a glowing red box, and changes the
// reflections, the size and the kind of the sea with one renderer.
func TestSeaShowsTheScene(t *testing.T) {
	device, surface := headless.New(64, 64)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	box := engine.RenderInstancedMesh{ID: "box", Kind: "box", Width: 3, Height: 4, Depth: 1, MaterialIndex: 0, InstanceCount: 1,
		Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, -3, 1}}
	draw := func(o engine.RenderOcean, size int) (pix []byte, red float64) {
		t.Helper()
		b := engine.RenderBundle{
			Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Ocean: &o}},
			Camera:      engine.RenderCamera{Y: 1.5, Z: 5, FOV: 1, Near: 0.1, Far: 1000},
			Materials:   []engine.RenderMaterial{{Kind: "standard", Color: "#ff0000", Emissive: 1, Roughness: 1}},

			InstancedMeshes: []engine.RenderInstancedMesh{box},
		}
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
		pix = bytes.Clone(device.Framebuffer().Pix)
		for y := size * 3 / 4; y < size*7/8; y++ {
			for x := size * 7 / 16; x < size*9/16; x++ {
				at := 4 * (y*size + x)
				red += float64(pix[at]) - float64(pix[at+1])
			}
		}
		return pix, red / float64(size*size/64)
	}
	flat := engine.RenderOcean{Level: -0.5, WaveHeight: 0.05, WaveLength: 10}
	mirror := flat
	mirror.Reflections = &engine.RenderOceanReflections{Mode: "ssr"}

	sky, before := draw(flat, 64)
	if r.mirror.textures[0] != nil {
		t.Error("a sea without reflections copies the scene")
	}
	whole, full := draw(mirror, 64)
	if full < before+3 {
		t.Errorf("the water below a red box is %.1f redder than green, and %.1f without reflections", full, before)
	}
	if got := r.mirror.size; got != [2]int{32, 32} {
		t.Errorf("the copies have the size %v, want half of the picture", got)
	}
	mirror.Reflections = &engine.RenderOceanReflections{Mode: "ssr", Strength: 0.5}
	if _, half := draw(mirror, 64); half <= before+1 || half >= full-1 {
		t.Errorf("half the strength gives %.1f, between %.1f and %.1f", half, before, full)
	}
	mirror.Reflections = &engine.RenderOceanReflections{Mode: "ssr", Resolution: 1}
	draw(mirror, 64)
	if got := r.mirror.size; got != [2]int{64, 64} {
		t.Errorf("the copies at full resolution have the size %v", got)
	}
	mirror.Reflections = &engine.RenderOceanReflections{Mode: "ssr"}
	if again, _ := draw(mirror, 64); !bytes.Equal(again, whole) {
		t.Error("the picture is another one after a change of the resolution")
	}
	mirror.Spectrum = &engine.RenderOceanSpectrum{WindSpeed: 1, Fetch: 1}
	if _, waves := draw(mirror, 64); waves < before+3 {
		t.Errorf("with a spectrum the water is %.1f redder than green", waves)
	}
	if err := r.Frame(engine.RenderBundle{Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 1000}}, 64, 64, 0); err != nil || r.mirror.textures[0] != nil {
		t.Errorf("a scene without a sea keeps the copies (error %v)", err)
	}
	mirror.Reflections = nil
	draw(mirror, 64)
	if again, _ := draw(flat, 64); !bytes.Equal(again, sky) || r.mirror.textures[0] != nil {
		t.Error("something of the reflections is left after they went off")
	}
}

// TestSeaShowsTheSceneFromBelow looks at what only a camera below the water sees: the
// underside of a board whose top is red and whose bottom is green.
func TestSeaShowsTheSceneFromBelow(t *testing.T) {
	device, surface := headless.New(64, 64)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	board := func(id string, y float64, material int) engine.RenderInstancedMesh {
		return engine.RenderInstancedMesh{ID: id, Kind: "box", Width: 4, Height: 0.1, Depth: 2, MaterialIndex: material, InstanceCount: 1, PlanarReflection: true,
			Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, y, -1, 1}}
	}
	boards := []engine.RenderInstancedMesh{board("top", 0.9, 0), board("bottom", 0.8, 1)}
	draw := func(meshes []engine.RenderInstancedMesh, reflections *engine.RenderOceanReflections, size int) (pix []byte, red, green float64) {
		t.Helper()
		b := engine.RenderBundle{
			Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Ocean: &engine.RenderOcean{Level: -0.5, WaveHeight: 0.02, WaveLength: 10, Reflections: reflections}}},
			Camera:      engine.RenderCamera{Y: 1.5, Z: 9, FOV: 1, Near: 0.1, Far: 1000},
			Materials: []engine.RenderMaterial{{Kind: "standard", Color: "#ff0000", Emissive: 1, Roughness: 1},
				{Kind: "standard", Color: "#00ff00", Emissive: 1, Roughness: 1}},
			InstancedMeshes: meshes,
		}
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
		pix = bytes.Clone(device.Framebuffer().Pix)
		for y := size * 5 / 8; y < size; y++ {
			for x := size * 7 / 16; x < size*9/16; x++ {
				at := 4 * (y*size + x)
				red = max(red, float64(pix[at])-float64(pix[at+1]))
				green = max(green, float64(pix[at+1])-float64(pix[at]))
			}
		}
		return pix, red, green
	}
	planar := &engine.RenderOceanReflections{Mode: "planar"}
	plain, _, before := draw(boards, nil, 64)
	below, red, green := draw(boards, planar, 64)
	if green < before+20 || red > 5 {
		t.Errorf("the water is up to %.0f greener than red and %.0f redder, and %.0f greener without reflections", green, red, before)
	}
	if got := r.planar.size; got != [2]int{32, 32} {
		t.Errorf("the picture from below has the size %v, want half of the picture", got)
	}

	// Each mesh can stay out of the mirror, and a mirror without meshes takes no memory.
	top := slices.Clone(boards)
	top[1].PlanarReflection = false
	if _, red, green := draw(top, planar, 64); red < 20 || green > before+5 {
		t.Errorf("without the lower board the water is up to %.0f redder and %.0f greener", red, green)
	}
	top[0].PlanarReflection = false
	if none, _, _ := draw(top, planar, 64); !bytes.Equal(none, plain) || r.planar.targets[0] != nil {
		t.Error("the water shows boards that stay out of the mirror")
	}
	if again, _, _ := draw(boards, planar, 64); !bytes.Equal(again, below) {
		t.Error("the picture is another one when the boards are back")
	}

	// What stands below the water is not in the mirror.
	sunk := []engine.RenderInstancedMesh{board("sunk", -0.8, 1)}
	still, _, _ := draw(sunk, nil, 64)
	if got, _, _ := draw(sunk, planar, 64); !bytes.Equal(got, still) {
		t.Error("the water reflects a board that lies below it")
	}

	// The mirror hides the back of a mesh with one side, as the picture does.
	sheet := board("sheet", 0.8, 1)
	sheet.Kind = "plane"
	sheet.Height = 2
	if _, _, green := draw([]engine.RenderInstancedMesh{sheet}, planar, 64); green > before+5 {
		t.Errorf("the back of a sheet makes the water up to %.0f greener", green)
	}
	sheet.Transforms = []float64{1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0.8, -1, 1}
	if _, _, green := draw([]engine.RenderInstancedMesh{sheet}, planar, 64); green < before+20 {
		t.Errorf("the front of a sheet makes the water up to %.0f greener", green)
	}

	// A scene that needs another shader needs it in the mirror too.
	old := r.planar.rigid
	r.dropLitPipelines()
	if r.planar.rigid != nil {
		t.Error("the mirror keeps a pipeline of a shader that is gone")
	}
	if again, _, _ := draw(boards, planar, 64); !bytes.Equal(again, below) || r.planar.rigid == old {
		t.Error("the picture is another one with new pipelines")
	}

	// Other sizes and modes in between leave nothing behind.
	draw(boards, planar, 48)
	draw(boards, &engine.RenderOceanReflections{Mode: "ssr"}, 64)
	if r.planar.targets[0] != nil {
		t.Error("ssr alone keeps the picture from below")
	}
	if _, _, green := draw(boards, &engine.RenderOceanReflections{Mode: "ssr+planar"}, 64); green < before+20 {
		t.Errorf("with both kinds the water is up to %.0f greener than red", green)
	}
	if again, _, _ := draw(boards, planar, 64); !bytes.Equal(again, below) {
		t.Error("the picture is another one after a change of the size and the mode")
	}
	if again, _, _ := draw(boards, nil, 64); !bytes.Equal(again, plain) || r.planar.targets[0] != nil {
		t.Error("something of the mirror is left after it went off")
	}
}

// TestSeaShowsWhatIsAboveThePicture looks down at the water, so that the camera doesn't see
// the board but its reflection.
func TestSeaShowsWhatIsAboveThePicture(t *testing.T) {
	device, surface := headless.New(96, 96)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	red := func(height float64) (pixels int) {
		b := engine.RenderBundle{
			Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Ocean: &engine.RenderOcean{Level: -0.5, WaveHeight: 0.01, WaveLength: 10,
				Reflections: &engine.RenderOceanReflections{Mode: "planar"}}}},
			Camera:    engine.RenderCamera{Y: 2, Z: 9, RotationX: 0.4, FOV: 0.8, Near: 0.1, Far: 1000},
			Materials: []engine.RenderMaterial{{Kind: "standard", Color: "#ff0000", Emissive: 3, Roughness: 1}},
			InstancedMeshes: []engine.RenderInstancedMesh{{ID: "board", Kind: "box", Width: 3, Height: 0.4, Depth: 3, InstanceCount: 1, PlanarReflection: true,
				Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, height, 0, 1}}},
		}
		if err := r.Frame(b, 96, 96, 0); err != nil {
			t.Fatal(err)
		}
		pix := device.Framebuffer().Pix
		for i := 0; i < len(pix); i += 4 {
			if int(pix[i]) > int(pix[i+1])+5 {
				pixels++
			}
		}
		return pixels
	}
	if got := red(6); got < 100 {
		t.Errorf("a board above the picture makes %d pixels of the water red", got)
	}
	if got := red(30); got != 0 {
		t.Errorf("a board that the water can't show makes %d pixels red", got)
	}
}

// TestSceneFromBelowKeepsTheRestOfTheScene checks which numbers the camera below the water
// has of its own.
func TestSceneFromBelowKeepsTheRestOfTheScene(t *testing.T) {
	r := &Renderer{}
	main := sceneUniformBlock{viewProj: mat4{0: 1}, cameraPos: [4]float32{1, 2, 3, 4}, fogParams: [4]float32{5, 6, 7, 8}, clusterView: [4]float32{9, 10, 11, 12}}
	main.wind[1] = [4]float32{13, 14, 15, 16}
	got := sceneFromBelow(r.sceneUniformBytes(main), mat4{0: 2, 15: 3}, -1.5)
	main.viewProj, main.cameraPos[1], main.clusterView = mat4{0: 2, 15: 3}, -5, [4]float32{}
	if !bytes.Equal(got, r.sceneUniformBytes(main)) {
		t.Error("the scene from below differs in more than its camera and the clusters of lights")
	}
}

// The shader of the browser is edited by its text, so a change there must not pass by.
func TestSeaMirrorShaderIsComplete(t *testing.T) {
	file, err := oceanFFT.ReadFile("oceanfft/reflect.wgsl")
	if err != nil {
		t.Fatal(err)
	}
	waves, err := oceanFFT.ReadFile("oceanfft/surface.wgsl")
	if err != nil {
		t.Fatal(err)
	}
	for _, surface := range []string{oceanBrowserWGSL, string(waves)} {
		source := oceanWGSL(surface, mirrorWGSL(string(file)))
		for text, count := range map[string]int{
			"refl = oceanGeometryReflection(": 1, "spec = mix(spec, oceanSunPath(": 1, "reflectionDecode(c.r)": 1,
			"var opaqueDepth: texture_depth_2d;": 1, ",0);\n  if (d >= 0.999999)": 1, "ocean.p[7].w > 0.5": 1,
			"reflectionSampler": 0, "reflection.settings.w": 0, "//GOSX_REFLECT": 0, "//GOSX_SUN": 0,
		} {
			if got := strings.Count(source, text); got != count {
				t.Errorf("the shader has %d times %q, want %d", got, text, count)
			}
		}
		if plain := oceanWGSL(surface, ""); strings.Contains(plain, "reflection") || strings.Contains(plain, "//GOSX_REFLECT") {
			t.Error("a sea without reflections has their shader")
		}
	}
}
