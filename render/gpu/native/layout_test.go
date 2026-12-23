package native

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/naga/backend"
	"github.com/gogpu/naga/hlsl"
	"github.com/gogpu/naga/ir"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu"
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

// pipelineCheckDevice checks every pipeline it creates for Metal and Direct3D 12.
type pipelineCheckDevice struct {
	*Device
	t       *testing.T
	widened int
}

func (d *pipelineCheckDevice) check(label string, stages ...shaderStage) {
	d.t.Helper()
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
		source, _, err := hlsl.Compile(stage.shader.module, hlsl.Options{
			EntryPoint: &backend.EntryPointSelector{Stage: stage.stage, Name: stage.entry},
		})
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
	device := &pipelineCheckDevice{Device: softwareDevice(t, 16, 16), t: t}
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: device.Surface()})
	if err != nil {
		t.Fatal(err)
	}
	renderer.Destroy()
	if device.widened == 0 {
		t.Error("no pipeline needed a wider layout: is reserveMetalSizes still in use?")
	}
}
