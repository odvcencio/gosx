// Package vulkan provides a pure-Go, cgo-free deterministic command recorder
// for render/gpu. Its built-in RecordingDriver records commands but does not
// execute Vulkan calls. Until Vulkan loader entry points are bound, Open on
// Linux returns a LoaderError wrapping gpu.ErrUnsupported; other platforms
// return gpu.ErrUnsupported directly.
package vulkan

import (
	"fmt"
	"math"
	"sync"

	"m31labs.dev/gosx/render/gpu"
)

// Driver executes completed command streams. Implementations must copy commands
// before returning if they retain them. A nil driver selects the built-in
// deterministic recording driver.
type Driver interface {
	Submit(commands []CommandRecord) error
}

// Backend is an alias for callers that think of the implementation as a backend.
type Backend = Driver

// RecordingDriver is a deterministic, concurrency-safe command sink suitable
// for tests and hosts that do not have physical Vulkan hardware.
type RecordingDriver struct {
	mu          sync.Mutex
	submissions [][]CommandRecord
	err         error
}

func NewRecordingDriver() *RecordingDriver { return &RecordingDriver{} }

func (r *RecordingDriver) Submit(commands []CommandRecord) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.submissions = append(r.submissions, cloneCommandRecords(commands))
	return r.err
}

// Submissions returns a deep copy of all streams passed to Submit.
func (r *RecordingDriver) Submissions() [][]CommandRecord {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([][]CommandRecord, len(r.submissions))
	for i := range r.submissions {
		out[i] = cloneCommandRecords(r.submissions[i])
	}
	return out
}

// SetError configures a stable submission error for failure-path tests.
func (r *RecordingDriver) SetError(err error) {
	r.mu.Lock()
	r.err = err
	r.mu.Unlock()
}

// Device is a race-safe in-memory GPU device with CPU-side resources and
// deterministic command recording through its Driver. The default
// RecordingDriver records command streams but does not execute Vulkan calls;
// this pure-Go, cgo-free package has no bound Vulkan loader entry points yet.
type Device struct {
	mu        sync.RWMutex
	destroyed bool
	lost      bool
	lostWhy   string
	lostMsg   string
	callbacks []func(string, string)
	driver    Driver
	queue     *queue
	nextID    uint64
	lastErr   error
}

var _ gpu.Device = (*Device)(nil)
var _ gpu.TextureFormatSupporter = (*Device)(nil)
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

// NewDevice constructs a pure-Go, in-memory GPU device. A nil Driver selects
// the deterministic RecordingDriver, which records commands without executing
// Vulkan calls or binding loader entry points.
func NewDevice(driver Driver) *Device {
	if driver == nil {
		driver = NewRecordingDriver()
	}
	d := &Device{driver: driver}
	d.queue = &queue{device: d}
	return d
}

// New is a shorthand for NewDevice(nil).
func New() *Device { return NewDevice(nil) }

func (d *Device) alive() bool {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return !d.destroyed && !d.lost
}

func (d *Device) resourceID() uint64 {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.nextID++
	return d.nextID
}

func (d *Device) Queue() gpu.Queue                          { return d.queue }
func (d *Device) PreferredSurfaceFormat() gpu.TextureFormat { return gpu.FormatBGRA8Unorm }

func (d *Device) SupportsTextureFormat(f gpu.TextureFormat) bool { return validTextureFormat(f) }

func (d *Device) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	const known = gpu.BufferUsageVertex | gpu.BufferUsageIndex | gpu.BufferUsageUniform | gpu.BufferUsageStorage | gpu.BufferUsageCopyDst | gpu.BufferUsageCopySrc | gpu.BufferUsageIndirect | gpu.BufferUsageMapRead | gpu.BufferUsageMapWrite
	if desc.Size <= 0 || desc.Usage == gpu.BufferUsageNone || desc.Usage&^known != 0 ||
		(desc.Usage.Has(gpu.BufferUsageMapRead) && desc.Usage&^(gpu.BufferUsageMapRead|gpu.BufferUsageCopyDst) != 0) ||
		(desc.Usage.Has(gpu.BufferUsageMapWrite) && desc.Usage&^(gpu.BufferUsageMapWrite|gpu.BufferUsageCopySrc) != 0) ||
		(desc.Usage.Has(gpu.BufferUsageMapRead) && desc.Usage.Has(gpu.BufferUsageMapWrite)) {
		return nil, invalid("invalid buffer size or usage")
	}
	return &buffer{device: d, id: d.resourceID(), size: desc.Size, usage: desc.Usage, data: make([]byte, desc.Size)}, nil
}

func (d *Device) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	if desc.Width <= 0 || desc.Height <= 0 || !validTextureFormat(desc.Format) || desc.Usage == gpu.TextureUsageNone {
		return nil, invalid("invalid texture dimensions, format, or usage")
	}
	const known = gpu.TextureUsageCopySrc | gpu.TextureUsageCopyDst | gpu.TextureUsageTextureBinding | gpu.TextureUsageStorageBinding | gpu.TextureUsageRenderAttachment
	if desc.Usage&^known != 0 || desc.DepthOrArrayLayers < 0 || desc.Dimension < gpu.TextureDimensionUndefined || desc.Dimension > gpu.TextureDimension3D {
		return nil, invalid("invalid texture usage or dimension")
	}
	layers := desc.DepthOrArrayLayers
	if layers == 0 {
		layers = 1
	}
	if desc.SampleCount < 0 || (desc.SampleCount > 1 && desc.SampleCount != 2 && desc.SampleCount != 4 && desc.SampleCount != 8) {
		return nil, invalid("unsupported sample count")
	}
	if desc.MipLevelCount < 0 || desc.MipLevelCount > maxMipLevels(desc.Width, desc.Height, layers) {
		return nil, invalid("invalid mip level count")
	}
	if desc.Format.HasDepth() && desc.Usage.Has(gpu.TextureUsageStorageBinding) {
		return nil, invalid("depth texture cannot be a storage texture")
	}
	desc.DepthOrArrayLayers = layers
	return &texture{device: d, id: d.resourceID(), desc: desc}, nil
}

func (d *Device) CreateSampler(desc gpu.SamplerDesc) (gpu.Sampler, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	if !validFilter(desc.MagFilter) || !validFilter(desc.MinFilter) || !validFilter(desc.MipmapFilter) ||
		!validAddress(desc.AddressU) || !validAddress(desc.AddressV) || !validAddress(desc.AddressW) ||
		desc.Compare < gpu.CompareAlways || desc.Compare > gpu.CompareNotEqual {
		return nil, invalid("invalid sampler descriptor")
	}
	return &sampler{device: d, id: d.resourceID()}, nil
}

func (d *Device) CreateShaderModule(desc gpu.ShaderDesc) (gpu.ShaderModule, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	return newShaderModule(d, desc)
}

func (d *Device) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	return createRenderPipeline(d, desc)
}

func (d *Device) CreateComputePipeline(desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	return createComputePipeline(d, desc)
}

func (d *Device) CreateBindGroup(desc gpu.BindGroupDesc) (gpu.BindGroup, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	if len(desc.Entries) == 0 {
		return nil, invalid("bind group must contain at least one entry")
	}
	var layout *bindGroupLayout
	if desc.Layout != nil {
		var ok bool
		layout, ok = desc.Layout.(*bindGroupLayout)
		if !ok || layout == nil || layout.device != d || layout.isDestroyed() {
			return nil, invalid("bind group layout is not live on this device")
		}
	}
	entries := make([]gpu.BindGroupEntry, len(desc.Entries))
	seen := make(map[int]struct{}, len(desc.Entries))
	for i, entry := range desc.Entries {
		if entry.Binding < 0 {
			return nil, invalid("negative bind group binding")
		}
		if _, exists := seen[entry.Binding]; exists {
			return nil, invalid("duplicate bind group binding")
		}
		seen[entry.Binding] = struct{}{}
		resources := 0
		if entry.Buffer != nil {
			resources++
		}
		if entry.TextureView != nil {
			resources++
		}
		if entry.Sampler != nil {
			resources++
		}
		if resources != 1 {
			return nil, invalid("bind group entry must contain exactly one resource")
		}
		if entry.Buffer != nil {
			b, ok := entry.Buffer.(*buffer)
			if !ok || b == nil || b.device != d || b.isDestroyed() || entry.Offset < 0 || entry.Offset > b.size || entry.Size < 0 || (entry.Size != 0 && entry.Size > b.size-entry.Offset) {
				return nil, invalid("invalid or foreign bind group buffer")
			}
			if !b.usage.Has(gpu.BufferUsageUniform) && !b.usage.Has(gpu.BufferUsageStorage) {
				return nil, invalid("bind group buffer lacks uniform or storage usage")
			}
		}
		if entry.TextureView != nil {
			v, ok := entry.TextureView.(*textureView)
			if !ok || v == nil || v.device != d || v.isDestroyed() {
				return nil, invalid("invalid or foreign bind group texture view")
			}
			if !v.texture.desc.Usage.Has(gpu.TextureUsageTextureBinding) && !v.texture.desc.Usage.Has(gpu.TextureUsageStorageBinding) {
				return nil, invalid("bind group texture lacks binding usage")
			}
		}
		if entry.Sampler != nil {
			s, ok := entry.Sampler.(*sampler)
			if !ok || s == nil || s.device != d || s.isDestroyed() {
				return nil, invalid("invalid or foreign bind group sampler")
			}
		}
		entries[i] = entry
	}
	return &bindGroup{device: d, id: d.resourceID(), layout: layout, entries: entries}, nil
}

func (d *Device) CreateCommandEncoder() gpu.CommandEncoder {
	return &commandEncoder{device: d, uses: make(map[uint64]AccessType)}
}

func (d *Device) AcquireSurfaceView(gpu.Surface) (gpu.TextureView, error) {
	if !d.alive() {
		return nil, gpu.ErrDeviceLost
	}
	return nil, gpu.ErrUnsupported
}

// OnLost registers a callback. Callbacks added after loss receive the existing
// notification immediately.
func (d *Device) OnLost(callback func(reason, message string)) {
	if callback == nil {
		return
	}
	d.mu.Lock()
	if d.lost {
		reason, message := d.lostWhy, d.lostMsg
		d.mu.Unlock()
		callback(reason, message)
		return
	}
	if !d.destroyed {
		d.callbacks = append(d.callbacks, callback)
	}
	d.mu.Unlock()
}

// ReportLost marks the device lost and delivers the notification exactly once.
func (d *Device) ReportLost(reason, message string) {
	d.mu.Lock()
	if d.lost || d.destroyed {
		d.mu.Unlock()
		return
	}
	d.lost, d.lostWhy, d.lostMsg = true, reason, message
	callbacks := append([]func(string, string){}, d.callbacks...)
	d.callbacks = nil
	d.mu.Unlock()
	for _, callback := range callbacks {
		callback(reason, message)
	}
}

// Destroy invalidates the device. It is safe to call more than once.
func (d *Device) Destroy() {
	d.mu.Lock()
	d.destroyed = true
	d.callbacks = nil
	d.mu.Unlock()
}

// LastError returns the most recent asynchronous queue/driver error.
func (d *Device) LastError() error {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.lastErr
}

func (d *Device) setLastError(err error) { d.mu.Lock(); d.lastErr = err; d.mu.Unlock() }

func invalid(message string) error { return fmt.Errorf("vulkan: %s: %w", message, gpu.ErrInvalidDesc) }
func unsupported(message string) error {
	return fmt.Errorf("vulkan: %s: %w", message, gpu.ErrUnsupported)
}
func validTextureFormat(f gpu.TextureFormat) bool {
	return f > gpu.FormatUndefined && f <= gpu.FormatR32Uint
}
func validFilter(f gpu.FilterMode) bool { return f >= gpu.FilterNearest && f <= gpu.FilterLinear }
func validAddress(a gpu.AddressMode) bool {
	return a >= gpu.AddressClampToEdge && a <= gpu.AddressMirrorRepeat
}

func maxMipLevels(w, h, depth int) int {
	m := w
	if h > m {
		m = h
	}
	if depth > m {
		m = depth
	}
	return int(math.Floor(math.Log2(float64(m)))) + 1
}

type resourceState struct {
	mu        sync.RWMutex
	destroyed bool
}

func (s *resourceState) isDestroyed() bool { s.mu.RLock(); defer s.mu.RUnlock(); return s.destroyed }
func (s *resourceState) destroy()          { s.mu.Lock(); s.destroyed = true; s.mu.Unlock() }

type buffer struct {
	resourceState
	device *Device
	id     uint64
	size   int
	usage  gpu.BufferUsage
	data   []byte
}

func (b *buffer) Size() int              { return b.size }
func (b *buffer) Usage() gpu.BufferUsage { return b.usage }
func (b *buffer) Destroy()               { b.destroy() }
func (b *buffer) ReadAsync(size int) ([]byte, error) {
	if !b.device.alive() || b.isDestroyed() {
		return nil, gpu.ErrDeviceLost
	}
	if !b.usage.Has(gpu.BufferUsageMapRead) {
		return nil, unsupported("buffer was not created for map read")
	}
	if size < 0 || size > b.size {
		return nil, invalid("read size is outside the buffer")
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	return append([]byte(nil), b.data[:size]...), nil
}

type texture struct {
	resourceState
	device *Device
	id     uint64
	desc   gpu.TextureDesc
}

func (t *texture) Width() int                  { return t.desc.Width }
func (t *texture) Height() int                 { return t.desc.Height }
func (t *texture) Format() gpu.TextureFormat   { return t.desc.Format }
func (t *texture) CreateView() gpu.TextureView { return t.CreateViewDesc(gpu.TextureViewDesc{}) }
func (t *texture) CreateViewDesc(desc gpu.TextureViewDesc) gpu.TextureView {
	if !t.device.alive() || t.isDestroyed() {
		return nil
	}
	if desc.Format != gpu.FormatUndefined && desc.Format != t.desc.Format {
		return nil
	}
	mips := desc.MipLevelCount
	if mips == 0 {
		mips = 1
	}
	layers := desc.ArrayLayerCount
	if layers == 0 {
		layers = t.desc.DepthOrArrayLayers
	}
	if desc.BaseMipLevel < 0 || desc.BaseMipLevel >= effectiveMips(t.desc) || desc.MipLevelCount < 0 || mips > effectiveMips(t.desc)-desc.BaseMipLevel ||
		desc.BaseArrayLayer < 0 || desc.BaseArrayLayer >= t.desc.DepthOrArrayLayers || layers > t.desc.DepthOrArrayLayers-desc.BaseArrayLayer || desc.ArrayLayerCount < 0 || desc.Dimension < gpu.TextureViewDimensionUndefined || desc.Dimension > gpu.TextureViewDimension3D {
		return nil
	}
	return &textureView{device: t.device, id: t.device.resourceID(), texture: t, desc: desc}
}
func (t *texture) CreateLayerView(layer int) gpu.TextureView {
	if layer < 0 || layer >= t.desc.DepthOrArrayLayers {
		return nil
	}
	return t.CreateViewDesc(gpu.TextureViewDesc{BaseArrayLayer: layer, ArrayLayerCount: 1, Dimension: gpu.TextureViewDimension2D})
}
func (t *texture) Destroy() { t.destroy() }
func effectiveMips(desc gpu.TextureDesc) int {
	if desc.MipLevelCount == 0 {
		return 1
	}
	return desc.MipLevelCount
}

type textureView struct {
	resourceState
	device  *Device
	id      uint64
	texture *texture
	desc    gpu.TextureViewDesc
}

func (v *textureView) isDestroyed() bool {
	return v.resourceState.isDestroyed() || v.texture.isDestroyed()
}

type sampler struct {
	resourceState
	device *Device
	id     uint64
}

func (s *sampler) Destroy() { s.destroy() }

type bindGroup struct {
	resourceState
	device  *Device
	id      uint64
	layout  *bindGroupLayout
	entries []gpu.BindGroupEntry
}

func (b *bindGroup) Destroy() { b.destroy() }
func (b *bindGroup) live() bool {
	if !b.device.alive() || b.isDestroyed() {
		return false
	}
	for _, entry := range b.entries {
		switch {
		case entry.Buffer != nil:
			if entry.Buffer.(*buffer).isDestroyed() {
				return false
			}
		case entry.TextureView != nil:
			if entry.TextureView.(*textureView).isDestroyed() {
				return false
			}
		case entry.Sampler != nil:
			if entry.Sampler.(*sampler).isDestroyed() {
				return false
			}
		}
	}
	return true
}
