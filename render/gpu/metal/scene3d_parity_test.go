package metal

import (
	"fmt"
	"reflect"
	"sync"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func TestMapSelenaBindingsToMetalUsesDenseIndependentNamespaces(t *testing.T) {
	bindings := []SelenaBinding{
		{Group: 1, Binding: 4, Kind: SelenaBindingSampler, Visibility: SelenaStageFragment},
		{Group: 0, Binding: 5, Kind: SelenaBindingTexture, Visibility: SelenaStageFragment},
		{Group: 1, Binding: 0, Kind: SelenaBindingBuffer, Visibility: SelenaStageVertex | SelenaStageFragment},
		{Group: 0, Binding: 1, Kind: SelenaBindingBuffer, Visibility: SelenaStageVertex},
		{Group: 1, Binding: 1, Kind: SelenaBindingTexture, Visibility: SelenaStageFragment | SelenaStageCompute},
		{Group: 0, Binding: 8, Kind: SelenaBindingSampler, Visibility: SelenaStageCompute},
		{Group: 0, Binding: 4, Kind: SelenaBindingBuffer, Visibility: SelenaStageFragment},
	}
	original := append([]SelenaBinding(nil), bindings...)

	got, err := MapSelenaBindingsToMetal(bindings)
	if err != nil {
		t.Fatal(err)
	}
	want := SelenaMetalSlotMap{
		Slots: map[SelenaBindingSlot]SelenaMetalBinding{
			{Group: 0, Binding: 1}: {Kind: SelenaBindingBuffer, Index: 0, Visibility: SelenaStageVertex},
			{Group: 0, Binding: 4}: {Kind: SelenaBindingBuffer, Index: 1, Visibility: SelenaStageFragment},
			{Group: 0, Binding: 5}: {Kind: SelenaBindingTexture, Index: 0, Visibility: SelenaStageFragment},
			{Group: 0, Binding: 8}: {Kind: SelenaBindingSampler, Index: 0, Visibility: SelenaStageCompute},
			{Group: 1, Binding: 0}: {Kind: SelenaBindingBuffer, Index: 2, Visibility: SelenaStageVertex | SelenaStageFragment},
			{Group: 1, Binding: 1}: {Kind: SelenaBindingTexture, Index: 1, Visibility: SelenaStageFragment | SelenaStageCompute},
			{Group: 1, Binding: 4}: {Kind: SelenaBindingSampler, Index: 1, Visibility: SelenaStageFragment},
		},
		BufferCount:  3,
		TextureCount: 2,
		SamplerCount: 2,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("MapSelenaBindingsToMetal() = %+v, want %+v", got, want)
	}
	if !reflect.DeepEqual(bindings, original) {
		t.Fatalf("mapping modified its input: got %+v, want %+v", bindings, original)
	}

	// Reversing the input exercises sorting independently from caller order.
	reversed := append([]SelenaBinding(nil), bindings...)
	for i, j := 0, len(reversed)-1; i < j; i, j = i+1, j-1 {
		reversed[i], reversed[j] = reversed[j], reversed[i]
	}
	reordered, err := MapSelenaBindingsToMetal(reversed)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(reordered, got) {
		t.Fatalf("mapping depends on input order: reversed = %+v, original = %+v", reordered, got)
	}
}

func TestMapSelenaBindingsToMetalRejectsCollisionsAndInvalidBindings(t *testing.T) {
	tests := []struct {
		name     string
		bindings []SelenaBinding
	}{
		{
			name: "duplicate source slot",
			bindings: []SelenaBinding{
				{Group: 2, Binding: 7, Kind: SelenaBindingBuffer, Visibility: SelenaStageVertex},
				{Group: 2, Binding: 7, Kind: SelenaBindingBuffer, Visibility: SelenaStageFragment},
			},
		},
		{
			name: "cross-namespace duplicate slot",
			bindings: []SelenaBinding{
				{Group: 0, Binding: 0, Kind: SelenaBindingBuffer, Visibility: SelenaStageVertex},
				{Group: 0, Binding: 0, Kind: SelenaBindingTexture, Visibility: SelenaStageFragment},
			},
		},
		{
			name:     "empty visibility",
			bindings: []SelenaBinding{{Group: 0, Binding: 0, Kind: SelenaBindingBuffer}},
		},
		{
			name:     "unknown stage flag",
			bindings: []SelenaBinding{{Group: 0, Binding: 0, Kind: SelenaBindingBuffer, Visibility: SelenaShaderStage(1 << 6)}},
		},
		{
			name:     "mixed valid and unknown stage flags",
			bindings: []SelenaBinding{{Group: 0, Binding: 0, Kind: SelenaBindingBuffer, Visibility: SelenaStageVertex | SelenaShaderStage(1<<6)}},
		},
		{
			name:     "unknown resource kind",
			bindings: []SelenaBinding{{Group: 0, Binding: 0, Kind: SelenaBindingKind(255), Visibility: SelenaStageCompute}},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := MapSelenaBindingsToMetal(test.bindings); err == nil {
				t.Fatalf("MapSelenaBindingsToMetal(%+v) unexpectedly succeeded", test.bindings)
			}
		})
	}
}

func TestMapSelenaBindingsToMetalEnforcesMetalSlotLimits(t *testing.T) {
	for _, test := range []struct {
		name  string
		kind  SelenaBindingKind
		limit uint32
	}{
		{name: "buffers", kind: SelenaBindingBuffer, limit: SelenaMetalMaxBufferSlots},
		{name: "textures", kind: SelenaBindingTexture, limit: SelenaMetalMaxTextureSlots},
		{name: "samplers", kind: SelenaBindingSampler, limit: SelenaMetalMaxSamplerSlots},
	} {
		t.Run(test.name, func(t *testing.T) {
			makeBindings := func(count uint32) []SelenaBinding {
				bindings := make([]SelenaBinding, 0, count)
				for i := uint32(0); i < count; i++ {
					bindings = append(bindings, SelenaBinding{
						Group: i / 65536, Binding: i % 65536,
						Kind: test.kind, Visibility: SelenaStageVertex,
					})
				}
				return bindings
			}

			got, err := MapSelenaBindingsToMetal(makeBindings(test.limit))
			if err != nil {
				t.Fatalf("exact Metal limit %d rejected: %v", test.limit, err)
			}
			count := map[SelenaBindingKind]uint32{
				SelenaBindingBuffer:  got.BufferCount,
				SelenaBindingTexture: got.TextureCount,
				SelenaBindingSampler: got.SamplerCount,
			}[test.kind]
			if count != test.limit {
				t.Fatalf("accepted count = %d, want %d", count, test.limit)
			}
			last := got.Slots[SelenaBindingSlot{Group: 0, Binding: test.limit - 1}]
			if last.Index != test.limit-1 || last.Kind != test.kind {
				t.Fatalf("last dense slot = %+v, want kind %d index %d", last, test.kind, test.limit-1)
			}
			if _, err := MapSelenaBindingsToMetal(makeBindings(test.limit + 1)); err == nil {
				t.Fatalf("Metal limit %d + 1 was accepted", test.limit)
			}
		})
	}
}

// The following zero-cgo test driver exercises the public Metal Device wrapper
// and the same portable command-stream validator used at the bridge boundary.
// A native Metal command queue needs a live Objective-C device, so the recorder
// substitutes only that device boundary while retaining the real bridge checks.
type parityResourceTracker struct {
	mu        sync.Mutex
	created   map[string]int
	destroyed map[string]int
}

func newParityResourceTracker() *parityResourceTracker {
	return &parityResourceTracker{created: make(map[string]int), destroyed: make(map[string]int)}
}

func (r *parityResourceTracker) create(label string) {
	r.mu.Lock()
	r.created[label]++
	r.mu.Unlock()
}

func (r *parityResourceTracker) destroy(label string) {
	r.mu.Lock()
	r.destroyed[label]++
	r.mu.Unlock()
}

func (r *parityResourceTracker) checkClean() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for label, count := range r.created {
		if got := r.destroyed[label]; got != count {
			return fmt.Errorf("resource %q destroyed %d times, created %d times", label, got, count)
		}
	}
	for label, count := range r.destroyed {
		if _, ok := r.created[label]; !ok {
			return fmt.Errorf("untracked resource %q destroyed %d times", label, count)
		}
	}
	return nil
}

type parityResource struct {
	tracker *parityResourceTracker
	label   string
}

func (r *parityResource) Destroy() { r.tracker.destroy(r.label) }

type parityBuffer struct {
	*parityResource
	size  int
	usage gpu.BufferUsage
}

func (b *parityBuffer) Size() int                     { return b.size }
func (b *parityBuffer) Usage() gpu.BufferUsage        { return b.usage }
func (b *parityBuffer) ReadAsync(int) ([]byte, error) { return nil, gpu.ErrUnsupported }

type parityTexture struct {
	*parityResource
	width, height int
	format        gpu.TextureFormat
}

func (t *parityTexture) Width() int                          { return t.width }
func (t *parityTexture) Height() int                         { return t.height }
func (t *parityTexture) Format() gpu.TextureFormat           { return t.format }
func (t *parityTexture) CreateView() gpu.TextureView         { return &parityTextureView{texture: t} }
func (t *parityTexture) CreateLayerView(int) gpu.TextureView { return &parityTextureView{texture: t} }
func (t *parityTexture) CreateViewDesc(gpu.TextureViewDesc) gpu.TextureView {
	return &parityTextureView{texture: t}
}

type parityTextureView struct {
	texture     *parityTexture
	presentable bool
}

type paritySampler struct{ *parityResource }
type parityBindGroup struct {
	*parityResource
	desc gpu.BindGroupDesc
}
type parityPipeline struct {
	*parityResource
	label string
}

func (p *parityPipeline) GetBindGroupLayout(int) gpu.BindGroupLayout { return struct{}{} }

type parityCommandBuffer struct {
	commands    []Command
	presentable bool
}

type parityMetalRecorder struct {
	gpu.Device
	tracker *parityResourceTracker
	queue   *parityMetalQueue

	mu        sync.Mutex
	events    []string
	commands  []Command
	submitErr error
}

func newParityMetalRecorder() *parityMetalRecorder {
	d := &parityMetalRecorder{tracker: newParityResourceTracker()}
	d.tracker.create("device")
	d.queue = &parityMetalQueue{driver: d}
	return d
}

func (d *parityMetalRecorder) resource(label string) *parityResource {
	d.tracker.create(label)
	return &parityResource{tracker: d.tracker, label: label}
}

func (d *parityMetalRecorder) recordEvent(event string) {
	d.mu.Lock()
	d.events = append(d.events, event)
	d.mu.Unlock()
}

func (d *parityMetalRecorder) recordSubmission(commands []Command, err error) {
	d.mu.Lock()
	d.commands = append([]Command(nil), commands...)
	d.submitErr = err
	d.mu.Unlock()
}

func (d *parityMetalRecorder) snapshot() ([]Command, []string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]Command(nil), d.commands...), append([]string(nil), d.events...), d.submitErr
}

func (d *parityMetalRecorder) Queue() gpu.Queue { return d.queue }
func (d *parityMetalRecorder) PreferredSurfaceFormat() gpu.TextureFormat {
	return gpu.FormatBGRA8Unorm
}
func (d *parityMetalRecorder) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	return &parityBuffer{parityResource: d.resource(desc.Label), size: desc.Size, usage: desc.Usage}, nil
}
func (d *parityMetalRecorder) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	return &parityTexture{parityResource: d.resource(desc.Label), width: desc.Width, height: desc.Height, format: desc.Format}, nil
}
func (d *parityMetalRecorder) CreateSampler(desc gpu.SamplerDesc) (gpu.Sampler, error) {
	return &paritySampler{parityResource: d.resource(desc.Label)}, nil
}
func (d *parityMetalRecorder) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	return &parityPipeline{parityResource: d.resource(desc.Label), label: desc.Label}, nil
}
func (d *parityMetalRecorder) CreateBindGroup(desc gpu.BindGroupDesc) (gpu.BindGroup, error) {
	entries := append([]gpu.BindGroupEntry(nil), desc.Entries...)
	desc.Entries = entries
	return &parityBindGroup{parityResource: d.resource(desc.Label), desc: desc}, nil
}
func (d *parityMetalRecorder) CreateCommandEncoder() gpu.CommandEncoder {
	return &parityCommandEncoder{driver: d}
}
func (d *parityMetalRecorder) AcquireSurfaceView(gpu.Surface) (gpu.TextureView, error) {
	return &parityTextureView{presentable: true}, nil
}
func (d *parityMetalRecorder) OnLost(func(string, string)) {}
func (d *parityMetalRecorder) Destroy()                    { d.tracker.destroy("device") }

func (d *parityMetalRecorder) result() ([]Command, []string, error) {
	commands, events, submitErr := d.snapshot()
	if err := d.tracker.checkClean(); err != nil {
		return commands, events, err
	}
	return commands, events, submitErr
}

type parityMetalQueue struct{ driver *parityMetalRecorder }

func (*parityMetalQueue) WriteBuffer(gpu.Buffer, int, []byte)                       {}
func (*parityMetalQueue) WriteTexture(gpu.Texture, []byte, int, int, int)           {}
func (*parityMetalQueue) WriteTextureLevel(gpu.Texture, int, []byte, int, int, int) {}
func (*parityMetalQueue) WriteTextureLevelLayer(gpu.Texture, int, int, []byte, int, int, int, int) {
}
func (q *parityMetalQueue) Submit(buffers ...gpu.CommandBuffer) {
	for _, buffer := range buffers {
		commandBuffer, ok := buffer.(*parityCommandBuffer)
		if !ok || commandBuffer == nil {
			q.driver.recordSubmission(nil, fmt.Errorf("unexpected command buffer %T", buffer))
			continue
		}
		if err := ValidateCommandStream(commandBuffer.commands); err != nil {
			q.driver.recordSubmission(commandBuffer.commands, err)
			continue
		}
		if commandBuffer.presentable {
			q.driver.recordEvent("present")
		}
		q.driver.recordEvent("commit")
		q.driver.recordSubmission(commandBuffer.commands, nil)
	}
}

type parityCommandEncoder struct {
	mu          sync.Mutex
	driver      *parityMetalRecorder
	commands    []Command
	presentable bool
	finished    bool
}

func (e *parityCommandEncoder) record(command *Command, event string) {
	e.mu.Lock()
	if command != nil {
		e.commands = append(e.commands, *command)
	}
	e.mu.Unlock()
	e.driver.recordEvent(event)
}

func (e *parityCommandEncoder) BeginRenderPass(desc gpu.RenderPassDesc) gpu.RenderPassEncoder {
	e.mu.Lock()
	if e.finished {
		e.mu.Unlock()
		return nil
	}
	e.commands = append(e.commands, Command{Kind: CommandBeginRenderPass})
	for _, attachment := range desc.ColorAttachments {
		if view, ok := attachment.View.(*parityTextureView); ok && view.presentable {
			e.presentable = true
		}
	}
	e.mu.Unlock()
	e.driver.recordEvent("begin:" + desc.Label)
	return &parityRenderPass{encoder: e, label: desc.Label}
}
func (*parityCommandEncoder) BeginComputePass() gpu.ComputePassEncoder { return nil }
func (*parityCommandEncoder) CopyTextureToBuffer(gpu.TextureCopyInfo, gpu.BufferCopyInfo, int, int, int) {
}
func (e *parityCommandEncoder) Finish() gpu.CommandBuffer {
	e.mu.Lock()
	if e.finished {
		e.mu.Unlock()
		return nil
	}
	e.finished = true
	buffer := &parityCommandBuffer{commands: append([]Command(nil), e.commands...), presentable: e.presentable}
	e.mu.Unlock()
	e.driver.recordEvent("finish")
	return buffer
}

type parityRenderPass struct {
	mu      sync.Mutex
	encoder *parityCommandEncoder
	label   string
	ended   bool
}

func (p *parityRenderPass) record(command *Command, event string) {
	p.mu.Lock()
	if p.ended {
		p.mu.Unlock()
		return
	}
	p.encoder.record(command, event)
	p.mu.Unlock()
}
func (p *parityRenderPass) SetPipeline(value gpu.RenderPipeline) {
	label := "unknown"
	if pipeline, ok := value.(*parityPipeline); ok {
		label = pipeline.label
	}
	p.record(&Command{Kind: CommandSetRenderPipeline}, "pipeline:"+label)
}
func (p *parityRenderPass) SetBindGroup(group int, value gpu.BindGroup) {
	label := "unknown"
	if bindGroup, ok := value.(*parityBindGroup); ok {
		label = bindGroup.desc.Label
	}
	p.record(&Command{Kind: CommandSetBindGroup, A: group}, fmt.Sprintf("bind-group:%s:%d", label, group))
}
func (p *parityRenderPass) SetVertexBuffer(slot int, value gpu.Buffer) {
	label := "unknown"
	if buffer, ok := value.(*parityBuffer); ok {
		label = buffer.label
	}
	p.record(nil, fmt.Sprintf("vertex-buffer:%s:%d", label, slot))
}
func (p *parityRenderPass) SetIndexBuffer(value gpu.Buffer, _ gpu.IndexFormat) {
	label := "unknown"
	if buffer, ok := value.(*parityBuffer); ok {
		label = buffer.label
	}
	p.record(nil, "index-buffer:"+label)
}
func (p *parityRenderPass) Draw(vertexCount, instanceCount, _, _ int) {
	p.record(&Command{Kind: CommandDraw, A: vertexCount, B: instanceCount}, fmt.Sprintf("draw:%d", vertexCount))
}
func (p *parityRenderPass) DrawIndexed(indexCount, instanceCount, firstIndex, baseVertex, _ int) {
	p.record(&Command{Kind: CommandDrawIndexed, A: indexCount, B: instanceCount, C: firstIndex, D: baseVertex}, fmt.Sprintf("draw-indexed:%d", indexCount))
}
func (p *parityRenderPass) DrawIndirect(gpu.Buffer, int) {}
func (p *parityRenderPass) End() {
	p.mu.Lock()
	if p.ended {
		p.mu.Unlock()
		return
	}
	p.ended = true
	p.encoder.record(&Command{Kind: CommandEndRenderPass}, "end:"+p.label)
	p.mu.Unlock()
}

type paritySceneFrame struct {
	commands         []Command
	events           []string
	uniformMetalSlot uint32
}

func TestScene3DMetalFrameRecordingParity(t *testing.T) {
	first := recordParityScene3DFrame(t)
	second := recordParityScene3DFrame(t)
	if !reflect.DeepEqual(first.commands, second.commands) || !reflect.DeepEqual(first.events, second.events) {
		t.Fatalf("frame recording is not deterministic:\nfirst commands:  %+v\nsecond commands: %+v\nfirst events:    %v\nsecond events:   %v", first.commands, second.commands, first.events, second.events)
	}

	wantCommands := []Command{
		{Kind: CommandBeginRenderPass},
		{Kind: CommandSetRenderPipeline},
		{Kind: CommandSetBindGroup, A: 0},
		{Kind: CommandDrawIndexed, A: 36, B: 1},
		{Kind: CommandEndRenderPass},
		{Kind: CommandBeginRenderPass},
		{Kind: CommandSetRenderPipeline},
		{Kind: CommandSetBindGroup, A: 0},
		{Kind: CommandSetBindGroup, A: 1},
		{Kind: CommandDrawIndexed, A: 36, B: 1},
		{Kind: CommandEndRenderPass},
		{Kind: CommandBeginRenderPass},
		{Kind: CommandSetRenderPipeline},
		{Kind: CommandSetBindGroup, A: 0},
		{Kind: CommandDraw, A: 3, B: 1},
		{Kind: CommandEndRenderPass},
	}
	if !reflect.DeepEqual(first.commands, wantCommands) {
		t.Fatalf("recorded Metal command stream = %+v, want %+v", first.commands, wantCommands)
	}
	if err := ValidateCommandStream(first.commands); err != nil {
		t.Fatalf("Scene3D-style Metal frame rejected by bridge validator: %v", err)
	}
	if first.uniformMetalSlot != 0 {
		t.Fatalf("Selena scene uniform Metal slot = %d, want dense buffer slot 0", first.uniformMetalSlot)
	}
	wantEvents := []string{
		"begin:shadow",
		"pipeline:shadow-depth",
		"bind-group:shadow-uniforms:0",
		"vertex-buffer:mesh-vertices:0",
		"index-buffer:mesh-indices",
		"draw-indexed:36",
		"end:shadow",
		"begin:main-lit-pbr",
		"pipeline:lit-pbr",
		"bind-group:selena-scene-uniforms:0",
		"bind-group:material-texture-sampler:1",
		"vertex-buffer:mesh-vertices:0",
		"index-buffer:mesh-indices",
		"draw-indexed:36",
		"end:main-lit-pbr",
		"begin:post-process-fullscreen",
		"pipeline:fullscreen-tone-map",
		"bind-group:post-process-source:0",
		"draw:3",
		"end:post-process-fullscreen",
		"finish",
		"present",
		"commit",
	}
	if !reflect.DeepEqual(first.events, wantEvents) {
		t.Fatalf("recorded frame events = %v, want %v", first.events, wantEvents)
	}
}

func recordParityScene3DFrame(t *testing.T) paritySceneFrame {
	t.Helper()
	driver := newParityMetalRecorder()
	device, err := Wrap(driver, Capabilities{
		OS: "darwin", GraphicsBackend: "metal", AdapterName: "recorder",
		PreferredSurfaceFormat: "bgra8unorm", Formats: []string{"bgra8unorm", "rgba16float", "depth32float"},
	})
	if err != nil {
		t.Fatal(err)
	}

	newBuffer := func(label string, size int, usage gpu.BufferUsage) gpu.Buffer {
		buffer, err := device.CreateBuffer(gpu.BufferDesc{Label: label, Size: size, Usage: usage})
		if err != nil {
			t.Fatalf("create buffer %q: %v", label, err)
		}
		return buffer
	}
	newTexture := func(label string, format gpu.TextureFormat, usage gpu.TextureUsage) gpu.Texture {
		texture, err := device.CreateTexture(gpu.TextureDesc{Label: label, Width: 64, Height: 64, Format: format, Usage: usage})
		if err != nil {
			t.Fatalf("create texture %q: %v", label, err)
		}
		return texture
	}
	newPipeline := func(label string) gpu.RenderPipeline {
		pipeline, err := device.CreateRenderPipeline(gpu.RenderPipelineDesc{Label: label})
		if err != nil {
			t.Fatalf("create pipeline %q: %v", label, err)
		}
		return pipeline
	}
	newBindGroup := func(label string, entries ...gpu.BindGroupEntry) gpu.BindGroup {
		group, err := device.CreateBindGroup(gpu.BindGroupDesc{Label: label, Entries: entries})
		if err != nil {
			t.Fatalf("create bind group %q: %v", label, err)
		}
		return group
	}

	shadowUniforms := newBuffer("shadow-uniform-buffer", 256, gpu.BufferUsageUniform)
	meshVertices := newBuffer("mesh-vertices", 1024, gpu.BufferUsageVertex)
	meshIndices := newBuffer("mesh-indices", 256, gpu.BufferUsageIndex)
	selenaUniforms := newBuffer("selena-uniform-buffer", 512, gpu.BufferUsageUniform)
	shadowDepth := newTexture("shadow-depth", gpu.FormatDepth32Float, gpu.TextureUsageRenderAttachment)
	mainColor := newTexture("main-color", gpu.FormatRGBA16Float, gpu.TextureUsageRenderAttachment|gpu.TextureUsageTextureBinding)
	mainDepth := newTexture("main-depth", gpu.FormatDepth32Float, gpu.TextureUsageRenderAttachment)
	albedo := newTexture("albedo", gpu.FormatBGRA8Unorm, gpu.TextureUsageTextureBinding)
	sampler, err := device.CreateSampler(gpu.SamplerDesc{Label: "material-sampler"})
	if err != nil {
		t.Fatal(err)
	}
	shadowPipeline := newPipeline("shadow-depth")
	litPipeline := newPipeline("lit-pbr")
	postPipeline := newPipeline("fullscreen-tone-map")
	shadowGroup := newBindGroup("shadow-uniforms", gpu.BindGroupEntry{Binding: 0, Buffer: shadowUniforms})

	selenaMap, err := MapSelenaBindingsToMetal([]SelenaBinding{
		{Group: 0, Binding: 4, Kind: SelenaBindingBuffer, Visibility: SelenaStageVertex | SelenaStageFragment},
		{Group: 1, Binding: 2, Kind: SelenaBindingTexture, Visibility: SelenaStageFragment},
		{Group: 1, Binding: 5, Kind: SelenaBindingSampler, Visibility: SelenaStageFragment},
	})
	if err != nil {
		t.Fatalf("map Selena scene bindings: %v", err)
	}
	uniformMetalSlot := selenaMap.Slots[SelenaBindingSlot{Group: 0, Binding: 4}]
	textureMetalSlot := selenaMap.Slots[SelenaBindingSlot{Group: 1, Binding: 2}]
	samplerMetalSlot := selenaMap.Slots[SelenaBindingSlot{Group: 1, Binding: 5}]
	selenaGroup := newBindGroup("selena-scene-uniforms", gpu.BindGroupEntry{
		Binding: int(uniformMetalSlot.Index), Buffer: selenaUniforms,
	})
	materialGroup := newBindGroup("material-texture-sampler",
		gpu.BindGroupEntry{Binding: int(textureMetalSlot.Index), TextureView: albedo.CreateView()},
		gpu.BindGroupEntry{Binding: int(samplerMetalSlot.Index), Sampler: sampler},
	)
	postGroup := newBindGroup("post-process-source",
		gpu.BindGroupEntry{Binding: 0, TextureView: mainColor.CreateView()},
		gpu.BindGroupEntry{Binding: 0, Sampler: sampler},
	)
	if got := uniformMetalSlot.Kind; got != SelenaBindingBuffer {
		t.Fatalf("Selena uniform slot kind = %d, want buffer", got)
	}
	if got := selenaGroup.(*parityBindGroup).desc.Entries[0].Binding; got != int(uniformMetalSlot.Index) {
		t.Fatalf("Selena uniform bind uses Metal slot %d, mapped slot is %d", got, uniformMetalSlot.Index)
	}

	shadowView := shadowDepth.CreateView()
	mainColorView := mainColor.CreateView()
	mainDepthView := mainDepth.CreateView()
	surfaceView, err := device.AcquireSurfaceView(struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	encoder := device.CreateCommandEncoder()

	shadowPass := encoder.BeginRenderPass(gpu.RenderPassDesc{
		Label: "shadow",
		DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
			View: shadowView, DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore,
		},
	})
	shadowPass.SetPipeline(shadowPipeline)
	shadowPass.SetBindGroup(0, shadowGroup)
	shadowPass.SetVertexBuffer(0, meshVertices)
	shadowPass.SetIndexBuffer(meshIndices, gpu.IndexFormatUint32)
	shadowPass.DrawIndexed(36, 1, 0, 0, 0)
	shadowPass.End()

	mainPass := encoder.BeginRenderPass(gpu.RenderPassDesc{
		Label:            "main-lit-pbr",
		ColorAttachments: []gpu.RenderPassColorAttachment{{View: mainColorView, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore}},
		DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
			View: mainDepthView, DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore,
		},
	})
	mainPass.SetPipeline(litPipeline)
	mainPass.SetBindGroup(0, selenaGroup)
	mainPass.SetBindGroup(1, materialGroup)
	mainPass.SetVertexBuffer(0, meshVertices)
	mainPass.SetIndexBuffer(meshIndices, gpu.IndexFormatUint32)
	mainPass.DrawIndexed(36, 1, 0, 0, 0)
	mainPass.End()

	postPass := encoder.BeginRenderPass(gpu.RenderPassDesc{
		Label:            "post-process-fullscreen",
		ColorAttachments: []gpu.RenderPassColorAttachment{{View: surfaceView, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore}},
	})
	postPass.SetPipeline(postPipeline)
	postPass.SetBindGroup(0, postGroup)
	postPass.Draw(3, 1, 0, 0)
	postPass.End()
	commandBuffer := encoder.Finish()
	device.Queue().Submit(commandBuffer)

	// Explicit teardown mirrors the renderer's ownership boundary; surface
	// views are acquired per frame and are released with the submitted command.
	for _, resource := range []interface{ Destroy() }{
		shadowUniforms, meshVertices, meshIndices, selenaUniforms,
		shadowDepth, mainColor, mainDepth, albedo, sampler,
		shadowPipeline, litPipeline, postPipeline,
		shadowGroup, selenaGroup, materialGroup, postGroup,
	} {
		resource.Destroy()
	}
	device.Destroy()
	commands, events, teardownErr := driver.result()
	if teardownErr != nil {
		t.Fatalf("Metal frame submission or resource teardown failed: %v", teardownErr)
	}
	return paritySceneFrame{commands: commands, events: events, uniformMetalSlot: uniformMetalSlot.Index}
}

var _ gpu.Device = (*parityMetalRecorder)(nil)
var _ gpu.Queue = (*parityMetalQueue)(nil)
var _ gpu.Buffer = (*parityBuffer)(nil)
var _ gpu.Texture = (*parityTexture)(nil)
var _ gpu.Sampler = (*paritySampler)(nil)
var _ gpu.RenderPipeline = (*parityPipeline)(nil)
var _ gpu.BindGroup = (*parityBindGroup)(nil)
var _ gpu.CommandEncoder = (*parityCommandEncoder)(nil)
var _ gpu.RenderPassEncoder = (*parityRenderPass)(nil)
var _ gpu.CommandBuffer = (*parityCommandBuffer)(nil)
var _ gpu.TextureView = (*parityTextureView)(nil)
