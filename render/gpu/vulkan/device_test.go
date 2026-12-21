package vulkan

import (
	"encoding/binary"
	"errors"
	"reflect"
	"sync"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

var _ gpu.Device = (*Device)(nil)
var _ gpu.Queue = (*queue)(nil)
var _ gpu.Buffer = (*buffer)(nil)
var _ gpu.Texture = (*texture)(nil)
var _ gpu.TextureView = (*textureView)(nil)
var _ gpu.Sampler = (*sampler)(nil)
var _ gpu.ShaderModule = (*shaderModule)(nil)
var _ gpu.BindGroup = (*bindGroup)(nil)
var _ gpu.RenderPipeline = (*renderPipeline)(nil)
var _ gpu.ComputePipeline = (*computePipeline)(nil)
var _ gpu.CommandEncoder = (*commandEncoder)(nil)
var _ gpu.RenderPassEncoder = (*renderPass)(nil)
var _ gpu.ComputePassEncoder = (*computePass)(nil)
var _ gpu.CommandBuffer = (*CommandBuffer)(nil)

const testWGSL = `
@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }
@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }
@compute @workgroup_size(1) fn cs() {}
`

func TestResourceCreationValidationAndDestroy(t *testing.T) {
	d := New()
	defer d.Destroy()
	if _, err := d.CreateBuffer(gpu.BufferDesc{Size: 0, Usage: gpu.BufferUsageVertex}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("invalid buffer error = %v", err)
	}
	if _, err := d.CreateTexture(gpu.TextureDesc{Width: -1, Height: 1, Format: gpu.FormatRGBA8Unorm, Usage: gpu.TextureUsageTextureBinding}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("invalid texture error = %v", err)
	}
	if _, err := d.CreateSampler(gpu.SamplerDesc{MagFilter: gpu.FilterMode(99)}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("invalid sampler error = %v", err)
	}

	b, err := d.CreateBuffer(gpu.BufferDesc{Size: 16, Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatal(err)
	}
	d.Queue().WriteBuffer(b, 2, []byte{7, 8})
	actual, err := b.ReadAsync(5)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(actual, []byte{0, 0, 7, 8, 0}) {
		t.Fatalf("readback = %v", actual)
	}
	b.Destroy()
	b.Destroy()
	if _, err := b.ReadAsync(1); !errors.Is(err, gpu.ErrDeviceLost) {
		t.Fatalf("read after destroy = %v", err)
	}

	d.Destroy()
	d.Destroy()
	if _, err := d.CreateBuffer(gpu.BufferDesc{Size: 1, Usage: gpu.BufferUsageVertex}); !errors.Is(err, gpu.ErrDeviceLost) {
		t.Fatalf("create after destroy = %v", err)
	}
}

func TestShaderAndPipelineValidation(t *testing.T) {
	d := New()
	defer d.Destroy()
	if _, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: "  \n"}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("empty WGSL = %v", err)
	}
	collision := `@group(0) @binding(1) var<uniform> a: u32; @group(0) @binding(1) var<uniform> b: u32;`
	if _, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: collision}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("collision = %v", err)
	}

	spirv := make([]byte, 20)
	binary.LittleEndian.PutUint32(spirv, spirvMagic)
	module, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: string(spirv)})
	if err != nil {
		t.Fatalf("valid SPIR-V: %v", err)
	}
	spvPipeline, err := d.CreateComputePipeline(gpu.ComputePipelineDesc{Module: module, EntryPoint: "main"})
	if err != nil {
		t.Fatalf("SPIR-V compute pipeline: %v", err)
	}
	spvPipeline.Destroy()
	module.Destroy()

	wgsl, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: testWGSL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.CreateComputePipeline(gpu.ComputePipelineDesc{Module: wgsl}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("empty compute entry = %v", err)
	}
	if _, err := d.CreateComputePipeline(gpu.ComputePipelineDesc{Module: wgsl, EntryPoint: "missing"}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("missing compute entry = %v", err)
	}
	if _, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:   gpu.VertexStageDesc{Module: wgsl, EntryPoint: "vs"},
		Fragment: gpu.FragmentStageDesc{Module: wgsl, EntryPoint: "fs", Targets: []gpu.ColorTargetState{{Format: gpu.FormatDepth32Float}}},
	}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("depth color target = %v", err)
	}
	if _, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: wgsl, EntryPoint: "missing"},
	}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("missing vertex entry = %v", err)
	}
	unannotated, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: "@vertex fn vs() {} fn helper() {}"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{Vertex: gpu.VertexStageDesc{Module: unannotated, EntryPoint: "helper"}}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("unannotated vertex entry = %v", err)
	}
}

func TestRenderComputeRecordingAndQueueSubmission(t *testing.T) {
	driver := NewRecordingDriver()
	d := NewDevice(driver)
	defer d.Destroy()
	shader, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: testWGSL})
	if err != nil {
		t.Fatal(err)
	}
	defer shader.Destroy()
	render, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:     gpu.VertexStageDesc{Module: shader, EntryPoint: "vs"},
		Fragment:   gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs", Targets: []gpu.ColorTargetState{{Format: gpu.FormatRGBA8Unorm}}},
		AutoLayout: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer render.Destroy()
	compute, err := d.CreateComputePipeline(gpu.ComputePipelineDesc{Module: shader, EntryPoint: "cs", AutoLayout: true})
	if err != nil {
		t.Fatal(err)
	}
	defer compute.Destroy()

	color, err := d.CreateTexture(gpu.TextureDesc{Width: 8, Height: 8, Format: gpu.FormatRGBA8Unorm, Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageCopySrc | gpu.TextureUsageCopyDst})
	if err != nil {
		t.Fatal(err)
	}
	defer color.Destroy()
	view := color.CreateView()
	buffer, err := d.CreateBuffer(gpu.BufferDesc{Size: 8 * 8 * 4, Usage: gpu.BufferUsageVertex | gpu.BufferUsageIndex | gpu.BufferUsageUniform | gpu.BufferUsageCopyDst | gpu.BufferUsageCopySrc})
	if err != nil {
		t.Fatal(err)
	}
	defer buffer.Destroy()
	group, err := d.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  compute.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: buffer}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer group.Destroy()

	encoder := d.CreateCommandEncoder()
	renderPass := encoder.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: []gpu.RenderPassColorAttachment{{View: view, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore}}})
	renderPass.SetPipeline(render)
	renderPass.SetBindGroup(0, group)
	renderPass.SetVertexBuffer(0, buffer)
	renderPass.SetIndexBuffer(buffer, gpu.IndexFormatUint16)
	renderPass.Draw(3, 1, 0, 0)
	renderPass.DrawIndexed(3, 1, 0, 0, 0)
	renderPass.End()
	encoder.(*commandEncoder).CopyTextureToBuffer(gpu.TextureCopyInfo{Texture: color}, gpu.BufferCopyInfo{Buffer: buffer, BytesPerRow: 32, RowsPerImage: 8}, 8, 8, 1)
	computePass := encoder.BeginComputePass()
	computePass.SetPipeline(compute)
	computePass.SetBindGroup(0, group)
	computePass.DispatchWorkgroups(2, 3, 1)
	computePass.End()
	encoder.(*commandEncoder).CopyBufferToTexture(gpu.BufferCopyInfo{Buffer: buffer, BytesPerRow: 32, RowsPerImage: 8}, gpu.TextureCopyInfo{Texture: color}, 8, 8, 1)
	commands := encoder.Finish()
	if again := encoder.Finish(); again != commands {
		t.Fatal("Finish must be idempotent")
	}
	records, ok := RecordedCommands(commands)
	if !ok {
		t.Fatal("recorded buffer did not expose commands")
	}
	if len(records) == 0 {
		t.Fatal("empty command stream")
	}
	if len(records[0].ResourceIDs) != 1 || records[0].ResourceIDs[0] != view.(*textureView).id {
		t.Fatalf("render attachments were not recorded: %#v", records[0])
	}
	for _, kind := range []CommandType{CommandBeginRenderPass, CommandSetPipeline, CommandSetBindGroup, CommandSetVertexBuffer, CommandSetIndexBuffer, CommandDraw, CommandDrawIndexed, CommandCopyTextureToBuffer, CommandCopyBufferToTexture, CommandBeginComputePass, CommandDispatch, CommandBarrier, CommandEnd} {
		if !hasCommand(records, kind) {
			t.Errorf("missing command %s in %#v", kind, records)
		}
	}
	d.Queue().Submit(commands)
	if err := d.LastError(); err != nil {
		t.Fatalf("submit error: %v", err)
	}
	submissions := driver.Submissions()
	if len(submissions) != 1 || !reflect.DeepEqual(submissions[0], records) {
		t.Fatalf("driver submissions = %#v", submissions)
	}
	records[0].ResourceIDs[0] = 0
	if commands.(*CommandBuffer).Records()[0].ResourceIDs[0] != view.(*textureView).id {
		t.Fatal("Records returned aliased attachment metadata")
	}
}

func TestBindGroupDescriptorValidationAndDriverError(t *testing.T) {
	driver := NewRecordingDriver()
	d := NewDevice(driver)
	defer d.Destroy()
	b, err := d.CreateBuffer(gpu.BufferDesc{Size: 16, Usage: gpu.BufferUsageUniform})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Destroy()
	for _, desc := range []gpu.BindGroupDesc{
		{Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: b}, {Binding: 0, Buffer: b}}},
		{Entries: []gpu.BindGroupEntry{{Binding: 0}}},
		{Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: b, Sampler: &sampler{device: d}}}},
		{Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: b, Offset: 15, Size: 2}}},
	} {
		if _, err := d.CreateBindGroup(desc); !errors.Is(err, gpu.ErrInvalidDesc) {
			t.Errorf("descriptor error = %v", err)
		}
	}
	group, err := d.CreateBindGroup(gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: b}}})
	if err != nil {
		t.Fatal(err)
	}
	group.Destroy()
	group.Destroy()

	wantErr := errors.New("driver failed")
	driver.SetError(wantErr)
	d.Queue().Submit((&commandEncoder{device: d, uses: map[uint64]AccessType{}}).Finish())
	if !errors.Is(d.LastError(), wantErr) {
		t.Fatalf("last error = %v", d.LastError())
	}
}

func TestOnLostExactlyOnceAndCallbacksCanRegisterDuringLoss(t *testing.T) {
	d := New()
	var mu sync.Mutex
	var calls []string
	d.OnLost(func(reason, message string) { mu.Lock(); calls = append(calls, reason+":"+message); mu.Unlock() })
	d.ReportLost("reset", "device removed")
	d.ReportLost("again", "ignored")
	d.OnLost(func(reason, message string) { mu.Lock(); calls = append(calls, reason+":"+message); mu.Unlock() })
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(calls, []string{"reset:device removed", "reset:device removed"}) {
		t.Fatalf("loss callbacks = %v", calls)
	}
	if _, err := d.CreateBuffer(gpu.BufferDesc{Size: 4, Usage: gpu.BufferUsageVertex}); !errors.Is(err, gpu.ErrDeviceLost) {
		t.Fatalf("create lost device = %v", err)
	}
	d.Destroy()
}

func TestConcurrentRecordingAndDoubleDestroy(t *testing.T) {
	d := New()
	buffer, err := d.CreateBuffer(gpu.BufferDesc{Size: 128, Usage: gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(value byte) {
			defer wg.Done()
			for j := 0; j < 40; j++ {
				d.Queue().WriteBuffer(buffer, 0, []byte{value, value})
				_, _ = buffer.ReadAsync(2)
			}
		}(byte(i))
	}
	wg.Wait()
	buffer.Destroy()
	buffer.Destroy()
	d.Destroy()
	d.Destroy()
}

func TestOpenReportsUnsupportedWithoutNativeBinding(t *testing.T) {
	_, err := Open()
	if err == nil || !errors.Is(err, gpu.ErrUnsupported) {
		t.Fatalf("Open error = %v", err)
	}
	if err := ProbeLoader(); err == nil {
		t.Fatal("ProbeLoader succeeded although Vulkan entry points are not bound")
	}
}

func hasCommand(records []CommandRecord, want CommandType) bool {
	for _, record := range records {
		if record.Type == want {
			return true
		}
	}
	return false
}
