//go:build !js || !wasm

package bundle

import (
	"bytes"
	"image"
	"testing"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

const probeFrame = 32

// probeRig draws a wall that covers x and y from -1 to 1 at z = 0.5.
type probeRig struct {
	*Renderer
	device *headless.Device
	bundle engine.RenderBundle
}

func newProbeRig(t *testing.T, material engine.RenderMaterial, probes ...engine.RenderEnvironmentProbe) *probeRig {
	t.Helper()
	device, surface := headless.New(probeFrame, probeFrame)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Destroy)
	material.Kind = "standard"
	return &probeRig{Renderer: r, device: device, bundle: engine.RenderBundle{
		Background: "#000000", Materials: []engine.RenderMaterial{material},
		Environment: engine.RenderEnvironment{ToneMapping: "linear", NoDefaultLight: true, World: &engine.RenderWorld{Probes: probes}},
		Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -1, Right: 1, Bottom: -1, Top: 1, Near: 0.1, Far: 10},
		// This light shines on the back. Without any light the renderer adds one.
		Lights:          []engine.RenderLight{{Kind: "directional", DirectionZ: 1, Intensity: 1}},
		InstancedMeshes: []engine.RenderInstancedMesh{{ID: "wall", Kind: "cube", Size: 1, InstanceCount: 1, Transforms: scaledTransform(3, 0, 0, -1)}},
	}}
}

func (rig *probeRig) draw(t *testing.T) *image.RGBA {
	t.Helper()
	if err := rig.Frame(rig.bundle, probeFrame, probeFrame, 0); err != nil {
		t.Fatal(err)
	}
	return rig.device.Framebuffer()
}

// at returns the color where the wall has this x, in the middle row.
func (rig *probeRig) at(t *testing.T, x float64) [3]uint8 {
	t.Helper()
	c := rig.draw(t).RGBAAt(int((x+1)/2*probeFrame), probeFrame/2)
	return [3]uint8{c.R, c.G, c.B}
}

var (
	red   = ibl.Vec3{X: 1}
	green = ibl.Vec3{Y: 1}
	blue  = ibl.Vec3{Z: 1}
	white = engine.RenderMaterial{Color: "#ffffff", Roughness: 1}
)

// evenLight sends one color from every side.
func evenLight(t *testing.T, color ibl.Vec3) engine.RenderIBL {
	return engine.RenderIBL{Radiance: flatCube(t, color, color), Irradiance: flatCube(t, color), BRDFLUT: brdfTable(t)}
}

// probeBetween lights the wall between two values of x.
func probeBetween(id string, low, high float64, light engine.RenderIBL) engine.RenderEnvironmentProbe {
	return engine.RenderEnvironmentProbe{ID: id, Position: [3]float64{(low + high) / 2, 0, 1}, BlendDistance: 0.01, IBL: light,
		Influence: engine.RenderBox{Min: [3]float64{low, -4, -4}, Max: [3]float64{high, 4, 4}}}
}

// TestProbesReplaceTheLightInsideTheirBoxes covers half of the wall with a probe, over
// every kind of light that a scene can have around it.
func TestProbesReplaceTheLightInsideTheirBoxes(t *testing.T) {
	for name, env := range map[string]engine.RenderEnvironment{
		"no light":       {},
		"ambient colors": {AmbientColor: "#0000ff", AmbientIntensity: 1},
		"baked light":    {World: &engine.RenderWorld{IBL: evenLight(t, blue)}},
		"panorama":       {EnvMap: flatHDR(0, 0, 128, 129)},
	} {
		env.ToneMapping, env.NoDefaultLight = "linear", true
		rig := newProbeRig(t, white)
		rig.bundle.Environment = env
		before := rig.at(t, 0.5)
		if rig.bundle.Environment.World == nil {
			rig.bundle.Environment.World = &engine.RenderWorld{}
		}
		rig.bundle.Environment.World.Probes = []engine.RenderEnvironmentProbe{probeBetween("left", -4, 0, evenLight(t, red))}
		if got := rig.at(t, -0.5); !colorsNear(got, [3]uint8{255, 0, 0}, 3) {
			t.Errorf("%s: inside the box the wall is %v, want red", name, got)
		}
		if got := rig.at(t, 0.5); got != before {
			t.Errorf("%s: outside the box the wall goes from %v to %v", name, before, got)
		}
		if notes := rig.Stats().Unsupported; len(notes) != 0 {
			t.Errorf("%s: reported %+v", name, notes)
		}
	}
}

func TestOverlappingProbesShareTheLight(t *testing.T) {
	half := linearToSRGBByte(0.5)
	rig := newProbeRig(t, white, probeBetween("left", -4, 0.3, evenLight(t, red)), probeBetween("right", -0.3, 4, evenLight(t, green)))
	for x, want := range map[float64][3]uint8{-0.8: {255, 0, 0}, 0: {half, half, 0}, 0.8: {0, 255, 0}} {
		if got := rig.at(t, x); !colorsNear(got, want, 3) {
			t.Errorf("at %g the wall is %v, want %v", x, got, want)
		}
	}
}

func TestProbeFadesInFromItsEdge(t *testing.T) {
	probe := probeBetween("room", -1, 4, evenLight(t, red))
	probe.BlendDistance = 2
	rig := newProbeRig(t, white, probe)
	// Half of the way in, the smooth step is one half.
	if got, want := rig.at(t, 0), linearToSRGBByte(0.5); !colorsNear(got, [3]uint8{want, 0, 0}, 5) {
		t.Errorf("half of the way in, the wall is %v, want %d", got, want)
	}
	rig.bundle.Environment.World.Probes[0].Intensity = 0.25
	rig.bundle.Environment.World.Probes[0].BlendDistance = 0.01
	if got, want := rig.at(t, 0), linearToSRGBByte(0.25); !colorsNear(got, [3]uint8{want, 0, 0}, 3) {
		t.Errorf("with a quarter of the intensity the wall is %v, want %d", got, want)
	}
}

// sideCube is red on its right half and green on its left half.
func sideCube(t *testing.T, levels int) string {
	t.Helper()
	var chain ibl.Chain
	for i := range levels {
		chain = append(chain, ibl.CubeFromRadiance(16>>i, func(dir ibl.Vec3) (r, g, b float64) {
			if dir.X > 0 {
				return 1, 0, 0
			}
			return 0, 1, 0
		}))
	}
	data, err := ibl.EncodeCubeKTX2(chain, nil)
	return bakedURL(t, data, err)
}

// TestProbeReflectionsFollowTheWalls looks at a mirror. A ray that leaves it meets the
// wall of the room on the right or on the left of the place where the probe was
// captured.
func TestProbeReflectionsFollowTheWalls(t *testing.T) {
	// The camera is 4.5 from the mirror, and the wall behind the camera 3.5.
	hit := func(x float64) float64 { return x + x/4.5*3.5 }
	light := engine.RenderIBL{Radiance: sideCube(t, 2), Irradiance: flatCube(t, ibl.Vec3{}), BRDFLUT: brdfTable(t)}
	for _, material := range []engine.RenderMaterial{
		{Color: "#ffffff", Metalness: 1, Roughness: 0.001},
		{Color: "#000000", Roughness: 1, Clearcoat: 1},
	} {
		probe := probeBetween("room", -4, 4, light)
		rig := newProbeRig(t, material, probe)
		for _, captured := range []float64{0, -1, 1} {
			rig.bundle.Environment.World.Probes[0].Position[0] = captured
			for _, x := range []float64{-0.9, -0.4, 0.4, 0.9} {
				if got := rig.at(t, x); (got[0] > got[1]) != (hit(x) > captured) {
					t.Errorf("clearcoat %g, captured at %g: %g reflects %v", material.Clearcoat, captured, x, got)
				}
			}
		}
		// Outside of the walls only the direction of the ray counts.
		rig.bundle.Environment.World.Probes[0].Position = [3]float64{3, 0, -2}
		rig.bundle.Environment.World.Probes[0].Projection = &engine.RenderBox{Min: [3]float64{-4, -4, -4}, Max: [3]float64{4, 4, 0}}
		if left, right := rig.at(t, -0.9), rig.at(t, 0.9); left[0] > left[1] || right[0] < right[1] {
			t.Errorf("clearcoat %g: outside of the room the reflections are %v and %v", material.Clearcoat, left, right)
		}
	}
}

func TestProbeRoughnessPicksTheMipLevel(t *testing.T) {
	light := engine.RenderIBL{Radiance: flatCube(t, red, green, blue), Irradiance: flatCube(t, ibl.Vec3{}), BRDFLUT: brdfTable(t)}
	for i, roughness := range []float64{0.001, 0.5, 1} {
		rig := newProbeRig(t, engine.RenderMaterial{Color: "#ffffff", Metalness: 1, Roughness: roughness}, probeBetween("room", -4, 4, light))
		got := rig.at(t, 0)
		for c := range got {
			if bright := got[c] > 150; bright != (c == i) {
				t.Errorf("roughness %g: %v, want only channel %d bright", roughness, got, i)
			}
		}
	}
}

// TestUnusableProbesAreReported keeps the light of the scene and of the other probes.
func TestUnusableProbesAreReported(t *testing.T) {
	good := evenLight(t, red)
	for name, change := range map[string]func(*engine.RenderEnvironmentProbe){
		"no table":       func(p *engine.RenderEnvironmentProbe) { p.IBL.BRDFLUT = "" },
		"no file":        func(p *engine.RenderEnvironmentProbe) { p.IBL.Radiance = "/none.ktx2" },
		"swapped":        func(p *engine.RenderEnvironmentProbe) { p.IBL.Radiance = p.IBL.BRDFLUT },
		"other size":     func(p *engine.RenderEnvironmentProbe) { p.IBL.Radiance = flatCube(t, green, green, green) },
		"empty box":      func(p *engine.RenderEnvironmentProbe) { p.Influence.Max = p.Influence.Min },
		"outside":        func(p *engine.RenderEnvironmentProbe) { p.Position[0] = 9 },
		"negative blend": func(p *engine.RenderEnvironmentProbe) { p.BlendDistance = -1 },
	} {
		bad := probeBetween("bad", 0, 4, evenLight(t, green))
		change(&bad)
		rig := newProbeRig(t, white, probeBetween("good", -4, 0, good), bad)
		rig.bundle.Environment = engine.RenderEnvironment{AmbientColor: "#0000ff", AmbientIntensity: 1, ToneMapping: "linear", NoDefaultLight: true, World: rig.bundle.Environment.World}
		if got := rig.at(t, -0.5); !colorsNear(got, [3]uint8{255, 0, 0}, 3) {
			t.Errorf("%s: the other probe gives %v", name, got)
		}
		if got := rig.at(t, 0.5); got[1] != 0 || got[2] < 100 {
			t.Errorf("%s: without the probe the wall is %v, want blue", name, got)
		}
		if notes := rig.Stats().Unsupported; len(notes) != 1 || notes[0].Target != "bad" {
			t.Errorf("%s: reported %+v", name, notes)
		}
	}
	cube := newProbeRig(t, white, probeBetween("room", -4, 4, good))
	cube.bundle.Environment.EnvMap = flatCube(t, green)
	if got := cube.at(t, 0); got[0] > got[1] || len(cube.Stats().Unsupported) == 0 {
		t.Errorf("beside a cube map the wall is %v with the notes %+v", got, cube.Stats().Unsupported)
	}
}

func TestProbeCubesStayUntilTheFilesChange(t *testing.T) {
	probe := probeBetween("room", -4, 4, evenLight(t, red))
	rig := newProbeRig(t, white, probe)
	rig.draw(t)
	kept := rig.imageProbes.radiance
	rig.bundle.Environment.World.Probes[0].Position[1] = 0.5
	if rig.draw(t); rig.imageProbes.radiance != kept {
		t.Error("a probe that moves is loaded again")
	}
	rig.bundle.Environment.World.Probes[0].IBL = evenLight(t, green)
	if got := rig.at(t, 0); !colorsNear(got, [3]uint8{0, 255, 0}, 3) {
		t.Errorf("with other files the wall is %v, want green", got)
	}
	rig.bundle.Environment.World.Probes = nil
	if rig.draw(t); rig.imageProbes.radiance != nil {
		t.Error("a scene without probes keeps their cubes")
	}
}

// TestProbesFollowARegisteredTable names a BRDF table that the program hands over, first
// too late and then once more.
func TestProbesFollowARegisteredTable(t *testing.T) {
	probe := probeBetween("room", -4, 4, evenLight(t, red))
	data, ok := readTextureSource(probe.IBL.BRDFLUT)
	if !ok {
		t.Fatal("the table cannot be read")
	}
	probe.IBL.BRDFLUT = "table.ktx2"
	rig := newProbeRig(t, white, probe)
	if got := rig.at(t, 0); got[0] != 0 || len(rig.Stats().Unsupported) != 1 {
		t.Errorf("without the table the wall is %v with the notes %+v", got, rig.Stats().Unsupported)
	}
	for range 2 {
		if err := rig.RegisterKTX2Texture("table.ktx2", data); err != nil {
			t.Fatal(err)
		}
		if got := rig.at(t, 0); !colorsNear(got, [3]uint8{255, 0, 0}, 3) || len(rig.Stats().Unsupported) != 0 {
			t.Errorf("with the table the wall is %v with the notes %+v", got, rig.Stats().Unsupported)
		}
		if rig.imageProbes.brdf != rig.textureCache["table.ktx2"] {
			t.Error("the probes keep a table that was replaced")
		}
	}
}

// TestProbeNoteGoesAway repairs the box of a probe.
func TestProbeNoteGoesAway(t *testing.T) {
	probe := probeBetween("room", -4, 4, evenLight(t, red))
	probe.BlendDistance = -1
	rig := newProbeRig(t, white, probe)
	if rig.draw(t); len(rig.Stats().Unsupported) != 1 {
		t.Fatalf("a broken probe has the notes %+v", rig.Stats().Unsupported)
	}
	rig.bundle.Environment.World.Probes[0].BlendDistance = 0.01
	if rig.draw(t); len(rig.Stats().Unsupported) != 0 {
		t.Errorf("a repaired probe has the notes %+v", rig.Stats().Unsupported)
	}
}

// TestSkinnedMeshesUseTheirPose draws a cube that one bone moves, and the same cube
// placed there without bones. Probes and subsurface must treat the two alike.
func TestSkinnedMeshesUseTheirPose(t *testing.T) {
	const way = 0.6
	draw := func(probes, spreads, skinned bool) *image.RGBA {
		rig := newProbeRig(t, white)
		rig.bundle.Lights[0].DirectionZ = -1
		cube := engine.RenderInstancedMesh{ID: "arm", Kind: "cube", Size: 1, InstanceCount: 1, Transforms: scaledTransform(1, -way, 0, 0)}
		if skinned {
			cube.SkinID = "rig"
		} else {
			cube.Transforms = scaledTransform(1, 0, 0, 0)
		}
		black := engine.RenderInstancedMesh{ID: "black", Kind: "cube", Size: 1, InstanceCount: 1, Transforms: scaledTransform(1, 1, 0, 0), MaterialIndex: 1}
		rig.bundle.InstancedMeshes = []engine.RenderInstancedMesh{cube, black}
		skin := white
		skin.Kind, skin.Subsurface = "standard", 1
		dark := skin
		dark.Color = "#000000"
		rig.bundle.Materials = []engine.RenderMaterial{skin, dark}
		if spreads {
			rig.bundle.Environment.World.Subsurface = &engine.RenderSubsurface{ScatterRadius: 12}
		}
		if probes {
			rig.bundle.Environment.World.Probes = []engine.RenderEnvironmentProbe{probeBetween("room", -0.2, 4, evenLight(t, green))}
		}
		palette, err := rig.CreateBonePalette(1)
		if err != nil {
			t.Fatal(err)
		}
		if err := rig.RegisterBonePalette("rig", palette); err != nil {
			t.Fatal(err)
		}
		if err := rig.UploadBonePalette(palette, []float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, way, 0, 0, 1}); err != nil {
			t.Fatal(err)
		}
		return rig.draw(t)
	}
	plain := draw(false, false, false)
	for name, on := range map[string][2]bool{"probes": {true, false}, "subsurface": {false, true}, "both": {true, true}} {
		want, got := draw(on[0], on[1], false), draw(on[0], on[1], true)
		if bytes.Equal(want.Pix, plain.Pix) {
			t.Errorf("%s: the effect changes no pixel", name)
		}
		for i := range want.Pix {
			if d := int(want.Pix[i]) - int(got.Pix[i]); d < -1 || d > 1 {
				t.Errorf("%s: pixel %d, %d differs by %d from a cube without bones", name, i/4%probeFrame, i/4/probeFrame, d)
				break
			}
		}
	}
}

// TestProbesLightBlendedMeshes goes through the bind groups of the other passes.
func TestProbesLightBlendedMeshes(t *testing.T) {
	const half = 0.5
	material := white
	material.BlendMode, material.Opacity = "alpha", half
	rig := newProbeRig(t, material, probeBetween("room", -4, 4, evenLight(t, red)))
	if got, want := rig.at(t, 0), linearToSRGBByte(half); !colorsNear(got, [3]uint8{want, 0, 0}, 80) || got[0] < 90 {
		t.Errorf("the see-through wall is %v", got)
	}
}
