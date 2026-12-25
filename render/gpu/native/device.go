// Package native renders GoSX scenes on the desktop's own GPU. It implements
// render/gpu.Device over the pure-Go github.com/gogpu/wgpu library, which
// drives Direct3D 12 on Windows, Vulkan on Linux and Metal on macOS, and
// accepts the WGSL that render/bundle writes on all three.
//
// The caller owns the window. Open takes its handle as a SurfaceTarget, and
// package render/gpu/native/window opens a plain window that supplies one.
//
// No physical Intel Mac has been tested, only GitHub's virtual one.
package native

import (
	"errors"
	"fmt"
	"runtime"
	"slices"
	"sync"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

const surfaceFormat = gpu.FormatBGRA8Unorm

// SurfaceTarget names the native window that a Device draws to. The window
// must stay open until Device.Destroy returns.
type SurfaceTarget struct {
	native   wgpu.SurfaceTargetUnsafe
	headless bool
	set      bool
}

// Win32Target draws to a Windows HWND.
func Win32Target(hinstance, hwnd uintptr) SurfaceTarget {
	return SurfaceTarget{native: wgpu.SurfaceTargetFromWindowsHWND(hinstance, hwnd), set: hwnd != 0}
}

// XlibTarget draws to an X11 window. display is the Display* that owns it.
func XlibTarget(display, window uintptr) SurfaceTarget {
	return SurfaceTarget{native: wgpu.SurfaceTargetFromXlibWindow(display, window), set: display != 0 && window != 0}
}

// WaylandTarget draws to a wl_surface* that belongs to the wl_display*.
func WaylandTarget(display, surface uintptr) SurfaceTarget {
	return SurfaceTarget{native: wgpu.SurfaceTargetFromWaylandSurface(display, surface), set: display != 0 && surface != 0}
}

// MetalLayerTarget draws to a CAMetalLayer*.
func MetalLayerTarget(layer uintptr) SurfaceTarget {
	return SurfaceTarget{native: wgpu.SurfaceTargetFromMetalLayer(layer), set: layer != 0}
}

// HeadlessTarget draws without a window. It works only with BackendSoftware.
func HeadlessTarget() SurfaceTarget { return SurfaceTarget{headless: true, set: true} }

// Backend is the system graphics API that a Device uses.
type Backend int

const (
	// BackendDefault is Direct3D 12 on Windows, Vulkan on Linux and Metal on
	// macOS.
	BackendDefault Backend = iota
	BackendD3D12
	BackendVulkan
	BackendMetal
	// BackendSoftware runs the shaders on the CPU, with no graphics driver. It
	// is for tests: it is far too slow to present frames to a person.
	BackendSoftware
)

func (b Backend) String() string {
	if api, ok := backends[b]; ok {
		return api.name
	}
	return fmt.Sprintf("Backend(%d)", int(b))
}

var backends = map[Backend]struct {
	name string
	mask gputypes.Backends
	kind gputypes.Backend
}{
	BackendD3D12:    {"D3D12", gputypes.BackendsDX12, gputypes.BackendDX12},
	BackendVulkan:   {"Vulkan", gputypes.BackendsVulkan, gputypes.BackendVulkan},
	BackendMetal:    {"Metal", gputypes.BackendsMetal, gputypes.BackendMetal},
	BackendSoftware: {"Software", gputypes.BackendsSoftware, gputypes.BackendSoftware},
}

func defaultBackend(goos string) (Backend, error) {
	switch goos {
	case "windows":
		return BackendD3D12, nil
	case "linux":
		return BackendVulkan, nil
	case "darwin":
		return BackendMetal, nil
	}
	return BackendDefault, fmt.Errorf("native GPU on %s: %w", goos, gpu.ErrUnsupported)
}

// Options selects the GPU.
type Options struct {
	Backend Backend
	// AllowCPU accepts an adapter that runs on the processor, such as Mesa's
	// llvmpipe or Windows' WARP. Without it Open fails on a machine that has
	// no GPU, instead of drawing slowly with no warning.
	AllowCPU bool
}

// Device draws to one native window. Use it from the goroutine that created
// it, except for Err and for the work given to Background.
type Device struct {
	backend   Backend
	instance  *wgpu.Instance
	adapter   *wgpu.Adapter
	device    *wgpu.Device
	queue     queue
	window    *wgpu.Surface
	config    wgpu.SurfaceConfiguration
	frame     *wgpu.SurfaceTexture
	frameView *wgpu.TextureView

	depthLayers map[*wgpu.TextureView]*depthLayer

	captureNext   bool
	captureTarget *texture
	captureBlit   *renderPipeline

	mu  sync.Mutex
	err error
}

var _ gpu.Device = (*Device)(nil)
var _ gpu.TextureFormatSupporter = (*Device)(nil)
var _ gpu.BackgroundDevice = (*Device)(nil)

// Open starts the GPU for a native window. Call Resize before the first frame.
func Open(target SurfaceTarget, options Options) (_ *Device, err error) {
	backend := options.Backend
	if backend == BackendDefault {
		if backend, err = defaultBackend(runtime.GOOS); err != nil {
			return nil, err
		}
	}
	api, known := backends[backend]
	if !known || !target.set || target.headless != (backend == BackendSoftware) {
		return nil, fmt.Errorf("open %v: missing window or wrong window kind: %w", backend, gpu.ErrInvalidDesc)
	}
	d := &Device{backend: backend}
	defer func() {
		if err != nil {
			d.Destroy()
			err = fmt.Errorf("open %v: %w", backend, err)
		}
	}()
	d.instance, err = wgpu.CreateInstance(&wgpu.InstanceDescriptor{Backends: api.mask})
	if err != nil {
		return nil, err
	}
	if target.headless {
		d.window, err = d.instance.CreateSurfaceFromTarget(wgpu.HeadlessSurfaceTarget{})
	} else {
		d.window, err = d.instance.CreateSurfaceUnsafe(target.native)
	}
	if err != nil {
		return nil, err
	}
	d.adapter, err = d.instance.RequestAdapter(&wgpu.RequestAdapterOptions{
		CompatibleSurface: d.window, PowerPreference: gputypes.PowerPreferenceHighPerformance,
	})
	if err != nil {
		return nil, err
	}
	info := d.AdapterInfo()
	if info.Backend != api.kind {
		return nil, fmt.Errorf("adapter %q uses %v: %w", info.Name, info.Backend, gpu.ErrUnsupported)
	}
	if info.DeviceType == gputypes.DeviceTypeCPU && !options.AllowCPU && backend != BackendSoftware {
		return nil, fmt.Errorf("%q is a software renderer, and Options.AllowCPU is off: %w", info.Name, gpu.ErrUnsupported)
	}
	caps := d.adapter.GetSurfaceCapabilities(d.window)
	if caps == nil || !slices.Contains(caps.Formats, textureFormat(surfaceFormat)) {
		return nil, fmt.Errorf("window surface does not support BGRA8: %w", gpu.ErrUnsupported)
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

// Backend reports the graphics API in use.
func (d *Device) Backend() Backend { return d.backend }

func (d *Device) Queue() gpu.Queue { return &d.queue }

// Background builds shaders beside the frames. Direct3D 12 needs it most, because
// Microsoft's compiler takes seconds for a large shader.
func (d *Device) Background(work func()) { go work() }

// FrameMustBeComplete reports whether CaptureNextFrame asked for the next frame. Its
// picture must not lack an effect whose shaders are still being built.
func (d *Device) FrameMustBeComplete() bool { return d.captureNext }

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
		return nil, fmt.Errorf("window surface is not configured: %w", gpu.ErrInvalidDesc)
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
	if errors.Is(err, wgpu.ErrSurfaceOutdated) {
		// The window changed after Resize saw it. Vulkan reports that here and
		// needs the swapchain rebuilt; the other systems scale the old one.
		config := d.config
		if err = d.window.Configure(d.device, &config); err == nil {
			d.frame, _, err = d.window.GetCurrentTexture()
		}
	}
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
		return fmt.Errorf("no frame to present: %w", gpu.ErrInvalidDesc)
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
