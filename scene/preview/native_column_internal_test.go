package preview

import (
	"bytes"
	"image"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/bundle/ktx2"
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
		gap: func(ir *scene.SceneIR) { ir.Environment.ClusteredLighting = true }, report: "clusteredLighting"},
	capability.FeatureEnvironmentProbes: {
		gap: func(ir *scene.SceneIR) { ir.Environment.Probes = []scene.EnvironmentProbe{{ID: "room"}} }, report: "probes"},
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
		gap: func(ir *scene.SceneIR) { ir.Environment.Ocean = &scene.Ocean{} }, report: "ocean"},
	capability.FeatureSkyEnvironment: {works: func(t *testing.T) {
		ir := probeScene()
		ir.Environment.IBL = bakedGreen(t)
		skyWorks(t, ir, scene.Sky{Mode: " Environment "}, scene.Sky{Mode: "environment", Intensity: 0.5})
	}},
	capability.FeatureSkyPhysical: {
		gap: func(ir *scene.SceneIR) {
			ir.Environment.Sky = &scene.Sky{Mode: "physical", Clouds: &scene.SkyClouds{Coverage: 1}, NeuralIBL: "/sky.mll"}
		},
		report: "sky.clouds",
		works: func(t *testing.T) {
			skyWorks(t, probeScene(), scene.Sky{Mode: "Physical"}, scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, 1, 0)},
				scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, 1, 0), HorizonTint: "#ff0000", HorizonTintStrength: 1},
				scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, -1, 0)}, scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0, -1, 0), Night: &scene.SkyNight{}})
		}},
	capability.FeatureSkyGradient: {works: func(t *testing.T) {
		skyWorks(t, probeScene(), scene.Sky{TopColor: "#0000ff"}, scene.Sky{Mode: "gradient", HorizonColor: "#0000ff"}, scene.Sky{Mode: "gradient", BottomColor: "#0000ff"})
	}},
	capability.FeatureRectAreaLight: {works: func(t *testing.T) { panelWorks(t, scene.StandardMaterial{Color: "#ffffff", Roughness: 1}) }},
	capability.FeatureRectAreaSpecular: {works: func(t *testing.T) {
		panelWorks(t, scene.StandardMaterial{Color: "#ffffff", Metalness: 1, Roughness: 0.2})
	}},
	capability.FeatureTemporalUpscale: {gap: addPost(scene.TAAIR{Upscale: true}), report: "post_effect_unsupported"},
	capability.FeatureMipStreaming:    {gap: customObject, report: "custom_material_fallback"},
	capability.FeatureLineDashed: {
		gap: func(ir *scene.SceneIR) {
			dashed := true
			ir.Objects = append(ir.Objects, scene.ObjectIR{ID: "path", Kind: "lines", LineDash: &dashed, LineSegments: [][2]int{{0, 1}}})
		}, report: "unsupported_geometry"},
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
		gap: func(ir *scene.SceneIR) { ir.Objects[0].TransmissionMap = "/glass.png" }, report: "transmissionMap",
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
		gap: func(ir *scene.SceneIR) {
			// Only the joint scale is a gap. The model itself stands far behind the camera.
			ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "hero", Z: 1000}, Src: docsModels + "wind-frond.glb", JointScales: map[string]float64{"root": 2}}}
		}, report: "jointScales",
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
	"decals":                       {{gap: addPost(scene.DecalsIR{}), report: "post_effect_unsupported"}},
	"deformable bodies": {{gap: func(ir *scene.SceneIR) { ir.Deformables = []scene.DeformableIR{{ID: "flag"}} },
		report: "unsupported_deformable"}},
	"glTF model parts": {
		{gap: func(ir *scene.SceneIR) {
			ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "cloud"}, Src: writeModel(func(doc *gltfedit.Document) {
				mode := 0
				doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{Attributes: map[string]int{"POSITION": addVec3(doc, 0, 0, 1)}, Mode: &mode}}}}
			})}}
		}, report: "model_partial"},
		{gap: func(ir *scene.SceneIR) {
			ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "packed"}, Src: writeModel(func(doc *gltfedit.Document) {
				doc.DeclareRequiredExtension("KHR_draco_mesh_compression")
			})}}
		}, report: "KHR_draco_mesh_compression"},
		{gap: func(ir *scene.SceneIR) {
			ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "hand", Z: 1000}, Src: docsModels + "wind-frond.glb",
				Attachments: []scene.AttachmentIR{{}}}}
		}, report: "attachments"},
	},
	"mesh geometry behind a URL": {{gap: func(ir *scene.SceneIR) {
		ir.Objects = append(ir.Objects, scene.ObjectIR{ID: "ring", Kind: "gltf-mesh", VerticesURL: "/geometry/ab.json"})
	}, report: "unsupported_geometry"}},
	"per-instance attributes": {{gap: func(ir *scene.SceneIR) {
		ir.InstancedMeshes[0].Attributes = map[string][]float64{"heat": {1}}
	}, report: "attributes"}},
	"point clouds": {{gap: func(ir *scene.SceneIR) {
		ir.Points = []scene.PointsIR{{ID: "stars", Count: 1, Size: 9, Positions: []float64{0, 0, 1}}}
	}, report: "unsupported_points"}},
	"ribbons":                  {{gap: func(ir *scene.SceneIR) { ir.Ribbons = []scene.RibbonIR{{ID: "trail"}} }, report: "unsupported_ribbon"}},
	"screen-space reflections": {{gap: addPost(scene.SSRIR{}), report: "post_effect_unsupported"}},
	"splats":                   {{gap: func(ir *scene.SceneIR) { ir.Splats = []scene.SplatIR{{ID: "scan"}} }, report: "unsupported_splat"}},
	"sprites, labels and HTML surfaces": {
		{gap: func(ir *scene.SceneIR) { ir.Sprites = []scene.SpriteIR{{ID: "flag"}} }, report: "unsupported_sprite"},
		{gap: func(ir *scene.SceneIR) { ir.Labels = []scene.LabelIR{{ID: "name", Text: "Name"}} }, report: "unsupported_label"},
		{gap: func(ir *scene.SceneIR) { ir.HTML = []scene.HTMLIR{{ID: "panel"}} }, report: "unsupported_html"},
	},
	"temporal anti-aliasing": {{gap: addPost(scene.TAAIR{}), report: "post_effect_unsupported"}},
	"terrain":                {{gap: func(ir *scene.SceneIR) { ir.Environment.Terrain = &scene.TerrainIR{} }, report: "terrain"}},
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
