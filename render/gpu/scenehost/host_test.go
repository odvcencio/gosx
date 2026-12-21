package scenehost

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math"
	"sync"
	"testing"

	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
	"m31labs.dev/gosx/scene"
)

func triangleScene() scene.SceneIR {
	return scene.SceneIR{Objects: []scene.ObjectIR{{
		ID: "triangle", Color: "#e04020",
		Vertices: &scene.MeshVertices{
			Positions: []float64{-0.8, -0.7, 0, 0.8, -0.7, 0, 0, 0.8, 0},
			Indices:   []uint32{0, 1, 2}, Count: 3,
		},
	}}}
}

func TestUniformBlockStd140AlignmentAndPacking(t *testing.T) {
	block, err := BuildSelenaUniformBlock(ShaderBindingSpec{Fields: []ShaderBindingField{
		{Name: "roughness", Type: ShaderFloat, Values: []float32{0.5}},
		{Name: "normal", Type: ShaderVec3, Values: []float32{1, 2, 3}},
		{Name: "transform", Type: ShaderMat3, Values: []float32{1, 2, 3, 4, 5, 6, 7, 8, 9}},
		{Name: "baseColor", Type: ShaderVec4, Values: []float32{0.1, 0.2, 0.3, 1}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if block.Size() != 96 {
		t.Fatalf("std140 block size = %d, want 96", block.Size())
	}
	for name, want := range map[string]int{"roughness": 0, "normal": 16, "transform": 32, "baseColor": 80} {
		got, ok := block.Offset(name)
		if !ok || got != want {
			t.Fatalf("offset(%q) = %d, %v; want %d", name, got, ok, want)
		}
		if got%4 != 0 {
			t.Fatalf("offset(%q) is not 4-byte aligned: %d", name, got)
		}
	}
	data := make([]byte, block.Size())
	if err := block.PackInto(data); err != nil {
		t.Fatal(err)
	}
	if got := math.Float32frombits(binary.LittleEndian.Uint32(data[16:])); got != 1 {
		t.Fatalf("normal.x = %v", got)
	}
	if got := math.Float32frombits(binary.LittleEndian.Uint32(data[48:])); got != 4 {
		t.Fatalf("mat3 second column x = %v", got)
	}
	if !bytes.Equal(data[28:32], []byte{0, 0, 0, 0}) {
		t.Fatalf("vec3 padding is not zero: %v", data[28:32])
	}
	if got := testing.AllocsPerRun(100, func() {
		if err := block.PackInto(data); err != nil {
			panic(err)
		}
	}); got != 0 {
		t.Fatalf("PackInto allocates %v times", got)
	}
}

func TestHeadlessSceneFrameIsDeterministic(t *testing.T) {
	device, surface := headless.New(48, 48)
	view, err := device.AcquireSurfaceView(surface)
	if err != nil {
		t.Fatal(err)
	}
	host, err := New(device, Config{
		Width: 48, Height: 48, ClearColor: gpu.Color{R: 0.1, G: 0.2, B: 0.3, A: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer host.Destroy()
	if err := host.UploadScene(triangleScene()); err != nil {
		t.Fatal(err)
	}
	stats, err := host.RenderFrame(&view)
	if err != nil {
		t.Fatal(err)
	}
	if stats.DrawCalls != 1 || stats.Triangles != 1 || stats.Passes != 1 || stats.UniformBytes != 80 {
		t.Fatalf("unexpected frame stats: %+v", stats)
	}
	if stats.BackendFormat != gpu.FormatRGBA8Unorm {
		t.Fatalf("unexpected output format: %v", stats.BackendFormat)
	}
	first := append([]byte(nil), device.Framebuffer().Pix...)
	if !bytes.ContainsFunc(first, func(r rune) bool { return r != 0 }) {
		t.Fatal("headless frame produced only zero RGBA bytes")
	}
	if _, err := host.RenderFrame(&view); err != nil {
		t.Fatal(err)
	}
	second := append([]byte(nil), device.Framebuffer().Pix...)
	if !bytes.Equal(first, second) {
		t.Fatal("identical scene frames produced different RGBA output")
	}
}

func TestRecordingBackendsEncodeSameCommandsAndDestroyCleanly(t *testing.T) {
	makeHost := func() (*Host, *recordingDevice) {
		device := newRecordingDevice()
		host, err := New(device, Config{Width: 16, Height: 16, EnablePostProcess: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := host.UploadScene(triangleScene()); err != nil {
			t.Fatal(err)
		}
		device.events = nil
		return host, device
	}
	firstHost, first := makeHost()
	secondHost, second := makeHost()
	var wg sync.WaitGroup
	for _, pair := range []struct {
		host   *Host
		device *recordingDevice
	}{{firstHost, first}, {secondHost, second}} {
		wg.Add(1)
		go func(host *Host) {
			defer wg.Done()
			stats, err := host.RenderFrame(nil)
			if err != nil {
				t.Error(err)
				return
			}
			if stats.DrawCalls != 1 || stats.Triangles != 1 || stats.Passes != 2 {
				t.Errorf("unexpected frame stats: %+v", stats)
			}
		}(pair.host)
	}
	wg.Wait()
	if fmt.Sprint(first.events) != fmt.Sprint(second.events) {
		t.Fatalf("backend command streams differ:\n%v\n%v", first.events, second.events)
	}
	if len(first.events) == 0 {
		t.Fatal("recording device saw no commands")
	}
	firstHost.Destroy()
	firstDestroyed := first.destroyedResources
	firstHost.Destroy()
	secondHost.Destroy()
	if firstDestroyed == 0 || first.destroyedResources != firstDestroyed {
		t.Fatalf("Destroy did not release resources exactly once: before=%d after=%d", firstDestroyed, first.destroyedResources)
	}
	if _, err := firstHost.RenderFrame(nil); err == nil {
		t.Fatal("RenderFrame succeeded after Destroy")
	}
	if err := firstHost.UploadScene(triangleScene()); err == nil {
		t.Fatal("UploadScene succeeded after Destroy")
	}
}

func TestSceneWithoutInlineVerticesUsesFallback(t *testing.T) {
	device, surface := headless.New(8, 8)
	view, err := device.AcquireSurfaceView(surface)
	if err != nil {
		t.Fatal(err)
	}
	host, err := New(device, Config{Width: 8, Height: 8})
	if err != nil {
		t.Fatal(err)
	}
	defer host.Destroy()
	if err := host.UploadScene(scene.SceneIR{Objects: []scene.ObjectIR{{ID: "box", Kind: "box"}}}); err != nil {
		t.Fatal(err)
	}
	stats, err := host.RenderFrame(&view)
	if err != nil {
		t.Fatal(err)
	}
	if stats.DrawCalls != 1 || stats.Triangles != 1 {
		t.Fatalf("fallback geometry not drawn: %+v", stats)
	}
}

// The recording backend intentionally implements only the public gpu.Device
// protocol. It keeps resource lifetime and command-order evidence for the host.
type recordingDevice struct {
	events             []string
	destroyedResources int
	queue              recordingQueue
}

func newRecordingDevice() *recordingDevice {
	d := &recordingDevice{}
	d.queue.device = d
	return d
}
func (d *recordingDevice) Queue() gpu.Queue                          { return &d.queue }
func (d *recordingDevice) PreferredSurfaceFormat() gpu.TextureFormat { return gpu.FormatRGBA8Unorm }
func (d *recordingDevice) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	return &recordingBuffer{device: d, size: desc.Size, usage: desc.Usage}, nil
}
func (d *recordingDevice) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	return &recordingTexture{device: d, width: desc.Width, height: desc.Height, format: desc.Format}, nil
}
func (d *recordingDevice) CreateSampler(gpu.SamplerDesc) (gpu.Sampler, error) {
	return &recordingSampler{device: d}, nil
}
func (d *recordingDevice) CreateShaderModule(gpu.ShaderDesc) (gpu.ShaderModule, error) {
	return &recordingShader{device: d}, nil
}
func (d *recordingDevice) CreateRenderPipeline(gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	return &recordingPipeline{device: d}, nil
}
func (d *recordingDevice) CreateComputePipeline(gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	return nil, nil
}
func (d *recordingDevice) CreateBindGroup(gpu.BindGroupDesc) (gpu.BindGroup, error) {
	return &recordingBindGroup{device: d}, nil
}
func (d *recordingDevice) CreateCommandEncoder() gpu.CommandEncoder {
	return &recordingEncoder{device: d}
}
func (d *recordingDevice) AcquireSurfaceView(gpu.Surface) (gpu.TextureView, error) {
	return &recordingView{}, nil
}
func (d *recordingDevice) OnLost(func(string, string)) {}
func (d *recordingDevice) Destroy()                    {}

type recordingQueue struct{ device *recordingDevice }

func (q *recordingQueue) WriteBuffer(gpu.Buffer, int, []byte) {
	q.device.events = append(q.device.events, "write-buffer")
}
func (*recordingQueue) WriteTexture(gpu.Texture, []byte, int, int, int)                          {}
func (*recordingQueue) WriteTextureLevel(gpu.Texture, int, []byte, int, int, int)                {}
func (*recordingQueue) WriteTextureLevelLayer(gpu.Texture, int, int, []byte, int, int, int, int) {}
func (q *recordingQueue) Submit(...gpu.CommandBuffer) {
	q.device.events = append(q.device.events, "submit")
}

type recordingBuffer struct {
	device *recordingDevice
	size   int
	usage  gpu.BufferUsage
}

func (b *recordingBuffer) Size() int                     { return b.size }
func (b *recordingBuffer) Usage() gpu.BufferUsage        { return b.usage }
func (b *recordingBuffer) ReadAsync(int) ([]byte, error) { return nil, nil }
func (b *recordingBuffer) Destroy()                      { b.device.destroyedResources++ }

type recordingTexture struct {
	device        *recordingDevice
	width, height int
	format        gpu.TextureFormat
}

func (t *recordingTexture) Width() int                                         { return t.width }
func (t *recordingTexture) Height() int                                        { return t.height }
func (t *recordingTexture) Format() gpu.TextureFormat                          { return t.format }
func (t *recordingTexture) CreateView() gpu.TextureView                        { return &recordingView{} }
func (t *recordingTexture) CreateViewDesc(gpu.TextureViewDesc) gpu.TextureView { return t.CreateView() }
func (t *recordingTexture) CreateLayerView(int) gpu.TextureView                { return t.CreateView() }
func (t *recordingTexture) Destroy()                                           { t.device.destroyedResources++ }

type recordingView struct{}
type recordingSampler struct{ device *recordingDevice }

func (s *recordingSampler) Destroy() { s.device.destroyedResources++ }

type recordingShader struct{ device *recordingDevice }

func (s *recordingShader) Destroy() { s.device.destroyedResources++ }

type recordingLayout struct{}
type recordingPipeline struct{ device *recordingDevice }

func (p *recordingPipeline) GetBindGroupLayout(int) gpu.BindGroupLayout { return &recordingLayout{} }
func (p *recordingPipeline) Destroy()                                   { p.device.destroyedResources++ }

type recordingBindGroup struct{ device *recordingDevice }

func (b *recordingBindGroup) Destroy() { b.device.destroyedResources++ }

type recordingEncoder struct{ device *recordingDevice }

func (e *recordingEncoder) BeginRenderPass(desc gpu.RenderPassDesc) gpu.RenderPassEncoder {
	e.device.events = append(e.device.events, "begin:"+desc.Label)
	return &recordingPass{device: e.device}
}
func (*recordingEncoder) BeginComputePass() gpu.ComputePassEncoder { return nil }
func (*recordingEncoder) CopyTextureToBuffer(gpu.TextureCopyInfo, gpu.BufferCopyInfo, int, int, int) {
}
func (e *recordingEncoder) Finish() gpu.CommandBuffer {
	e.device.events = append(e.device.events, "finish")
	return struct{}{}
}

type recordingPass struct{ device *recordingDevice }

func (p *recordingPass) SetPipeline(gpu.RenderPipeline) {
	p.device.events = append(p.device.events, "pipeline")
}
func (p *recordingPass) SetBindGroup(int, gpu.BindGroup) {
	p.device.events = append(p.device.events, "bind-group")
}
func (p *recordingPass) SetVertexBuffer(int, gpu.Buffer) {
	p.device.events = append(p.device.events, "vertex-buffer")
}
func (p *recordingPass) SetIndexBuffer(gpu.Buffer, gpu.IndexFormat) {
	p.device.events = append(p.device.events, "index-buffer")
}
func (p *recordingPass) Draw(int, int, int, int) { p.device.events = append(p.device.events, "draw") }
func (p *recordingPass) DrawIndexed(int, int, int, int, int) {
	p.device.events = append(p.device.events, "draw-indexed")
}
func (p *recordingPass) DrawIndirect(gpu.Buffer, int) {
	p.device.events = append(p.device.events, "draw-indirect")
}
func (p *recordingPass) End() { p.device.events = append(p.device.events, "end-pass") }

var _ gpu.Device = (*recordingDevice)(nil)
var _ gpu.TextureView = (*recordingView)(nil)
