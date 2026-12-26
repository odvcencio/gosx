package bundle

import (
	"bytes"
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
