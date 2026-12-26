package native

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/naga"
	"github.com/gogpu/naga/backend"
	"github.com/gogpu/naga/hlsl"
	"github.com/gogpu/naga/ir"
	"github.com/gogpu/naga/valid"
	"github.com/gogpu/naga/wgsl"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// softwareDevice opens the CPU backend, which needs no graphics driver.
func softwareDevice(t *testing.T, width, height int) *Device {
	t.Helper()
	device, err := Open(HeadlessTarget(), Options{Backend: BackendSoftware})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(device.Destroy)
	if err := device.Resize(width, height); err != nil {
		t.Fatal(err)
	}
	return device
}

// WebGPU's automatic layout holds only what the entry point uses. A layout
// with every declared resource rejects the bind groups that render/bundle
// makes for a module with two entry points.
func TestLayoutHoldsOnlyWhatTheEntryPointUses(t *testing.T) {
	const source = `
@group(0) @binding(0) var<uniform> scale : vec4f;
@group(0) @binding(1) var<storage, read> source : array<f32>;
@group(0) @binding(2) var<storage, read_write> result : array<f32>;
@group(0) @binding(3) var<storage, read_write> other : array<f32>;

fn scaled(i : u32) -> f32 { return source[i] * scale.x; }

@compute @workgroup_size(1) fn first(@builtin(global_invocation_id) id : vec3u) {
	result[id.x] = scaled(id.x);
}
@compute @workgroup_size(1) fn second(@builtin(global_invocation_id) id : vec3u) {
	other[id.x] = scale.y;
}
`
	device := softwareDevice(t, 4, 4)
	module, err := device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: source, Label: "two entries"})
	if err != nil {
		t.Fatal(err)
	}
	defer module.Destroy()
	for entry, want := range map[string][]uint32{"first": {0, 1, 2}, "second": {0, 3}} {
		groups, err := layoutEntries(shaderStage{module.(*shader), entry, ir.StageCompute, gputypes.ShaderStageCompute})
		if err != nil {
			t.Fatal(err)
		}
		if len(groups) != 1 {
			t.Fatalf("%s: %d bind groups, want 1", entry, len(groups))
		}
		if got := slices.Sorted(maps.Keys(groups[0])); !slices.Equal(got, want) {
			t.Errorf("%s: bindings %v, want %v", entry, got, want)
		}
	}
	if _, err := layoutEntries(shaderStage{module.(*shader), "missing", ir.StageCompute, gputypes.ShaderStageCompute}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Errorf("missing entry: error %v, want ErrInvalidDesc", err)
	}
}

// The kernels of the spectral ocean write textures.
func TestLayoutHasTexturesThatAKernelWrites(t *testing.T) {
	const source = `
@group(0) @binding(0) var waves : texture_storage_2d<FORMAT, write>;
@compute @workgroup_size(1) fn fill(@builtin(global_invocation_id) id : vec3u) {
	textureStore(waves, id.xy, vec4f(1.0));
}
`
	device := softwareDevice(t, 4, 4)
	layout := func(format string) (gputypes.BindGroupLayoutEntry, error) {
		module, err := device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: strings.Replace(source, "FORMAT", format, 1), Label: format})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(module.Destroy)
		groups, err := layoutEntries(shaderStage{module.(*shader), "fill", ir.StageCompute, gputypes.ShaderStageCompute})
		if err != nil {
			return gputypes.BindGroupLayoutEntry{}, err
		}
		return groups[0][0], nil
	}
	entry, err := layout("rgba16float")
	if err != nil {
		t.Fatal(err)
	}
	if s := entry.StorageTexture; s == nil || s.Access != gputypes.StorageTextureAccessWriteOnly || s.Format != gputypes.TextureFormatRGBA16Float || s.ViewDimension != gputypes.TextureViewDimension2D {
		t.Errorf("the layout has %+v", s)
	}
	if _, err := layout("rgba8unorm"); !errors.Is(err, gpu.ErrUnsupported) {
		t.Errorf("another format: error %v, want ErrUnsupported", err)
	}
}

// pipelineCheckDevice checks every pipeline it creates for Metal and Direct3D 12.
type pipelineCheckDevice struct {
	*Device
	t       *testing.T
	sources map[*shader]string
	widened int
	built   map[string]bool // labels of the checked pipelines
}

func (d *pipelineCheckDevice) check(label string, stages ...shaderStage) {
	d.t.Helper()
	d.built[label] = true
	groups, err := layoutEntries(stages...)
	if err != nil {
		d.t.Fatalf("%s: %v", label, err)
	}
	before := make([]map[uint32]gputypes.BindGroupLayoutEntry, len(groups))
	for i, group := range groups {
		before[i] = maps.Clone(group)
	}
	if err := reserveMetalSizes(groups, stages...); err != nil {
		d.t.Errorf("%s: %v", label, err)
	}
	for i, group := range groups {
		for key, entry := range group {
			if entry.Visibility != before[i][key].Visibility {
				d.widened++
			}
		}
	}
	for _, stage := range stages {
		source, err := d.direct3DSource(before, stage)
		if err != nil {
			d.t.Errorf("%s: %s: %v", label, stage.entry, err)
		}
		// GoGPU writes this for a vector condition, but Direct3D's own
		// compiler, which targets shader model 5.1, does not have it.
		for line := range strings.Lines(source) {
			if strings.Contains(line, "select(") {
				d.t.Errorf("%s: %s: Direct3D 12 cannot compile %s", label, stage.entry, strings.TrimSpace(line))
			}
		}
	}
}

// direct3DSource writes a stage's HLSL as GoGPU's Direct3D 12 backend does: a
// module with overrides is reduced to its entry point first, and a resource
// that the pipeline layout does not hold is an error.
func (d *pipelineCheckDevice) direct3DSource(groups []map[uint32]gputypes.BindGroupLayoutEntry, stage shaderStage) (string, error) {
	module, _, err := wgsl.Parse(nativeSource(BackendD3D12, d.sources[stage.shader]), wgsl.ParseOptions{})
	if err != nil {
		return "", err
	}
	usage, err := valid.Validate(module, valid.Options{})
	if err != nil {
		return "", err
	}
	entry := &backend.EntryPointSelector{Stage: stage.stage, Name: stage.entry}
	if len(module.Overrides) > 0 {
		module, _, err = naga.ProcessOverrides(module, usage, naga.OverrideOptions{EntryPoint: entry})
		if err != nil {
			return "", err
		}
	}
	options := hlsl.Options{
		EntryPoint:              entry,
		ShaderModel:             backend.ShaderModel{Major: 5, Minor: 1},
		BindingMap:              make(map[ir.ResourceBinding]hlsl.BindTarget),
		SamplerBufferBindingMap: make(map[uint32]hlsl.BindTarget),
		SamplerHeapTargets:      &hlsl.SamplerHeapBindTargets{ComparisonSamplers: hlsl.BindTarget{Register: 2048}},
		SpecialConstantsBinding: &hlsl.BindTarget{Space: 1},
	}
	var register uint32
	for index, group := range groups {
		for _, key := range slices.Sorted(maps.Keys(group)) {
			options.BindingMap[ir.ResourceBinding{Group: uint32(index), Binding: key}] = hlsl.BindTarget{Register: register}
			register++
		}
		options.SamplerBufferBindingMap[uint32(index)] = hlsl.BindTarget{Register: register}
		register++
	}
	source, _, err := hlsl.Compile(module, options)
	return source, err
}

// Background waits, because the maps of the checks belong to one goroutine.
func (d *pipelineCheckDevice) Background(work func()) { work() }

func (d *pipelineCheckDevice) CreateShaderModule(desc gpu.ShaderDesc) (gpu.ShaderModule, error) {
	module, err := d.Device.CreateShaderModule(desc)
	if err == nil {
		d.sources[module.(*shader)] = desc.SourceWGSL
	}
	return module, err
}

func (d *pipelineCheckDevice) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	stages := []shaderStage{{desc.Vertex.Module.(*shader), desc.Vertex.EntryPoint, ir.StageVertex, gputypes.ShaderStageVertex}}
	if fragment, ok := desc.Fragment.Module.(*shader); ok {
		stages = append(stages, shaderStage{fragment, desc.Fragment.EntryPoint, ir.StageFragment, gputypes.ShaderStageFragment})
	}
	d.check(desc.Label, stages...)
	return d.Device.CreateRenderPipeline(desc)
}

func (d *pipelineCheckDevice) CreateComputePipeline(desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	d.check(desc.Label, shaderStage{desc.Module.(*shader), desc.EntryPoint, ir.StageCompute, gputypes.ShaderStageCompute})
	return d.Device.CreateComputePipeline(desc)
}

// The lit pipeline reads its light list only in the fragment stage, which
// GoGPU's Metal backend refuses unless reserveMetalSizes widens the layout.
// Direct3D 12 needs shaders that shader model 5.1 can express.
func TestMetalAndDirect3DAcceptEveryBundlePipeline(t *testing.T) {
	device := &pipelineCheckDevice{Device: softwareDevice(t, 16, 16), t: t, sources: make(map[*shader]string), built: make(map[string]bool)}
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: device.Surface()})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	// The renderer builds these pipelines when a frame first needs them.
	frame := preview.Bundle(scene.Props{
		Width: 16, Height: 16, Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 45, Near: 0.1, Far: 20},
		Environment: scene.Environment{Sky: &scene.Sky{Mode: "physical", SunDirection: scene.Vector3{Y: 1, Z: -1}}},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.StandardMaterial{Color: "#ff2000", Opacity: new(0.5)}, CastShadow: true},
			scene.Mesh{ID: "wire", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.StandardMaterial{Color: "#ff2000", Wireframe: new(true)}},
			scene.Mesh{ID: "path", Geometry: scene.LinesGeometry{Points: []scene.Vector3{{}, {X: 1}}, Width: 4}, Material: scene.LineBasicMaterial{}},
			scene.PointLight{ID: "lamp", Intensity: 1, Position: scene.Vector3{Z: 2}, CastShadow: true},
			scene.Points{ID: "stars", Count: 1, Positions: []scene.Vector3{{}}},
			scene.Sprite{ID: "flag", Src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGM4Mc3GZtoJxjybaRo9RwAqIwXu7gJnSAAAAABJRU5ErkJggg=="},
		),
		PostFX: scene.PostFX{Effects: []scene.PostEffect{scene.GTAO{}, scene.SSR{}, scene.TAA{}, scene.Tonemap{}, scene.Vignette{}}},
	}, preview.Options{})
	record := scene.ProjectedDecal{}.Record(0, 0)
	dirt := scene.ProjectedDecal{}.Record(1, 1)
	frame.PostEffects = append(frame.PostEffects, engine.RenderPostEffect{Kind: "decals",
		Materials: []engine.RenderDecalMaterial{{Name: "paint"}, {Name: "dirt", Blend: "multiply"}}, Records: append(record[:], dirt[:]...)})
	frame.PostEffects = append(frame.PostEffects, engine.RenderPostEffect{Kind: "contactShadows"}, engine.RenderPostEffect{Kind: "godRays"}, engine.RenderPostEffect{Kind: "motionBlur"}, engine.RenderPostEffect{Kind: "fxaa"}, engine.RenderPostEffect{Kind: "sharpen"}, engine.RenderPostEffect{Kind: "grain"})
	// The box is see-through. Add the other three kinds of movers.
	solid, bent, bentSolid := frame.InstancedMeshes[0], frame.InstancedMeshes[0], frame.InstancedMeshes[0]
	frame.Materials = append(frame.Materials, engine.RenderMaterial{Kind: "standard", Color: "#ff2000"})
	solid.ID, solid.MaterialIndex = "solid", len(frame.Materials)-1
	bent.ID, bent.SkinID = "bent", "rig"
	bentSolid.ID, bentSolid.SkinID, bentSolid.MaterialIndex = "bent-solid", "rig", solid.MaterialIndex
	frame.InstancedMeshes = append(frame.InstancedMeshes, solid, bent, bentSolid)
	for _, mode := range []string{"always", "bias"} {
		over, bentOver := solid, bentSolid
		over.ID, over.Overlay = "over-"+mode, mode
		bentOver.ID, bentOver.Overlay = "bent-over-"+mode, mode
		frame.InstancedMeshes = append(frame.InstancedMeshes, over, bentOver)
	}
	for _, mesh := range []engine.RenderInstancedMesh{solid, bentSolid} {
		mesh.ID, mesh.DepthWrite = mesh.ID+"-depthless", new(false)
		frame.InstancedMeshes = append(frame.InstancedMeshes, mesh)
	}
	for _, mesh := range []engine.RenderInstancedMesh{frame.InstancedMeshes[0], bent} {
		mesh.ID, mesh.DepthWrite = mesh.ID+"-depth", new(true)
		frame.InstancedMeshes = append(frame.InstancedMeshes, mesh)
	}
	frame.Environment.World.ClusteredLighting = true
	for range 16 { // enough lights for clusters
		frame.Lights = append(frame.Lights, engine.RenderLight{Kind: "point", Color: "#ffffff", Intensity: 1, Range: 1})
	}
	for i := range frame.InstancedMeshes {
		frame.InstancedMeshes[i].Transforms = slices.Clone(frame.InstancedMeshes[i].Transforms)
	}
	for range 2 { // the second frame blends with the first, and its meshes have moved
		for i := range frame.InstancedMeshes {
			frame.InstancedMeshes[i].Transforms[12] += 0.1
		}
		if err := renderer.Frame(frame, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame.PostEffects = append(frame.PostEffects, engine.RenderPostEffect{Kind: "smaa"}) // takes the place of the final pass
	if err := renderer.Frame(frame, 16, 16, 0); err != nil {
		t.Fatal(err)
	}
	frame.PostEffects = append(frame.PostEffects, engine.RenderPostEffect{Kind: "wboit"}) // takes the place of the blended pass
	for range 2 {                                                                         // the first frame only starts to build its shaders
		if err := renderer.Frame(frame, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
	}
	for _, label := range []string{"bundle.postfx.contacts", "bundle.postfx.sharpen", "bundle.postfx.edges", "bundle.postfx.grain", "bundle.motionBlur.velocity", "bundle.motionBlur.tiles", "bundle.motionBlur.neighbors", "bundle.postfx.motionBlur", "bundle.lit.weighted", "bundle.lit.skinned.weighted", "bundle.weighted.over", "bundle.godRays.trace", "bundle.postfx.godRays", "bundle.smaa.edges", "bundle.smaa.weights", "bundle.postfx.smaa",
		"bundle.lit.overlay.always", "bundle.lit.overlay.bias", "bundle.lit.skinned.overlay.always", "bundle.lit.skinned.overlay.bias",
		"bundle.lit.depthless", "bundle.lit.skinned.depthless", "bundle.lit.blended.depth", "bundle.lit.skinned.blended.depth",
		"bundle.decals", "bundle.decals.multiply", "bundle.sky", "bundle.points", "bundle.sprites", "bundle.wideLine.opaque",
		"bundle.postfx.temporal", "bundle.postfx.temporalStore", "bundle.postfx.final",
		"bundle.motion", "bundle.motion.mask", "bundle.motion.skinned", "bundle.motion.skinned.mask",
		"bundle.lit.normals", "bundle.lit.skinned.normals", "bundle.reflections.trace", "bundle.postfx.reflections",
		"bundle.occlusion.gather", "bundle.occlusion.blend", "bundle.postfx.occlusion", "bundle.postfx.toneCurve",
		"bundle.clusters.prepareLights", "bundle.clusters.buildGrid"} {
		if !device.built[label] {
			t.Errorf("the frame builds no pipeline %s", label)
		}
	}
	if device.widened == 0 {
		t.Error("no pipeline needed a wider layout: is reserveMetalSizes still in use?")
	}
}
