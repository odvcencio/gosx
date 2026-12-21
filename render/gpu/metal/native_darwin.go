//go:build darwin && !ios && (amd64 || arm64)

package metal

import (
	"fmt"

	"m31labs.dev/gosx/render/gpu"
)

// NewDarwinNativeHost returns the built-in desktop Metal host. The host never
// substitutes synthetic adapter data: until the Metal framework entry points
// are available to the process, Probe and Open return ErrUnavailable.
func NewDarwinNativeHost() NativeHost { return darwinNativeHost{} }

type darwinNativeHost struct{}

func (darwinNativeHost) Probe() (Capabilities, error) {
	return Capabilities{}, fmt.Errorf("%w: Metal framework device probing is unavailable in this build", ErrUnavailable)
}

func (darwinNativeHost) Open() (gpu.Device, Capabilities, error) {
	return nil, Capabilities{}, fmt.Errorf("%w: Metal framework device creation is unavailable in this build", ErrUnavailable)
}

// nativeDevice is the concrete GPU-facing shape used by the Darwin host. It is
// deliberately not returned until a real MTLDevice has been acquired. Every
// constructor rejects use without that measured native device rather than
// manufacturing resources or baseline capabilities.
type nativeDevice struct {
	queue *nativeQueue
}

var _ gpu.Device = (*nativeDevice)(nil)

func (d *nativeDevice) Queue() gpu.Queue {
	if d == nil {
		return nil
	}
	return d.queue
}
func (*nativeDevice) PreferredSurfaceFormat() gpu.TextureFormat { return gpu.FormatUndefined }
func (*nativeDevice) CreateBuffer(gpu.BufferDesc) (gpu.Buffer, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateTexture(gpu.TextureDesc) (gpu.Texture, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateSampler(gpu.SamplerDesc) (gpu.Sampler, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateShaderModule(gpu.ShaderDesc) (gpu.ShaderModule, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateRenderPipeline(gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateComputePipeline(gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateBindGroup(gpu.BindGroupDesc) (gpu.BindGroup, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) CreateCommandEncoder() gpu.CommandEncoder { return nil }
func (*nativeDevice) AcquireSurfaceView(gpu.Surface) (gpu.TextureView, error) {
	return nil, ErrUnavailable
}
func (*nativeDevice) OnLost(callback func(reason, message string)) {
	if callback != nil {
		callback("unavailable", "native Metal device is not initialized")
	}
}
func (*nativeDevice) Destroy() {}

// nativeQueue is only present on an initialized nativeDevice. It is a no-op
// placeholder to satisfy the interface in this unavailable-only implementation;
// no host path can expose it to callers.
type nativeQueue struct{}

var _ gpu.Queue = (*nativeQueue)(nil)

func (*nativeQueue) WriteBuffer(gpu.Buffer, int, []byte)                       {}
func (*nativeQueue) WriteTexture(gpu.Texture, []byte, int, int, int)           {}
func (*nativeQueue) WriteTextureLevel(gpu.Texture, int, []byte, int, int, int) {}
func (*nativeQueue) WriteTextureLevelLayer(gpu.Texture, int, int, []byte, int, int, int, int) {
}
func (*nativeQueue) Submit(...gpu.CommandBuffer) {}
