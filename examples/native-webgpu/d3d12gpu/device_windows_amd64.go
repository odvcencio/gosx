// Package d3d12gpu adapts the GoGPU D3D12 device to the GoSX bundle renderer.
package d3d12gpu

import (
	"fmt"
	"slices"
	"sync"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

const surfaceFormat = gpu.FormatBGRA8Unorm

type Device struct {
	instance  *wgpu.Instance
	adapter   *wgpu.Adapter
	device    *wgpu.Device
	queue     queue
	window    *wgpu.Surface
	config    wgpu.SurfaceConfiguration
	frame     *wgpu.SurfaceTexture
	frameView *wgpu.TextureView

	captureNext   bool
	captureTarget *texture
	captureBlit   *renderPipeline

	mu  sync.Mutex
	err error
}

var _ gpu.Device = (*Device)(nil)
var _ gpu.TextureFormatSupporter = (*Device)(nil)

func Open(hwnd, hinstance uintptr) (_ *Device, err error) {
	d := &Device{}
	defer func() {
		if err != nil {
			d.Destroy()
		}
	}()
	d.instance, err = wgpu.CreateInstance(&wgpu.InstanceDescriptor{Backends: gputypes.BackendsDX12})
	if err != nil {
		return nil, err
	}
	d.window, err = d.instance.CreateSurface(hinstance, hwnd)
	if err != nil {
		return nil, err
	}
	d.adapter, err = d.instance.RequestAdapter(&wgpu.RequestAdapterOptions{
		CompatibleSurface: d.window, PowerPreference: gputypes.PowerPreferenceHighPerformance,
	})
	if err != nil {
		return nil, err
	}
	if info := d.AdapterInfo(); info.Backend != gputypes.BackendDX12 || info.DeviceType == gputypes.DeviceTypeCPU {
		return nil, fmt.Errorf("expected a hardware D3D12 adapter, got %+v", info)
	}
	caps := d.adapter.GetSurfaceCapabilities(d.window)
	if caps == nil || !slices.Contains(caps.Formats, textureFormat(surfaceFormat)) {
		return nil, fmt.Errorf("D3D12 surface does not support BGRA8: %w", gpu.ErrUnsupported)
	}
	d.device, err = d.adapter.RequestDevice(nil)
	if err != nil {
		return nil, err
	}
	d.device.SetUncapturedErrorCallback(func(err *wgpu.GPUError) {
		d.record(err)
	})
	d.queue = queue{owner: d, native: d.device.Queue()}
	d.config = wgpu.SurfaceConfiguration{
		Format:      textureFormat(surfaceFormat),
		Usage:       gputypes.TextureUsageRenderAttachment,
		PresentMode: gputypes.PresentModeFifo,
		AlphaMode:   gputypes.CompositeAlphaModeOpaque,
	}
	return d, nil
}

func (d *Device) Queue() gpu.Queue { return &d.queue }

func (d *Device) PreferredSurfaceFormat() gpu.TextureFormat { return surfaceFormat }

func (d *Device) AdapterInfo() gputypes.AdapterInfo { return d.adapter.Info() }

func (d *Device) Surface() gpu.Surface { return d.window }

func (d *Device) OnLost(callback func(reason, message string)) {
	if callback == nil {
		d.device.SetLostCallback(nil)
		return
	}
	d.device.SetLostCallback(func(info wgpu.DeviceLostInfo) {
		callback(fmt.Sprint(info.Reason), info.Message)
	})
}

// Err reports the first backend error from operations whose GoSX interface
// does not return errors, such as command recording and queue submission.
func (d *Device) Err() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.err
}

func (d *Device) record(err error) {
	if err == nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.err == nil {
		d.err = err
	}
}

func (d *Device) Resize(width, height int) error {
	if width <= 0 || height <= 0 {
		return fmt.Errorf("surface size %dx%d: %w", width, height, gpu.ErrInvalidDesc)
	}
	if d.config.Width == uint32(width) && d.config.Height == uint32(height) {
		return nil
	}
	d.discardFrame()
	config := d.config
	config.Width, config.Height = uint32(width), uint32(height)
	if err := d.window.Configure(d.device, &config); err != nil {
		return err
	}
	d.config = config
	return nil
}

func (d *Device) AcquireSurfaceView(surface gpu.Surface) (gpu.TextureView, error) {
	if surface != d.window || d.config.Width == 0 {
		return nil, fmt.Errorf("D3D12 surface is not configured: %w", gpu.ErrInvalidDesc)
	}
	if err := d.Err(); err != nil {
		return nil, err
	}
	if d.captureNext {
		return d.captureView()
	}
	if err := d.acquireBackbuffer(); err != nil {
		return nil, err
	}
	return d.frameView, nil
}

func (d *Device) acquireBackbuffer() error {
	if d.frameView != nil {
		return nil
	}
	var err error
	d.frame, _, err = d.window.GetCurrentTexture()
	if err != nil {
		return err
	}
	d.frameView, err = d.frame.CreateView(nil)
	if err != nil {
		d.discardFrame()
	}
	return err
}

func (d *Device) Present() error {
	if err := d.Err(); err != nil {
		d.discardFrame()
		return err
	}
	if d.captureTarget != nil {
		defer d.releaseCaptureTarget()
		if err := d.blitCapture(); err != nil {
			d.discardFrame()
			return err
		}
	}
	if d.frame == nil {
		return fmt.Errorf("no D3D12 frame to present: %w", gpu.ErrInvalidDesc)
	}
	d.frameView.Release()
	d.frameView = nil
	frame := d.frame
	d.frame = nil
	return d.window.Present(frame)
}

func (d *Device) discardFrame() {
	d.releaseCaptureTarget()
	if d.frameView != nil {
		d.frameView.Release()
		d.frameView = nil
	}
	if d.frame != nil {
		d.window.DiscardTexture()
		d.frame = nil
	}
}

func (d *Device) Destroy() {
	d.discardFrame()
	if d.captureBlit != nil {
		d.captureBlit.Destroy()
		d.captureBlit = nil
	}
	if d.window != nil {
		d.window.Unconfigure()
		d.window.Release()
		d.window = nil
	}
	if d.device != nil {
		d.device.Release()
		d.device = nil
	}
	if d.adapter != nil {
		d.adapter.Release()
		d.adapter = nil
	}
	if d.instance != nil {
		d.instance.Release()
		d.instance = nil
	}
}
