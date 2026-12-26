//go:build !js || !wasm

package bundle

import (
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"math"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// TestTerrainShaderIsTheBrowsers compares every function of the ground with the one of the
// browser, whose textures and samplers have other names.
func TestTerrainShaderIsTheBrowsers(t *testing.T) {
	data, err := os.ReadFile("../../client/runtime/scene3d/terrain-wgsl.ts")
	if err != nil {
		t.Fatal(err)
	}
	browser := strings.NewReplacer("roughnessTex, roughnessSamp", "roughnessMapTex, baseColorSampler", "metalnessTex, metalnessSamp", "metalnessMapTex, baseColorSampler",
		"emissiveTex, emissiveSamp", "emissiveMapTex, baseColorSampler", "specularColorTex, specularColorSamp", "specColorTex, baseColorSampler",
		"occlusionTex, occlusionSamp", "occlusionMapTex, baseColorSampler", "specularIntensityTex, specularIntensitySamp", "specIntensityTex, baseColorSampler",
		"thicknessTex, thicknessSamp", "normalMapTexture, baseColorSampler", "terrainNormal3, terrainNormal3Samp", "layerMaps, baseColorSampler",
		"albedoTex, albedoSamp", "baseColorTexture, normalMapSampler", "normalTex, normalSamp", "heightMapTex, normalMapSampler",
		"in: VertexOutput", "in: VSOut").Replace(string(data))
	source, err := terrainLitSource()
	if err != nil {
		t.Fatal(err)
	}
	names := []string{"terrainGrid", "terrainSurface", "terrainMask", "terrainTap", "terrainHash", "terrainMacroNoise", "terrainNormalTap",
		"terrainPerturb", "terrainLayer", "terrainLayerNormal", "terrainSurfaceAt"}
	for _, name := range names {
		function := func(text string) string {
			return regexp.MustCompile(`(?s)\nfn ` + name + `\(.*?\n}`).FindString(text)
		}
		if want := function(browser); want == "" || function(source) != want {
			t.Errorf("%s is not that of the browser, which is:%s", name, want)
		}
	}
	for _, name := range []string{"struct TerrainSurface {", "TERRAIN_LAYER_LIMIT", "TERRAIN_TRIPLANAR_ENABLED"} {
		line := regexp.MustCompile(`.*` + regexp.QuoteMeta(name) + `\b.*;|.*` + regexp.QuoteMeta(name) + `.*;`)
		want := strings.TrimSpace(strings.TrimPrefix(line.FindString(browser), "  const overrides = `"))
		want = strings.Replace(strings.Replace(want, "override ", "const ", 1), ": u32", " : u32", 1)
		if want == "" || !strings.Contains(source, want) {
			t.Errorf("the shader lacks %q", want)
		}
	}
}

func TestGroundNeedsItsPlacesInTheLitShader(t *testing.T) {
	if _, err := groundIn(strings.Replace(litWGSL, "let sampled =", "let texel =", 1)); err == nil {
		t.Error("the ground goes into a shader without a place for its color")
	}
}

// waves is ground of 129 by 97 samples with slopes of many kinds.
func waves() *engine.RenderTerrain {
	ground := &engine.RenderTerrain{Columns: 129, Rows: 97, MinX: -100, MinZ: -60, SizeX: 256, SizeZ: 192, BaseY: -4, HeightScale: 40, Levels: 4, Spacing: 1,
		LODErrors: []float64{0, 0.05, 0.2, 0.8}, PixelError: 1.5, TriplanarSlope: 40}
	distance := func(v, to int) int { return max(v-to, to-v) }
	for row := range ground.Rows {
		for column := range ground.Columns {
			height := distance((column*5+row*3)%256, 128)*300 + distance((column*2-row+512)%200, 100)*150
			ground.Heights = binary.LittleEndian.AppendUint16(ground.Heights, uint16(height))
		}
	}
	return ground
}

// TestTerrainSelectionMatchesTheBrowser compares with testdata/terrain_selection.json,
// which holds the patches and the uniform of the browser for the same ground.
func TestTerrainSelectionMatchesTheBrowser(t *testing.T) {
	data, err := os.ReadFile("testdata/terrain_selection.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Height           int
		FOV              float64
		Eye              [3]float64
		Matrix           mat4
		Patches, Uniform []float32
	}
	if err := json.Unmarshal(data, &cases); err != nil || len(cases) != 3 {
		t.Fatal(len(cases), err)
	}
	ground := waves()
	first := engine.RenderTerrainLayer{Color: "#336699", Roughness: 0.7, Scale: 5, MinHeight: -3, MaxHeight: 12, MinSlope: 10, MaxSlope: 80, HeightBlend: 3, SlopeBlend: 7}
	second := first
	second.Color, second.MaxSlope = "#ffffff", 90
	ground.Layers = []engine.RenderTerrainLayer{first, second}
	model, err := newTerrainModel(ground)
	if err != nil {
		t.Fatal(err)
	}
	for i, tc := range cases {
		planes := extractFrustumPlanes(tc.Matrix)
		ranges := model.ranges(tc.Height, tc.FOV*math.Pi/180, ground.PixelError, ground.LODErrors)
		s := terrainSelection{model: model, origin: [3]float64{ground.MinX, ground.BaseY, ground.MinZ}, eye: tc.Eye, planes: &planes, ranges: &ranges, limit: terrainMaxPatches}
		s.run()
		if !slices.Equal(s.patches, tc.Patches) {
			t.Errorf("view %d takes the patches\n%v, want\n%v", i, s.patches, tc.Patches)
		}
		drawn := terrainResources{source: ground, model: model}
		drawn.putBlock(engine.RenderCamera{}, &ranges, [terrainMaxLayers][2]bool{{true, false}, {}, {true, false}}, true)
		for k, want := range tc.Uniform {
			if got := drawn.block[k]; math.Abs(float64(got-want)) > 1e-6*math.Max(1, math.Abs(float64(want))) {
				t.Errorf("view %d: value %d of vector %d is %g, want %g", i, k%4, k/4, got, want)
			}
		}
	}
}

// terrainScene is a frame of the ground from a camera, with a sun from above.
func terrainScene(ground *engine.RenderTerrain) engine.RenderBundle {
	return engine.RenderBundle{
		Background: "#ff00ff", Camera: engine.RenderCamera{X: 28, Y: 90, Z: 150, RotationX: 0.75, FOV: 1, Near: 0.5, Far: 2000},
		Environment: engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 0.4, World: &engine.RenderWorld{Terrain: ground}},
		Lights:      []engine.RenderLight{{Kind: "directional", Color: "#ffffff", Intensity: 2, DirectionX: -0.2, DirectionY: -1, DirectionZ: -0.1}},
	}
}

// TestTerrainHasNoHoles looks at the ground at a slant from above and from below, where a
// gap between two patches shows the background.
func TestTerrainHasNoHoles(t *testing.T) {
	const size = 300
	rig := newTemporalRig(t, size, Config{})
	ground := waves()
	ground.Levels, ground.Spacing, ground.HeightScale = 3, 2, 6
	for i := range ground.Columns * ground.Rows {
		// Every sample is far from the line between its neighbors.
		binary.LittleEndian.PutUint16(ground.Heights[2*i:], uint16(i*i*40503>>7))
	}
	for _, view := range []engine.RenderCamera{
		{X: 28, Y: 60, Z: 130, RotationX: 0.5}, {X: 90, Y: 70, Z: 120, RotationX: 0.6}, {X: 28, Y: -30, Z: 125, RotationX: -0.4}, {X: -20, Y: -24, Z: 125, RotationX: -0.3},
	} {
		view.FOV, view.Near, view.Far = 1.2, 0.5, 2000
		b := terrainScene(ground)
		b.Camera = view
		picture := rig.frame(b)
		sin, cos := math.Sincos(view.RotationX)
		inside := 0
		for y := range size {
			for x := range size {
				reach := math.Tan(view.FOV / 2)
				right, up := (float64(x)+0.5-size/2)*2/size*reach, (size/2-float64(y)-0.5)*2/size*reach
				ray := [3]float64{right, up*cos - sin, -up*sin - cos}
				// The ground lies between these heights, so a ray that passes both over
				// the ground has to meet it.
				over := func(height float64) bool {
					way := (height - view.Y) / ray[1]
					atX, atZ := view.X+way*ray[0], view.Z+way*ray[2]
					return way > 0 && atX > -99 && atX < 155 && atZ > -59 && atZ < 131
				}
				if !over(-4) || !over(2) {
					continue
				}
				inside++
				if c := picture.RGBAAt(x, y); c.R > 200 && c.G < 60 && c.B > 200 {
					t.Fatalf("seen from %g, %g, %g the ground has a hole at pixel %d, %d", view.X, view.Y, view.Z, x, y)
				}
			}
		}
		if inside < size*size/5 {
			t.Errorf("only %d pixels have to show ground from %g, %g, %g", inside, view.X, view.Y, view.Z)
		}
	}
}

// TestTerrainFitsItsLimits asks for more detail than there is room for.
func TestTerrainFitsItsLimits(t *testing.T) {
	ground := waves()
	ground.Levels, ground.Spacing, ground.PixelError, ground.CastShadow = 8, 1.0/16, 1e-6, true
	ground.LODErrors = []float64{0, 1, 2, 4, 8, 16, 32, 64}
	rig := newTemporalRig(t, 32, Config{})
	b := terrainScene(ground)
	b.Camera = engine.RenderCamera{X: 28, Y: 300, Z: 36, RotationX: math.Pi / 2, FOV: 1, Near: 0.5, Far: 2000}
	rig.frame(b)
	drawn := &rig.renderer.terrain
	if drawn.drawn[1] > terrainMaxPatches || drawn.drawn[1] < terrainMaxPatches/4 {
		t.Errorf("%d patches are drawn", drawn.drawn[1])
	}
	area := 0.0
	for i := range drawn.drawn[1] {
		side := float64(drawn.selection[4*i+2]) * terrainPatchQuads * ground.Spacing
		area += side * side
	}
	if area != ground.SizeX*ground.SizeZ {
		t.Errorf("the patches cover %g of %g", area, ground.SizeX*ground.SizeZ)
	}
}

func meanColor(picture *image.RGBA, x0, y0, x1, y1 int) (out [3]float64) {
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			c := picture.RGBAAt(x, y)
			for i, v := range [3]uint8{c.R, c.G, c.B} {
				out[i] += float64(v) / float64((x1-x0)*(y1-y0))
			}
		}
	}
	return out
}

func flatGround() *engine.RenderTerrain {
	return &engine.RenderTerrain{Columns: 2, Rows: 2, Heights: make([]byte, 8), MinX: -20, MinZ: -20, SizeX: 40, ReceiveShadow: true}
}

func fromAbove(ground *engine.RenderTerrain) engine.RenderBundle {
	b := terrainScene(ground)
	b.Camera = engine.RenderCamera{Y: 30, RotationX: math.Pi / 2, FOV: 0.6, Near: 0.5, Far: 200}
	b.Lights[0].DirectionX, b.Lights[0].DirectionZ = 0, 0
	return b
}

// TestTerrainLayersKeepTheirTextures gives each layer a texture of one color and a map
// that turns its normal to its own side.
func TestTerrainLayersKeepTheirTextures(t *testing.T) {
	images := map[string]color.RGBA{"red": {255, 0, 0, 255}, "green": {0, 255, 0, 255}, "blue": {0, 0, 255, 255}, "yellow": {255, 255, 0, 255},
		"flat": {128, 128, 255, 255}, "tilted": {250, 128, 150, 255}}
	rig := newTemporalRig(t, 48, Config{})
	for name, c := range images {
		pixels := make([]byte, 0, 64)
		for range 16 {
			pixels = append(pixels, c.R, c.G, c.B, 255)
		}
		if err := rig.renderer.RegisterRGBATexture(name, pixels, 4, 4); err != nil {
			t.Fatal(err)
		}
	}
	names := [...]string{"red", "green", "blue", "yellow"}
	for top, name := range names {
		show := func(relief string) [3]float64 {
			ground := flatGround()
			for i := range top + 1 {
				layer := engine.RenderTerrainLayer{Color: "#ffffff", Albedo: names[i], Normal: "flat"}
				if i == top {
					layer.Normal = relief
				}
				ground.Layers = append(ground.Layers, layer)
			}
			return meanColor(rig.frame(fromAbove(ground)), 16, 16, 32, 32)
		}
		even, tilted := show("flat"), show("tilted")
		for i, want := range [3]uint8{images[name].R, images[name].G, images[name].B} {
			if (even[i] > 100) != (want > 0) {
				t.Errorf("layer %d with a %s texture shows %v", top, name, even)
				break
			}
		}
		if sum := func(c [3]float64) float64 { return c[0] + c[1] + c[2] }; sum(tilted) > 0.9*sum(even) {
			t.Errorf("the normal map of layer %d leaves %v at %v", top, even, tilted)
		}
	}
}

func TestTerrainPaintsLayersWithTheSplatMap(t *testing.T) {
	ground := flatGround()
	ground.Layers = []engine.RenderTerrainLayer{{Color: "#ff0000"}, {Color: "#00ff00"}, {Color: "#0000ff"}, {Color: "#ffff00"}}
	// Columns from left to right: only the first layer, then each of the others.
	ground.Splat = &engine.RenderTerrainSplat{Columns: 4, Rows: 1, Data: []byte{0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255}}
	b := fromAbove(ground)
	b.Camera.FOV = 2 * math.Atan(20.0/30)
	picture := newTemporalRig(t, 64, Config{}).frame(b)
	for i, want := range [][3]bool{{true, false, false}, {false, true, false}, {false, false, true}, {true, true, false}} {
		x := []int{0, 21, 42, 63}[i]
		c := picture.RGBAAt(x, 32)
		if got := [3]bool{c.R > 90, c.G > 90, c.B > 90}; got != want {
			t.Errorf("place %d of the splat map shows %v", i, c)
		}
	}
}

func TestTerrainTakesAndCastsShadows(t *testing.T) {
	box := engine.RenderInstancedMesh{ID: "box", Kind: "box", Width: 4, Height: 1, Depth: 4, InstanceCount: 1, CastShadow: true,
		Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 8, 0, 1}}
	rig := newTemporalRig(t, 64, Config{})
	show := func(receive bool) [3]float64 {
		ground := flatGround()
		ground.ReceiveShadow = receive
		b := fromAbove(ground)
		b.Camera.Y = 6 // under the box
		b.Materials, b.InstancedMeshes = []engine.RenderMaterial{{Kind: "standard", Color: "#ffffff"}}, []engine.RenderInstancedMesh{box}
		b.Lights[0].CastShadow, b.Environment.AmbientIntensity = true, 0.05
		return meanColor(rig.frame(b), 28, 28, 36, 36)
	}
	if dark, light := show(true), show(false); dark[1] > 0.9*light[1] {
		t.Errorf("under a box the ground shows %v, and %v without shadows", dark, light)
	}

	// A mountain far outside the shadow map of what the camera sees.
	far := func(cast bool) [3]float64 {
		ground := flatGround()
		ground.Columns, ground.Rows, ground.MinX, ground.SizeX, ground.HeightScale, ground.CastShadow = 101, 2, -180, 200, 60, cast
		ground.SizeZ, ground.Heights = 40, nil
		for range 2 {
			for column := range 101 {
				ground.Heights = binary.LittleEndian.AppendUint16(ground.Heights, uint16(65535*max(0, 10-max(column-20, 20-column))/10))
			}
		}
		ground.Levels, ground.Spacing = 3, 200.0/128
		b := fromAbove(ground)
		b.Camera.Far, b.Environment.AmbientIntensity = 40, 0.05
		b.Lights = []engine.RenderLight{{Kind: "directional", Color: "#ffffff", Intensity: 3, DirectionX: 1, DirectionY: -0.2, CastShadow: true}}
		return meanColor(rig.frame(b), 16, 16, 48, 48)
	}
	if dark, light := far(true), far(false); dark[1] > 0.95*light[1] {
		t.Errorf("behind a far mountain the ground shows %v, and %v when the ground casts nothing", dark, light)
	}

	// A steep ridge between a low sun and flat ground.
	for _, lamp := range []engine.RenderLight{
		{Kind: "directional", Color: "#ffffff", Intensity: 3, DirectionX: 1, DirectionY: -0.4, CastShadow: true},
		{Kind: "spot", Color: "#ffffff", Intensity: 4000, X: -18, Y: 8, DirectionX: 1, DirectionY: -0.3, Angle: 0.9, CastShadow: true},
	} {
		show := func(cast bool) [3]float64 {
			ground := flatGround()
			ground.Columns, ground.Rows, ground.HeightScale, ground.CastShadow = 41, 2, 10, cast
			ground.Heights = nil
			for range 2 {
				for column := range 41 {
					height := uint16(0)
					if column >= 16 && column <= 18 {
						height = 65535
					}
					ground.Heights = binary.LittleEndian.AppendUint16(ground.Heights, height)
				}
			}
			ground.Levels, ground.Spacing = 2, 40.0/64
			b := fromAbove(ground)
			b.Lights, b.Environment.AmbientIntensity = []engine.RenderLight{lamp}, 0.05
			return meanColor(rig.frame(b), 34, 30, 40, 34) // about 1 to 4 units to the right
		}
		if dark, light := show(true), show(false); dark[1] > 0.9*light[1] {
			t.Errorf("behind the ridge a %s light shows %v, and %v when the ground casts nothing", lamp.Kind, dark, light)
		}
	}
}

func TestTerrainFollowsItsRecord(t *testing.T) {
	rig := newTemporalRig(t, 48, Config{})
	ground := waves()
	before := rig.frame(terrainScene(ground))
	model := rig.renderer.terrain.model

	moved := *ground
	moved.MinX, moved.MinZ, moved.BaseY = ground.MinX+512, ground.MinZ-256, ground.BaseY+64
	b := terrainScene(&moved)
	b.Camera.X, b.Camera.Z, b.Camera.Y = b.Camera.X+512, b.Camera.Z-256, b.Camera.Y+64
	if rig.frame(b); rig.renderer.terrain.model != model {
		t.Error("ground that only moves gets a new model")
	}

	taller := *ground
	taller.Heights = slices.Clone(ground.Heights)
	for i := 1; i < len(taller.Heights); i += 2 {
		taller.Heights[i] /= 2
	}
	after := rig.frame(terrainScene(&taller))
	if rig.renderer.terrain.model == model || slices.Equal(before.Pix, after.Pix) {
		t.Error("new heights change nothing")
	}
	fresh := newTemporalRig(t, 48, Config{}).frame(terrainScene(&taller))
	if !slices.Equal(after.Pix, fresh.Pix) {
		t.Error("ground with new heights differs from the same ground in a new renderer")
	}

	empty := rig.frame(terrainScene(nil))
	if c := empty.RGBAAt(24, 40); c.R < 200 || c.G > 60 {
		t.Errorf("removed ground still shows %v", c)
	}
	if again := rig.frame(terrainScene(ground)); !slices.Equal(again.Pix, before.Pix) {
		t.Error("ground that comes back looks different")
	}
}

func TestUnusableTerrainIsReported(t *testing.T) {
	rig := newTemporalRig(t, 16, Config{})
	reported := func(b engine.RenderBundle, words string) bool {
		rig.frame(b)
		return slices.ContainsFunc(rig.renderer.Stats().Unsupported, func(d engine.RenderDiagnostic) bool { return strings.Contains(d.Message, words) })
	}
	short, small := waves(), waves()
	short.Heights = short.Heights[:100]
	small.Levels = 2
	for _, ground := range []*engine.RenderTerrain{{}, short, small} {
		if !reported(terrainScene(ground), "cannot draw this ground") || rig.renderer.terrain.source != nil {
			t.Errorf("ground of %d bytes in %d levels is not reported", len(ground.Heights), ground.Levels)
		}
	}
	if reported(terrainScene(waves()), "ground") {
		t.Error("good ground is reported")
	}
	painted := flatGround()
	painted.Layers = []engine.RenderTerrainLayer{{Color: "#00ff00", Albedo: "missing.png"}}
	if !reported(fromAbove(painted), "could not read this texture") {
		t.Error("a missing texture is not reported")
	}
	if c := meanColor(rig.frame(fromAbove(painted)), 6, 6, 10, 10); c[1] < 90 || c[0] > 60 {
		t.Errorf("a layer without its texture shows %v, not its color", c)
	}
}

func TestFirstFrameShowsTerrain(t *testing.T) {
	d := &backgroundDevice{fakeDevice: newFakeDevice()}
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	defer d.finish() // Destroy waits for it
	draw := func(ground *engine.RenderTerrain) int {
		t.Helper()
		if err := r.Frame(terrainScene(ground), 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		return r.terrain.drawn[1]
	}
	if draw(waves()) == 0 || len(d.work) != 0 {
		t.Error("the first frame does not wait for the ground")
	}
}

// Ground that appears late is left out until its shader is built beside the frames.
func TestLaterTerrainAppearsWhenItIsReady(t *testing.T) {
	d := &backgroundDevice{fakeDevice: newFakeDevice()}
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	defer d.finish() // Destroy waits for it
	draw := func(ground *engine.RenderTerrain) int {
		t.Helper()
		if err := r.Frame(terrainScene(ground), 16, 16, 0); err != nil {
			t.Fatal(err)
		}
		return r.terrain.drawn[1]
	}
	draw(nil)
	if n := draw(waves()); n != 0 || len(d.work) != 1 || !r.Stats().ShadersPending {
		t.Fatalf("%d patches are drawn with %d batches of shaders", n, len(d.work))
	}
	d.finish()
	if draw(waves()) == 0 || r.Stats().ShadersPending {
		t.Error("the ground never appears")
	}
}

func TestTerrainGivesBackItsMemory(t *testing.T) {
	device, surface := headless.New(32, 32)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Frame(terrainScene(waves()), 32, 32, 0); err != nil {
		t.Fatal(err)
	}
	r.Destroy()
	if r.terrain.heights != nil || r.terrain.model != nil || r.terrain.main.pipeline != nil {
		t.Error("the ground outlives its renderer")
	}
}

// BenchmarkFrameNullTerrain moves the camera, so every frame selects new patches.
func BenchmarkFrameNullTerrain(b *testing.B) {
	r, err := New(Config{Device: newNullDevice(), Surface: fakeSurface{}})
	if err != nil {
		b.Fatal(err)
	}
	defer r.Destroy()
	scene := terrainScene(waves())
	scene.Environment.World.Terrain.CastShadow, scene.Lights[0].CastShadow = true, true
	for i := 0; b.Loop(); i++ {
		scene.Camera.X = float64(i % 50)
		if err := r.Frame(scene, 1280, 720, 0); err != nil {
			b.Fatal(err)
		}
	}
}
