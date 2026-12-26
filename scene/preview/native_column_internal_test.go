package preview

import (
	"bytes"
	"fmt"
	"image"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/assetpipe/ktx2"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu/headless"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/capability"
)

// columnCase proves one row of the native column in docs/scene3d-renderers.md.
type columnCase struct {
	// gap adds the part that the native renderer does not draw. The frame must
	// not change.
	gap func(*scene.SceneIR)
	// props sets a page-level gap instead.
	props func(*scene.Props)
	// report is text that one diagnostic must hold, in its code or message.
	report string
	// works proves the part that the native renderer does draw.
	works func(*testing.T)
}

// panelWorks lights a wall with a rectangular light and checks that its size
// counts.
func panelWorks(t *testing.T, material scene.StandardMaterial) {
	t.Helper()
	brightness := func(width float64) (sum int) {
		result := renderProbe(t, scene.Props{Graph: scene.NewGraph(
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 6, Height: 6, Depth: 0.2}, Material: material},
			scene.RectAreaLight{ID: "panel", Position: scene.Vec3(0, 0, 3), Direction: scene.Vec3(0, 0, -1), Width: width, Height: 2},
		)}.SceneIR())
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("diagnostics: %+v", result.Bundle.Diagnostics)
		}
		for _, v := range result.Image.Pix {
			sum += int(v)
		}
		return sum
	}
	if small, large := brightness(0.5), brightness(3); large <= small {
		t.Errorf("a wide panel gives %d and a narrow one %d", large, small)
	}
}

// skyWorks draws the skies in turn. Each picture must differ from the one before.
func skyWorks(t *testing.T, ir scene.SceneIR, skies ...scene.Sky) {
	t.Helper()
	before := renderProbe(t, ir)
	for _, sky := range skies {
		ir.Environment.Sky = &sky
		after := renderProbe(t, ir)
		if same(before, after) {
			t.Errorf("%+v changes no pixel", sky)
		}
		for _, d := range after.Bundle.Diagnostics {
			if strings.HasSuffix(d.Code, "_fields_ignored") {
				t.Errorf("%+v is reported: %s", sky, d.Message)
			}
		}
		before = after
	}
}

func addPost(effect scene.PostEffectIR) func(*scene.SceneIR) {
	return func(ir *scene.SceneIR) { ir.PostEffects = []scene.PostEffectIR{effect} }
}

func customObject(ir *scene.SceneIR) {
	ir.Objects[0].CustomFragmentWGSL = "fn authored() {}"
	ir.Objects[0].ShaderLayout = map[string]any{"surfaceTextures": map[string]any{
		"base": map[string]any{"previewURI": "/small.ktx2", "refinementURI": "/large.ktx2"}}}
}

var nativeColumn = map[capability.Feature]columnCase{
	capability.FeatureClusteredLighting: {
		works: func(t *testing.T) {
			ir := probeScene()
			for i := range 20 {
				ir.Lights = append(ir.Lights, scene.LightIR{ID: fmt.Sprint("lamp-", i), Kind: "point", Color: "#ffb060", Intensity: 1, Range: 2, Decay: 2, X: float64(i%5) - 2, Y: float64(i/5) - 2, Z: 1.2})
			}
			before := renderProbe(t, ir)
			ir.Environment.ClusteredLighting = true
			after := renderProbe(t, ir)
			if !same(before, after) {
				t.Error("light clusters change the picture")
			}
			if !worldIn(after.Bundle).ClusteredLighting || len(after.Bundle.Diagnostics) != 0 {
				t.Errorf("light clusters do not reach the renderer: %+v", after.Bundle.Diagnostics)
			}
		}},
	capability.FeatureEnvironmentProbes: {
		gap: func(ir *scene.SceneIR) { ir.Environment.Probes = []scene.EnvironmentProbe{{ID: "room"}} }, report: "environment_probe_ignored",
		works: func(t *testing.T) {
			ir := probeScene()
			ir.Environment.Probes = []scene.EnvironmentProbe{greenRoom(t)}
			after := renderProbe(t, ir)
			if same(after, renderProbe(t, probeScene())) {
				t.Error("a probe changes no pixel")
			}
			if len(after.Bundle.Diagnostics) != 0 {
				t.Errorf("a probe is reported: %+v", after.Bundle.Diagnostics)
			}
		}},
	capability.FeatureElioVFX: {
		gap: func(ir *scene.SceneIR) { ir.Environment.ElioVFX = &scene.ElioVFXConfig{Enabled: true} }, report: "elioVFX"},
	capability.FeatureVirtualShadowMaps: {
		gap: func(ir *scene.SceneIR) { ir.Environment.VSM = &scene.VSMConfig{Enabled: true} }, report: "vsm"},
	capability.FeatureGlobalIllumination: {
		gap: func(ir *scene.SceneIR) { ir.Environment.GI = &scene.GIConfig{Enabled: true} }, report: "gi"},
	capability.FeatureGPUBVH: {
		gap: func(ir *scene.SceneIR) { ir.Environment.GPUBVH = &scene.GPUBVHConfig{Enabled: true} }, report: "gpuBVH"},
	capability.FeaturePathTracing: {
		gap: func(ir *scene.SceneIR) { ir.Environment.PathTracer = &scene.PathTracerConfig{Enabled: true} }, report: "pathTracer"},
	capability.FeatureIBL: {
		works: func(t *testing.T) {
			baked, harmonics := probeScene(), probeScene()
			baked.Environment.IBL = bakedGreen(t)
			harmonics.Environment.IBL.SphericalHarmonics = [][3]float64{8: {}, 0: {0, 3, 0}}
			for name, ir := range map[string]scene.SceneIR{"baked image light": baked, "harmonics alone": harmonics} {
				if same(renderProbe(t, ir), renderProbe(t, probeScene())) {
					t.Errorf("%s changes no pixel", name)
				}
			}
		}},
	capability.FeatureOcean: {
		gap: func(ir *scene.SceneIR) {
			ir.Environment.Ocean = &scene.Ocean{Masks: []string{"hull"}}
		},
		report: "ocean.masks",
		works: func(t *testing.T) {
			ir := probeScene()
			ir.Environment.Ocean = &scene.Ocean{Level: -0.4}
			if same(renderProbe(t, ir), renderProbe(t, probeScene())) {
				t.Error("an ocean changes no pixel")
			}
			heights, err := scene.HeightmapFromFunc(9, 9, func(u, v float64) float64 { return u })
			if err != nil {
				t.Fatal(err)
			}
			baked, err := scene.BakeShoreline(&scene.Terrain{Width: 10, HeightScale: 4, Position: scene.Vector3{Y: -2.4}, Heightmap: heights}, -0.4, scene.OceanShoreline{})
			if err != nil {
				t.Fatal(err)
			}
			shore := probeScene()
			shore.Environment.Ocean = &scene.Ocean{Level: -0.4, Bathymetry: baked}
			if same(renderProbe(t, shore), renderProbe(t, ir)) {
				t.Error("a shore changes no pixel")
			}
			windy := probeScene()
			windy.Environment.Ocean = &scene.Ocean{Level: -0.4, Spectrum: &scene.OceanSpectrum{WindSpeed: 15}}
			if same(renderProbe(t, windy), renderProbe(t, ir)) {
				t.Error("a spectrum changes no pixel")
			}
			// The water reflects what is drawn before it, so not the glass of the probe scene.
			wall, mirror := probeScene(), probeScene()
			wall.Objects = []scene.ObjectIR{{ID: "wall", Kind: "box", Width: 2, Height: 2, Depth: 0.2, Color: "#ff0000"}}
			wall.Environment.Ocean = &scene.Ocean{Level: -0.4}
			mirror.Objects = wall.Objects
			mirror.Environment.Ocean = &scene.Ocean{Level: -0.4, Reflections: &scene.OceanReflections{Mode: "ssr"}}
			if same(renderProbe(t, mirror), renderProbe(t, wall)) {
				t.Error("reflections change no pixel")
			}
			below := probeScene()
			below.Objects = wall.Objects
			below.Environment.Ocean = &scene.Ocean{Level: -0.4, Reflections: &scene.OceanReflections{Mode: "planar"}}
			if same(renderProbe(t, below), renderProbe(t, wall)) {
				t.Error("planar reflections change no pixel")
			}
			hidden := below
			hidden.Objects = []scene.ObjectIR{wall.Objects[0]}
			hidden.Objects[0].PlanarReflection = scene.Bool(false)
			if !same(renderProbe(t, hidden), renderProbe(t, wall)) {
				t.Error("the water shows a mesh with PlanarReflection false")
			}
			for _, mode := range []string{"ssr", "planar", "ssr+planar"} {
				ocean := scene.Ocean{Reflections: &scene.OceanReflections{Mode: mode}}
				if got, found := environmentDiagnostic(scene.EnvironmentIR{Ocean: &ocean}); found {
					t.Errorf("reflections %q are reported as %q", mode, got.Message)
				}
			}
		}},
	capability.FeatureSkyEnvironment: {works: func(t *testing.T) {
		ir := probeScene()
		ir.Environment.IBL = bakedGreen(t)
		skyWorks(t, ir, scene.Sky{Mode: " Environment "}, scene.Sky{Mode: "environment", Intensity: 0.5})
	}},
	capability.FeatureSkyPhysical: {
		gap: func(ir *scene.SceneIR) {
			ir.Environment.Sky = &scene.Sky{Mode: "physical", NeuralIBL: "/sky.mll"}
		},
		report: "sky.neuralIBL",
		works: func(t *testing.T) {
			skyWorks(t, probeScene(), scene.Sky{Mode: "Physical"}, scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, 1, 0)},
				scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, 1, 0), HorizonTint: "#ff0000", HorizonTintStrength: 1},
				scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, -1, 0)}, scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, -1, 0), Night: &scene.SkyNight{}},
				scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, 1, 0), Clouds: &scene.SkyClouds{Coverage: 0.6}})
		}},
	capability.FeatureSkyGradient: {works: func(t *testing.T) {
		skyWorks(t, probeScene(), scene.Sky{TopColor: "#0000ff"}, scene.Sky{Mode: "gradient", HorizonColor: "#0000ff"}, scene.Sky{Mode: "gradient", BottomColor: "#0000ff"})
	}},
	capability.FeatureRectAreaLight: {works: func(t *testing.T) { panelWorks(t, scene.StandardMaterial{Color: "#ffffff", Roughness: 1}) }},
	capability.FeatureRectAreaSpecular: {works: func(t *testing.T) {
		panelWorks(t, scene.StandardMaterial{Color: "#ffffff", Metalness: 1, Roughness: 0.2})
	}},
	capability.FeatureTemporalUpscale: {gap: addPost(scene.TAAIR{Upscale: true}), report: "taa.upscale"},
	capability.FeatureMipStreaming:    {gap: customObject, report: "custom_material_fallback"},
	capability.FeatureLineDashed: {
		works: func(t *testing.T) {
			dashed := true
			ir := lineScene(acrossLine())
			solid := renderLines(t, ir)
			ir.Objects[0].LineDash = &dashed
			if bytes.Equal(solid.Image.Pix, renderLines(t, ir).Image.Pix) {
				t.Error("a dashed line draws like a solid one")
			}
		}},
	capability.FeatureLightProbeSH: {works: func(t *testing.T) {
		probe := func(coefficients ...scene.Vector3) *Result {
			ir := probeScene()
			ir.Lights = []scene.LightIR{{ID: "probe", Kind: "light-probe", Color: "#ffffff", Intensity: 0.5, Coefficients: coefficients}}
			result := renderProbe(t, ir)
			for _, d := range result.Bundle.Diagnostics {
				if d.Target == "probe" || strings.Contains(d.Message, "coefficients") {
					t.Errorf("the probe is reported: %+v", d)
				}
			}
			return result
		}
		// The third coefficient is light from +Z.
		flat, lit, turned := probe(), probe(scene.Vec3(1, 1, 1)), probe(scene.Vec3(1, 1, 1), scene.Vector3{}, scene.Vec3(1, 0, 0))
		if same(flat, lit) || same(lit, turned) {
			t.Error("the coefficients change no pixel")
		}
	}},
	capability.FeatureTransmission: {
		works: func(t *testing.T) {
			ir := probeScene()
			ir.Objects[0].Transmission = 1
			if same(renderProbe(t, ir), renderProbe(t, probeScene())) {
				t.Error("transmission changes no pixel")
			}
		}},
	capability.FeatureGPUCull: {
		gap: func(ir *scene.SceneIR) { ir.InstancedMeshes[0].CullKernelWGSL = "fn authored() {}" }, report: "cullKernelWGSL",
		works: func(t *testing.T) {
			ir := probeScene()
			ir.InstancedMeshes[0].Count = 2
			ir.InstancedMeshes[0].Transforms = append(ir.InstancedMeshes[0].Transforms, trsMatrix(500, 0, 0, 0, 0, 0, 1, 1, 1)...)
			if !same(renderProbe(t, ir), renderProbe(t, probeScene())) {
				t.Error("an instance outside the view changes the frame")
			}
		}},
	capability.FeatureManyLights: {works: func(t *testing.T) {
		ir := probeScene()
		for range 63 {
			ir.Lights = append(ir.Lights, scene.LightIR{Kind: "point", Color: "#ffffff", Intensity: 0.02, Z: 3})
		}
		before := renderProbe(t, ir)
		ir.Lights = append(ir.Lights, scene.LightIR{Kind: "point", Color: "#ff0000", Intensity: 5, Z: 3})
		after := renderProbe(t, ir)
		if same(before, after) {
			t.Error("the light after the first 64 adds nothing")
		}
		if len(after.Bundle.Diagnostics) != 0 {
			t.Errorf("a supported feature is reported: %+v", after.Bundle.Diagnostics)
		}
	}},
	capability.FeatureGPUPicking: {works: func(t *testing.T) {
		frame := BundleIR(probeScene(), Options{Camera: &scene.PerspectiveCamera{Position: scene.Vec3(-0.9, 0, 4)}})
		picked := make(chan string, 1)
		renderFrames(t, frame, 1, func(r *bundle.Renderer) {
			r.QueuePickResult(32, 24, func(result bundle.PickResult) { picked <- result.ObjectID })
		})
		select {
		case id := <-picked:
			if id != "object" {
				t.Errorf("picked %q, want the object in the middle", id)
			}
		case <-time.After(5 * time.Second):
			t.Error("the pick gave no answer")
		}
	}},
	capability.FeatureComputeParts: {
		gap: func(ir *scene.SceneIR) { ir.ComputeParticles = []scene.ComputeParticlesIR{sparks()} }, report: "unsupported_compute-particles",
		works: func(t *testing.T) {
			ir := probeScene()
			empty := renderFrames(t, BundleIR(ir, Options{}), 4, nil)
			ir.ComputeParticles = []scene.ComputeParticlesIR{sparks()}
			if bytes.Equal(renderFrames(t, BundleIR(ir, Options{}), 4, nil).Pix, empty.Pix) {
				t.Error("four frames draw no particle")
			}
		}},
	capability.FeatureEnvironmentMap: {
		report: "scene.native.texture_placeholder",
		gap:    func(ir *scene.SceneIR) { ir.Environment.EnvMap = "/studio.webp" },
		works: func(t *testing.T) {
			ir := probeScene()
			ir.Environment.EnvMap, ir.Environment.EnvIntensity = "/studio.ktx2", 2
			frame := BundleIR(ir, Options{})
			cube := func(red byte) *image.RGBA {
				return renderFrames(t, frame, 1, func(r *bundle.Renderer) {
					if err := r.RegisterKTX2Texture("/studio.ktx2", solidCube(t, red)); err != nil {
						t.Fatal(err)
					}
				})
			}
			if bytes.Equal(cube(0).Pix, cube(255).Pix) {
				t.Error("the pixels of a registered cube do not light the scene")
			}
		}},
	capability.FeatureSkinning: {
		works: func(t *testing.T) {
			frame := BundleIR(scene.SceneIR{Objects: []scene.ObjectIR{{ID: "box", Kind: "box", Width: 1, Height: 1, Depth: 1}}}, Options{})
			mesh := &frame.InstancedMeshes[0]
			mesh.SkinID, mesh.JointIndices, mesh.Weights = "bones", make([]uint32, 36*4), make([]float64, 36*4)
			for i := range 36 {
				mesh.Weights[i*4] = 1
			}
			pose := func(shift float32) *image.RGBA {
				return renderFrames(t, frame, 1, func(r *bundle.Renderer) {
					palette, err := r.CreateBonePalette(1)
					if err != nil {
						t.Fatal(err)
					}
					if err := r.UploadBonePalette(palette, []float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, shift, 0, 0, 1}); err != nil {
						t.Fatal(err)
					}
					if err := r.RegisterBonePalette("bones", palette); err != nil {
						t.Fatal(err)
					}
				})
			}
			if bytes.Equal(pose(0).Pix, pose(1).Pix) {
				t.Error("moving a bone does not move the mesh")
			}
		}},
	capability.FeatureWaterSim: {
		gap: func(ir *scene.SceneIR) { ir.WaterSystems[0].Damping = 0.5 }, report: "damping",
		works: func(t *testing.T) {
			ir := probeScene()
			ir.WaterSystems = []scene.WaterSystemIR{{ID: "pool"}}
			if same(renderProbe(t, ir), renderProbe(t, probeScene())) {
				t.Error("a water system draws nothing")
			}
		}},
	capability.FeatureWaterObjectTexturePass: {
		gap: func(ir *scene.SceneIR) { ir.WaterSystems[0].ObjectTextureResolution = 256 }, report: "objectTextureResolution"},
	capability.FeatureWaterObjectMeshShadowPass: {
		gap: func(ir *scene.SceneIR) { ir.WaterSystems[0].ObjectKind = "duck" }, report: "objectKind"},
}

// nativeGaps proves the rows for features that capability.Matrix does not list.
var nativeGaps = map[string][]columnCase{
	"custom materials and shaders": {{gap: customObject, report: "custom_material_fallback"}},
	"decal pools by name":          {{gap: addPost(scene.DecalsIR{Pools: []string{"impacts"}}), report: "decal_pools_unread"}},
	"deformable bodies": {{gap: func(ir *scene.SceneIR) { ir.Deformables = []scene.DeformableIR{{ID: "flag"}} },
		report: "unsupported_deformable"}},
	"glTF model parts": {
		{gap: func(ir *scene.SceneIR) {
			ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "packed"}, Src: writeModel(func(doc *gltfedit.Document) {
				doc.DeclareRequiredExtension("KHR_draco_mesh_compression")
			})}}
		}, report: "KHR_draco_mesh_compression"},
	},
	"hair strands": {{gap: func(ir *scene.SceneIR) {
		ir.Environment.HairSSS = &scene.HairSSSConfig{Enabled: true, HairMarschner: true, Strands: []scene.HairStrand{{Points: []scene.Vector3{{}, {Y: 1}}}}}
	}, report: "hairSSS.strands"}},
	"mesh geometry behind a URL": {{gap: func(ir *scene.SceneIR) {
		ir.Objects = append(ir.Objects, scene.ObjectIR{ID: "ring", Kind: "gltf-mesh", VerticesURL: "/geometry/ab.json"})
	}, report: "unsupported_geometry"}},
	"per-instance attributes": {{gap: func(ir *scene.SceneIR) {
		ir.InstancedMeshes[0].Attributes = map[string][]float64{"heat": {1}}
	}, report: "attributes"}},
	"ribbons":       {{gap: func(ir *scene.SceneIR) { ir.Ribbons = []scene.RibbonIR{{ID: "trail"}} }, report: "unsupported_ribbon"}},
	"splats":        {{gap: func(ir *scene.SceneIR) { ir.Splats = []scene.SplatIR{{ID: "scan"}} }, report: "unsupported_splat"}},
	"HTML surfaces": {{gap: func(ir *scene.SceneIR) { ir.HTML = []scene.HTMLIR{{ID: "panel"}} }, report: "unsupported_html"}},
}

func same(a, b *Result) bool { return bytes.Equal(a.Image.Pix, b.Image.Pix) }

func sparks() scene.ComputeParticlesIR {
	particles := scene.ComputeParticlesIR{ID: "sparks", Count: 8}
	particles.Emitter.Kind, particles.Emitter.Radius, particles.Emitter.Lifetime = "point", 0.5, 0.1
	particles.Emitter.Z = 3
	particles.Material.Color, particles.Material.ColorEnd = "#00ff88", "#00ff88"
	particles.Material.Size, particles.Material.SizeEnd = 3, 3
	particles.Material.Opacity, particles.Material.OpacityEnd = 1, 1
	return particles
}

// renderFrames draws one bundle several times with one renderer, as a program
// with a window does.
func renderFrames(t *testing.T, frame engine.RenderBundle, count int, prepare func(*bundle.Renderer)) *image.RGBA {
	t.Helper()
	device, surface := headless.New(64, 48)
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	if prepare != nil {
		prepare(renderer)
	}
	for i := range count {
		if err := renderer.Frame(frame, 64, 48, float64(i)/60); err != nil {
			t.Fatal(err)
		}
	}
	return cloneRGBA(device.Framebuffer())
}

func solidCube(t *testing.T, red byte) []byte {
	t.Helper()
	level := make([]byte, 0, 6*4)
	for range 6 {
		level = append(level, red, 40, 40, 255)
	}
	data, err := ktx2.Encode(&ktx2.Image{
		Format: ktx2.VkFormatR8G8B8A8Unorm, Width: 1, Height: 1, Faces: 6, Levels: []ktx2.Level{{Bytes: level}},
	}, ktx2.EncodeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// checkGap renders a scene with and without a gap. The two frames must match,
// and only the second may report the gap.
func checkGap(t *testing.T, tc columnCase, base func() scene.SceneIR, placeholder bool) {
	t.Helper()
	if tc.props != nil {
		props := scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})}
		options := Options{Width: 40, Height: 30}
		before, err := Render(props, options)
		if err != nil {
			t.Fatal(err)
		}
		tc.props(&props)
		after, err := Render(props, options)
		if err != nil {
			t.Fatal(err)
		}
		compareGap(t, before, after, tc.report, false)
		return
	}
	ir := base()
	before := renderProbe(t, ir)
	tc.gap(&ir)
	compareGap(t, before, renderProbe(t, ir), tc.report, placeholder)
}

func compareGap(t *testing.T, before, after *Result, report string, placeholder bool) {
	t.Helper()
	if !placeholder && !same(before, after) {
		t.Errorf("%s changes the frame, so the native renderer draws it; update scene/capability/native.go", report)
	}
	named := func(result *Result) bool {
		for _, d := range result.Bundle.Diagnostics {
			if strings.Contains(d.Code+" "+d.Message, report) {
				return true
			}
		}
		return false
	}
	if named(before) {
		t.Errorf("%s is reported for a scene without it", report)
	}
	if !named(after) {
		t.Errorf("%s is not reported: %+v", report, after.Bundle.Diagnostics)
	}
}

// TestNativeColumnMatchesTheRenderer renders each row of the native column.
//
// A supported row must work and report nothing. An unsupported row must change
// no pixel and report itself. A partial row must do both, one for each part.
func TestNativeColumnMatchesTheRenderer(t *testing.T) {
	for feature, note := range capability.Native {
		t.Run(string(feature), func(t *testing.T) {
			t.Parallel()
			tc, ok := nativeColumn[feature]
			if !ok {
				t.Fatal("no case proves this row")
			}
			hasGap, works := tc.gap != nil, tc.works != nil
			wantGap := note.Level != capability.NativeSupported
			wantWorks := note.Level != capability.NativeUnsupported
			if hasGap != wantGap || works != wantWorks {
				t.Fatalf("the row says %s, but its case has gap=%t works=%t", note.Level, hasGap, works)
			}
			base := probeScene
			if feature == capability.FeatureSkyPhysical {
				base = func() scene.SceneIR {
					ir := probeScene()
					ir.Environment.Sky = &scene.Sky{Mode: "physical"}
					return ir
				}
			}
			if feature == capability.FeatureOcean {
				base = func() scene.SceneIR {
					ir := probeScene()
					ir.Environment.Ocean = &scene.Ocean{}
					return ir
				}
			}
			if strings.HasPrefix(string(feature), "water-") {
				base = func() scene.SceneIR {
					ir := probeScene()
					ir.WaterSystems = []scene.WaterSystemIR{{ID: "pool"}}
					return ir
				}
			}
			if hasGap {
				// A missing environment map is drawn as made-up colors.
				checkGap(t, tc, base, feature == capability.FeatureEnvironmentMap)
			}
			if works {
				tc.works(t)
			}
		})
	}
	for name := range capability.NativeGaps {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if len(nativeGaps[name]) == 0 {
				t.Fatal("no case proves this row")
			}
			for _, tc := range nativeGaps[name] {
				checkGap(t, tc, probeScene, false)
			}
		})
	}
	if len(nativeColumn) != len(capability.Native) || len(nativeGaps) != len(capability.NativeGaps) {
		t.Error("a case has no row in scene/capability/native.go")
	}
}
