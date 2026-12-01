package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/gpu"
)

type testWave2BProducerPass struct {
	frames []uint64
}

func (p *testWave2BProducerPass) ID() string               { return "wave2b.producer" }
func (p *testWave2BProducerPass) Phase() compute.PassPhase { return compute.PhaseAfterCull }
func (p *testWave2BProducerPass) Record(ctx compute.PassContext) error {
	p.frames = append(p.frames, ctx.Frame)
	tex, err := ctx.Device.CreateTexture(gpu.TextureDesc{
		Label:  "wave2b.elio.tex",
		Width:  4,
		Height: 4,
		Format: gpu.FormatRGBA16Float,
		Usage:  gpu.TextureUsageStorageBinding | gpu.TextureUsageTextureBinding,
	})
	if err != nil {
		return err
	}
	view := tex.CreateView()
	ctx.Publish(compute.GPUResource{
		Name:        "gosx:elio:sim:field",
		Texture:     tex,
		TextureView: view,
		Role:        compute.RoleStorageTexture,
		Access:      compute.ReadWrite,
	})
	return nil
}

type testWave2BConsumerPass struct {
	resolvedFrames []uint64
	sawTexture     bool
}

func (p *testWave2BConsumerPass) ID() string               { return "wave2b.consumer" }
func (p *testWave2BConsumerPass) Phase() compute.PassPhase { return compute.PhaseBeforeMain }
func (p *testWave2BConsumerPass) Record(ctx compute.PassContext) error {
	if ctx.Resolve == nil {
		return nil
	}
	res, ok := ctx.Resolve("gosx:elio:sim:field")
	if ok && res.Role == compute.RoleStorageTexture && res.Texture != nil && res.TextureView != nil {
		p.sawTexture = true
		p.resolvedFrames = append(p.resolvedFrames, ctx.Frame)
	}
	return nil
}

func TestExternalComputePassFrameCounterAndTextureResolve(t *testing.T) {
	producer := &testWave2BProducerPass{}
	consumer := &testWave2BConsumerPass{}
	d := newFakeDevice()
	r, err := New(Config{
		Device:                d,
		Surface:               fakeSurface{},
		ExternalComputePasses: []compute.ExternalComputePass{producer, consumer},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer r.Destroy()

	b := engine.RenderBundle{Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100}}
	if err := r.Frame(b, 320, 240, 0.016); err != nil {
		t.Fatalf("Frame 1: %v", err)
	}
	if err := r.Frame(b, 320, 240, 0.032); err != nil {
		t.Fatalf("Frame 2: %v", err)
	}
	if len(producer.frames) != 2 || producer.frames[0] != 1 || producer.frames[1] != 2 {
		t.Fatalf("producer ctx.Frame = %v, want [1 2]", producer.frames)
	}
	if !consumer.sawTexture {
		t.Fatal("consumer did not resolve published RoleStorageTexture with Texture/TextureView")
	}
	if len(consumer.resolvedFrames) != 2 || consumer.resolvedFrames[0] != 1 || consumer.resolvedFrames[1] != 2 {
		t.Fatalf("consumer resolvedFrames = %v, want [1 2]", consumer.resolvedFrames)
	}
}
