package headless

import (
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"math"
	"strings"
	"sync"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/internal/litmaps"
)

// ComputeExecutor is the interface for a CPU-side implementation of a named
// compute pipeline. RegisterComputeExecutor associates a ComputeExecutor with a
// pipeline label so that DispatchWorkgroups/DispatchWorkgroupsIndirect can
// invoke real compute logic for that label in headless tests.
//
// Exec receives the full bind-group map (slot → BindGroup) and the workgroup
// dispatch dimensions. For DispatchWorkgroupsIndirect the dimensions are (0,0,0)
// — the executor is expected to derive its own count from the bound buffers
// (e.g. from the input buffer's lastWriteSize).
type ComputeExecutor interface {
	Exec(bindGroups map[int]*BindGroup, x, y, z int)
}

// Device is a pure-Go gpu.Device whose "swap chain" is a CPU-backed RGBA
// image. Use New to construct one; the returned Surface represents the
// framebuffer and should be passed into render/bundle.Config.Surface.
type Device struct {
	framebuffer      *image.RGBA
	width            int
	height           int
	queue            *Queue
	surface          *Surface
	computeExecutors map[string]ComputeExecutor
	postExecutors    sync.Map // render pass label -> PostExecutor
}

// New creates a headless device targeting a width×height RGBA framebuffer.
// Initial framebuffer contents are transparent black.
func New(width, height int) (*Device, *Surface) {
	if width <= 0 {
		width = 1
	}
	if height <= 0 {
		height = 1
	}
	fb := image.NewRGBA(image.Rect(0, 0, width, height))
	d := &Device{
		framebuffer: fb,
		width:       width,
		height:      height,
	}
	d.queue = &Queue{device: d}
	d.surface = &Surface{device: d}
	return d, d.surface
}

// RegisterComputeExecutor registers exec as the CPU implementation for pipelines
// whose Label matches label. Additive: unregistered labels keep today's
// no-op/built-in behaviour; existing headless tests are unaffected.
func (d *Device) RegisterComputeExecutor(label string, exec ComputeExecutor) {
	if d.computeExecutors == nil {
		d.computeExecutors = make(map[string]ComputeExecutor)
	}
	d.computeExecutors[label] = exec
}

// Framebuffer returns the backing RGBA image. Callers should copy bytes
// before mutating; the returned image aliases the live framebuffer.
func (d *Device) Framebuffer() *image.RGBA { return d.framebuffer }

// Encode as PNG / JPG / etc. lives at the call site; this package stays
// format-agnostic to keep its dependency surface minimal.

// Queue implements gpu.Queue.
type Queue struct {
	device *Device
}

// Surface is the headless "swap chain" — a handle pointing back at the
// Device's framebuffer.
type Surface struct {
	device *Device
}

// Satisfaction of gpu.Device ------------------------------------------------

func (d *Device) Queue() gpu.Queue { return d.queue }

// PreferredSurfaceFormat returns the linear Unorm format, matching the
// preferred canvas format a real WebGPU device reports. render/bundle
// encodes sRGB in software for a non-sRGB surface (when SRGBColors is on),
// so advertising sRGB here instead would skip that encoding while this
// backend stored raw linear bytes — darkening SRGBColors frames. Explicit
// sRGB textures still encode on store (see encodesSRGB in postfx.go).
func (d *Device) PreferredSurfaceFormat() gpu.TextureFormat { return gpu.FormatRGBA8Unorm }
func (d *Device) SupportsTextureFormat(format gpu.TextureFormat) bool {
	switch format {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB,
		gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB,
		gpu.FormatRGBA16Float, gpu.FormatRGBA32Float,
		gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm,
		gpu.FormatDepth16Unorm, gpu.FormatDepth24Plus,
		gpu.FormatDepth24PlusStencil8, gpu.FormatDepth32Float,
		gpu.FormatR32Uint:
		return true
	default:
		return false
	}
}

func (d *Device) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	return &Buffer{size: desc.Size, usage: desc.Usage, label: desc.Label,
		data: make([]byte, desc.Size)}, nil
}

func (d *Device) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	w, h := desc.Width, desc.Height
	if w <= 0 || h <= 0 || desc.DepthOrArrayLayers < 0 || desc.MipLevelCount < 0 {
		return nil, errors.New("headless: invalid texture dimensions")
	}
	layers, mips := max(1, desc.DepthOrArrayLayers), max(1, desc.MipLevelCount)
	// A single software image must fit the address space, including all
	// layers, optional RGBA conversion storage, and the full mip chain.
	// Check divisions before products so malformed dimensions cannot wrap.
	const maxBytes = 256 << 20
	if w > 16384 || h > 16384 || layers > 16384 {
		return nil, errors.New("headless: texture dimension exceeds 16384")
	}
	if mips > 32 {
		return nil, errors.New("headless: too many mip levels")
	}
	shared := desc.Format == gpu.FormatRGBA8Unorm || desc.Format == gpu.FormatRGBA8UnormSRGB
	remaining := maxBytes
	for level := 0; level < mips; level++ {
		lw, lh := mipSize(w, h, level)
		bpp := bytesPerPixel(desc.Format)
		if desc.Format.HasDepth() && level == 0 {
			bpp += 4
		}
		if bpp > 0 && lw > remaining/bpp/lh/layers {
			return nil, errors.New("headless: texture exceeds allocation limit")
		}
		remaining -= lw * lh * layers * bpp
		if !desc.Format.HasDepth() && !shared {
			if lw > remaining/4/lh {
				return nil, errors.New("headless: RGBA conversion exceeds allocation limit")
			}
			remaining -= lw * lh * 4
		}
	}
	t := &Texture{width: w, height: h, layers: layers, format: desc.Format, mipLevels: mips}
	t.dimension = desc.Dimension
	if t.dimension == gpu.TextureDimensionUndefined {
		t.dimension = gpu.TextureDimension2D
	}
	if bpp := bytesPerPixel(desc.Format); bpp > 0 {
		t.mipData = make([][]byte, mips)
		for level := 0; level < mips; level++ {
			lw, lh := mipSize(w, h, level)
			t.mipData[level] = make([]byte, lw*lh*layers*bpp)
		}
		t.data = t.mipData[0]
	}
	if !desc.Format.HasDepth() {
		t.mipRGBA = make([][]byte, mips)
		for level := 0; level < mips; level++ {
			lw, lh := mipSize(w, h, level)
			if shared {
				size := lw * lh * 4
				t.mipRGBA[level] = t.mipData[level][:size:size]
			} else {
				t.mipRGBA[level] = make([]byte, lw*lh*4)
			}
		}
		t.rgba = t.mipRGBA[0]
	} else {
		t.depth = make([]float32, w*h*layers)
	}
	return t, nil
}

func (d *Device) CreateSampler(gpu.SamplerDesc) (gpu.Sampler, error) {
	return &Sampler{}, nil
}

func (d *Device) CreateShaderModule(gpu.ShaderDesc) (gpu.ShaderModule, error) {
	return &ShaderModule{}, nil
}

func (d *Device) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	return &RenderPipeline{desc: desc}, nil
}

func (d *Device) CreateComputePipeline(desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	return &ComputePipeline{desc: desc}, nil
}

func (d *Device) CreateBindGroup(desc gpu.BindGroupDesc) (gpu.BindGroup, error) {
	return &BindGroup{desc: desc}, nil
}

func (d *Device) CreateCommandEncoder() gpu.CommandEncoder {
	return &CommandEncoder{device: d}
}

// AcquireSurfaceView returns a view that, when used as a color attachment,
// writes clears into the backing framebuffer.
func (d *Device) AcquireSurfaceView(s gpu.Surface) (gpu.TextureView, error) {
	_ = s
	return &SurfaceView{device: d}, nil
}

func (d *Device) OnLost(func(string, string)) {
	// Headless is never lost — it's a Go slice.
}

func (d *Device) Destroy() {}

// Queue -------------------------------------------------------------------

func (q *Queue) WriteBuffer(b gpu.Buffer, offset int, data []byte) {
	buf, ok := b.(*Buffer)
	if !ok || buf == nil {
		return
	}
	if offset < 0 || offset+len(data) > len(buf.data) {
		return
	}
	copy(buf.data[offset:], data)
	buf.lastWriteOffset = offset
	buf.lastWriteSize = len(data)
	buf.writeGeneration++
}

// WriteTexture blits raw bytes into a Texture. The headless backend keeps
// both exact texture bytes and a display-oriented RGBA cache so render pass
// clears, texture readbacks, and the bundle present pass can be exercised
// without a real rasterizer.
func (q *Queue) WriteTexture(t gpu.Texture, data []byte, bytesPerRow, width, height int) {
	q.WriteTextureLevel(t, 0, data, bytesPerRow, width, height)
}

func (q *Queue) WriteTextureLevel(t gpu.Texture, mipLevel int, data []byte, bytesPerRow, width, height int) {
	q.WriteTextureLevelLayer(t, mipLevel, 0, data, bytesPerRow, height, width, height)
}

func (q *Queue) WriteTextureLevelLayer(t gpu.Texture, mipLevel, layer int, data []byte, bytesPerRow, rowsPerImage, width, height int) {
	tex, ok := t.(*Texture)
	if !ok || tex == nil {
		return
	}
	if bytesPerRow <= 0 || rowsPerImage <= 0 || width <= 0 || height <= 0 || mipLevel < 0 || mipLevel >= tex.mipLevels || layer < 0 {
		return
	}
	tex.lastWriteSize = bytesPerRow * rowsPerImage
	tex.lastWriteMipLevel = mipLevel
	bpp := bytesPerPixel(tex.format)
	if bpp == 0 {
		return
	}
	lw, lh := mipSize(tex.width, tex.height, mipLevel)
	dst := tex.levelData(mipLevel)
	copyW := min(width, lw)
	copyH := min(height, lh)
	layer = textureLayer(tex, layer)
	for y := 0; y < copyH; y++ {
		srcOff := y * bytesPerRow
		dstOff := ((layer*lh + y) * lw) * bpp
		if srcOff >= len(data) || dstOff >= len(dst) {
			continue
		}
		rowBytes := min(copyW*bpp, len(data)-srcOff, len(dst)-dstOff)
		copy(dst[dstOff:min(dstOff+rowBytes, len(dst))], data[srcOff:srcOff+rowBytes])
	}
	if tex.format != gpu.FormatRGBA8Unorm && tex.format != gpu.FormatRGBA8UnormSRGB {
		tex.refreshRGBALevel(mipLevel)
	}
}

func (q *Queue) Submit(...gpu.CommandBuffer) {
	// Command execution happens eagerly in the encoder so Submit is a
	// no-op here. When the sibling rasterizer lands, real draw calls get
	// deferred until Submit batches them.
}

// Buffer, Texture, Sampler, etc. -----------------------------------------

type Buffer struct {
	size            int
	usage           gpu.BufferUsage
	label           string
	data            []byte
	lastWriteOffset int
	lastWriteSize   int
	// writeGeneration counts the Queue.WriteBuffer calls this buffer has taken.
	// It is the only invalidation key a decode cache needs, and lightCache below
	// is the one such cache. See decodeSceneLightsCached.
	writeGeneration uint64
	lightCache      []sceneLight
	lightCacheGen   uint64
	lightCacheAt    int
	lanes           []float32 // of a buffer that only the kernels of oceanfft.go use
}

func (b *Buffer) Size() int              { return b.size }
func (b *Buffer) Usage() gpu.BufferUsage { return b.usage }
func (b *Buffer) Destroy()               {}
func (b *Buffer) ReadAsync(size int) ([]byte, error) {
	out := make([]byte, size)
	copy(out, b.data)
	return out, nil
}

// Data returns a direct (mutable) view of the buffer's backing bytes.
// Executors registered via Device.RegisterComputeExecutor use this to
// read input data and write output data without a copy.
func (b *Buffer) Data() []byte { return b.data }

// LastWriteSize returns the byte count of the last Queue.WriteBuffer call.
// Executors use this to determine how many instances were actually written
// when the buffer was allocated larger than needed.
func (b *Buffer) LastWriteSize() int { return b.lastWriteSize }

type Texture struct {
	width, height     int
	layers            int
	mipLevels         int
	dimension         gpu.TextureDimension
	format            gpu.TextureFormat
	lastWriteSize     int
	lastWriteMipLevel int
	data              []byte
	mipData           [][]byte
	rgba              []byte
	mipRGBA           [][]byte
	depth             []float32
	waves             []waveLevel // of a texture that only the kernels of oceanfft.go write
}

func (t *Texture) Width() int                  { return t.width }
func (t *Texture) Height() int                 { return t.height }
func (t *Texture) Format() gpu.TextureFormat   { return t.format }
func (t *Texture) CreateView() gpu.TextureView { return &TextureView{owner: t, layer: -1} }
func (t *Texture) CreateViewDesc(desc gpu.TextureViewDesc) gpu.TextureView {
	return &TextureView{owner: t, layer: textureViewLayer(desc), desc: desc}
}
func (t *Texture) CreateLayerView(layer int) gpu.TextureView {
	return t.CreateViewDesc(gpu.TextureViewDesc{
		Dimension:       gpu.TextureViewDimension2D,
		BaseArrayLayer:  layer,
		ArrayLayerCount: 1,
	})
}
func (t *Texture) Destroy() {}

// SampleTexelFloat32 decodes the texel at (level, layer, x, y) as linear RGBA float32.
func (t *Texture) SampleTexelFloat32(level, layer, x, y int) ([4]float32, bool) {
	if t == nil || level < 0 || level >= t.mipLevels {
		return [4]float32{}, false
	}
	layers := max(1, t.layers)
	if layer < 0 || layer >= layers {
		return [4]float32{}, false
	}
	lw, lh := mipSize(t.width, t.height, level)
	if x < 0 || x >= lw || y < 0 || y >= lh {
		return [4]float32{}, false
	}
	bpp := bytesPerPixel(t.format)
	if bpp <= 0 {
		return [4]float32{}, false
	}
	data := t.levelData(level)
	off := ((layer*lh+y)*lw + x) * bpp
	if off < 0 || off+bpp > len(data) {
		return [4]float32{}, false
	}
	switch t.format {
	case gpu.FormatRGBA16Float:
		if bpp < 8 {
			return [4]float32{}, false
		}
		return [4]float32{
			halfToFloat32(binary.LittleEndian.Uint16(data[off:])),
			halfToFloat32(binary.LittleEndian.Uint16(data[off+2:])),
			halfToFloat32(binary.LittleEndian.Uint16(data[off+4:])),
			halfToFloat32(binary.LittleEndian.Uint16(data[off+6:])),
		}, true
	case gpu.FormatRGBA32Float:
		if bpp < 16 {
			return [4]float32{}, false
		}
		return [4]float32{
			math.Float32frombits(binary.LittleEndian.Uint32(data[off:])),
			math.Float32frombits(binary.LittleEndian.Uint32(data[off+4:])),
			math.Float32frombits(binary.LittleEndian.Uint32(data[off+8:])),
			math.Float32frombits(binary.LittleEndian.Uint32(data[off+12:])),
		}, true
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB:
		if bpp < 4 {
			return [4]float32{}, false
		}
		return [4]float32{float32(data[off]) / 255, float32(data[off+1]) / 255, float32(data[off+2]) / 255, float32(data[off+3]) / 255}, true
	case gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB:
		if bpp < 4 {
			return [4]float32{}, false
		}
		return [4]float32{float32(data[off+2]) / 255, float32(data[off+1]) / 255, float32(data[off]) / 255, float32(data[off+3]) / 255}, true
	default:
		return [4]float32{}, false
	}
}

func (t *Texture) levelData(level int) []byte {
	if t == nil || level < 0 {
		return nil
	}
	if level == 0 && len(t.data) > 0 {
		return t.data
	}
	if level < len(t.mipData) {
		return t.mipData[level]
	}
	return nil
}

func (t *Texture) levelRGBA(level int) []byte {
	if t == nil || level < 0 {
		return nil
	}
	if level == 0 && len(t.rgba) > 0 {
		return t.rgba
	}
	if level < len(t.mipRGBA) {
		return t.mipRGBA[level]
	}
	return nil
}

type TextureView struct {
	owner *Texture
	layer int
	desc  gpu.TextureViewDesc
}

func textureViewLayer(desc gpu.TextureViewDesc) int {
	if desc.ArrayLayerCount == 1 {
		return desc.BaseArrayLayer
	}
	return -1
}

type SurfaceView struct{ device *Device }

type Sampler struct{}

func (s *Sampler) Destroy() {}

type ShaderModule struct{}

func (s *ShaderModule) Destroy() {}

type RenderPipeline struct {
	desc gpu.RenderPipelineDesc
}

func (p *RenderPipeline) GetBindGroupLayout(int) gpu.BindGroupLayout { return &BindGroupLayout{} }
func (p *RenderPipeline) Destroy()                                   {}

type ComputePipeline struct {
	desc gpu.ComputePipelineDesc
}

func (p *ComputePipeline) GetBindGroupLayout(int) gpu.BindGroupLayout { return &BindGroupLayout{} }
func (p *ComputePipeline) Destroy()                                   {}

type BindGroup struct {
	desc gpu.BindGroupDesc
}

func (b *BindGroup) Destroy() {}

// Desc returns the BindGroupDesc used to create this bind group. Executors
// registered via RegisterComputeExecutor use this to resolve bound buffers.
func (b *BindGroup) Desc() gpu.BindGroupDesc { return b.desc }

type BindGroupLayout struct{}

// CommandEncoder ---------------------------------------------------------

type CommandEncoder struct {
	device *Device
}

func (e *CommandEncoder) BeginRenderPass(desc gpu.RenderPassDesc) gpu.RenderPassEncoder {
	// For any color attachment with LoadOpClear targeting the surface,
	// fill the framebuffer with the clear color. Offscreen color textures
	// also retain their clear color so later readbacks or present passes
	// can observe the render target contents.
	for _, att := range desc.ColorAttachments {
		if att.LoadOp != gpu.LoadOpClear {
			continue
		}
		switch view := att.View.(type) {
		case *SurfaceView:
			fill(e.device.framebuffer, att.ClearValue)
		case *TextureView:
			clearTexture(view.attachedLevel(), att.ClearValue)
		}
	}
	if att := desc.DepthStencilAttachment; att != nil && att.DepthLoadOp == gpu.LoadOpClear {
		if view, ok := att.View.(*TextureView); ok {
			clearDepthView(view.owner, view.layer, att.DepthClearValue)
		}
	}
	return &RenderPassEncoder{device: e.device, desc: desc}
}

// attachedLevel returns the texture with the mip level of the view as its only level.
func (v *TextureView) attachedLevel() *Texture {
	level := v.desc.BaseMipLevel
	if v.owner == nil || level == 0 {
		return v.owner
	}
	return &Texture{format: v.owner.format, data: v.owner.levelData(level), rgba: v.owner.levelRGBA(level)}
}

func (e *CommandEncoder) BeginComputePass() gpu.ComputePassEncoder {
	return &ComputePassEncoder{device: e.device}
}

func (e *CommandEncoder) CopyTextureToBuffer(
	src gpu.TextureCopyInfo, dst gpu.BufferCopyInfo, w, h, d int) {
	tex, ok := src.Texture.(*Texture)
	buf, bufOK := dst.Buffer.(*Buffer)
	if !ok || !bufOK || tex == nil || buf == nil {
		return
	}
	bpp := bytesPerPixel(tex.format)
	if bpp == 0 || dst.BytesPerRow <= 0 || w <= 0 || h <= 0 {
		return
	}
	if d <= 0 {
		d = 1
	}
	level := src.MipLevel
	if level < 0 || level >= tex.mipLevels {
		return
	}
	levelW, levelH := mipSize(tex.width, tex.height, level)
	data := tex.levelData(level)
	rowsPerImage := dst.RowsPerImage
	if rowsPerImage <= 0 {
		rowsPerImage = h
	}
	// Each requested image advances one source layer and one
	// destination image stride (bytesPerRow * rowsPerImage), with
	// every offset bounds-checked before copying.
	for image := 0; image < d; image++ {
		srcLayer := src.Origin[2] + image
		if srcLayer < 0 || srcLayer >= tex.layers {
			continue
		}
		imageOffset := dst.Offset + image*dst.BytesPerRow*rowsPerImage
		for y := 0; y < h; y++ {
			sy := src.Origin[1] + y
			if sy < 0 || sy >= levelH {
				continue
			}
			for x := 0; x < w; x++ {
				sx := src.Origin[0] + x
				if sx < 0 || sx >= levelW {
					continue
				}
				srcOff := ((srcLayer*levelH+sy)*levelW + sx) * bpp
				dstOff := imageOffset + y*dst.BytesPerRow + x*bpp
				if srcOff < 0 || srcOff+bpp > len(data) ||
					dstOff < 0 || dstOff+bpp > len(buf.data) {
					continue
				}
				copy(buf.data[dstOff:dstOff+bpp], data[srcOff:srcOff+bpp])
			}
		}
	}
}

func (e *CommandEncoder) Finish() gpu.CommandBuffer { return &CommandBuffer{} }

type CommandBuffer struct{}

type RenderPassEncoder struct {
	device        *Device
	desc          gpu.RenderPassDesc
	pipeline      *RenderPipeline
	bindGroup     *BindGroup
	bindGroups    map[int]*BindGroup
	vertexBuffers map[int]*Buffer
	indexBuffer   *Buffer
	indexFormat   gpu.IndexFormat
}

func (r *RenderPassEncoder) SetPipeline(p gpu.RenderPipeline) {
	if pipeline, ok := p.(*RenderPipeline); ok {
		r.pipeline = pipeline
	}
}
func (r *RenderPassEncoder) SetBindGroup(slot int, bg gpu.BindGroup) {
	if group, ok := bg.(*BindGroup); ok {
		if r.bindGroups == nil {
			r.bindGroups = make(map[int]*BindGroup)
		}
		r.bindGroups[slot] = group
		if slot == 0 {
			r.bindGroup = group
		}
	}
}
func (r *RenderPassEncoder) SetVertexBuffer(slot int, b gpu.Buffer) {
	if buf, ok := b.(*Buffer); ok {
		if r.vertexBuffers == nil {
			r.vertexBuffers = make(map[int]*Buffer)
		}
		r.vertexBuffers[slot] = buf
	}
}

func (r *RenderPassEncoder) SetIndexBuffer(b gpu.Buffer, format gpu.IndexFormat) {
	buf, ok := b.(*Buffer)
	if !ok || buf == nil || (format != gpu.IndexFormatUint16 && format != gpu.IndexFormatUint32) {
		r.indexBuffer = nil
		r.indexFormat = format
		return
	}
	r.indexBuffer = buf
	r.indexFormat = format
}

func (r *RenderPassEncoder) Draw(vertexCount, instanceCount, firstVertex, firstInstance int) {
	// Dispatch built-in fullscreen passes and any registered CPU post programs.
	if r.bindGroup != nil {
		if dst, ok := r.postDestination(); ok {
			if r.desc.Label == "bundle.postfx.temporal" && r.resolveTemporal(dst) ||
				r.desc.Label == "bundle.reflections.trace" && r.traceReflections(dst) ||
				r.desc.Label == "bundle.occlusion.gather" && r.gatherOcclusion(dst) ||
				r.desc.Label == "bundle.occlusion.blend" && r.blendOcclusion(dst) ||
				r.desc.Label == "bundle.smaa.edges" && r.markEdges(dst) ||
				r.desc.Label == "bundle.smaa.weights" && r.weighEdges(dst) ||
				r.desc.Label == "bundle.motionBlur.velocity" && r.blurVelocity(dst) ||
				r.desc.Label == "bundle.motionBlur.tiles" && r.blurTiles(dst) ||
				r.desc.Label == "bundle.motionBlur.neighbors" && r.blurNeighbors(dst) ||
				r.desc.Label == "bundle.glass.level" && r.copyGlassLevel(dst) ||
				r.desc.Label == "bundle.ocean.mirror" && r.copyMirror(dst) ||
				r.desc.Label == "bundle.weighted.over" && r.layWeightedOver(dst) {
				return
			}
			if shade, custom := r.postFragment(dst); custom {
				shadeRows(dst, shade, 0, 1) // nobody promised that it runs on several goroutines
				return
			} else if shade != nil {
				runPostPass(dst, shade)
				return
			}
		}
	}
	if !isFullscreenCopyPass(r.desc.Label) || r.bindGroup == nil {
		r.rasterizeDraw(vertexCount, instanceCount, firstVertex, firstInstance, nil, 0)
		return
	}
	var src *Texture
	for _, entry := range r.bindGroup.desc.Entries {
		if entry.Binding != 0 {
			continue
		}
		if view, ok := entry.TextureView.(*TextureView); ok {
			src = view.owner
		}
		break
	}
	if src == nil {
		return
	}
	for _, att := range r.desc.ColorAttachments {
		if _, ok := att.View.(*SurfaceView); ok && att.StoreOp != gpu.StoreOpDiscard {
			copyTextureToFramebuffer(src, r.device.framebuffer)
			return
		}
		if view, ok := att.View.(*TextureView); ok && view.owner != nil && att.StoreOp != gpu.StoreOpDiscard {
			copyTextureToTexture(src, view.owner)
			return
		}
	}
}

// DrawIndexed pulls vertices from the original streams so the same index
// selects position, normal, UV, skin weights and vertex color.
func (r *RenderPassEncoder) DrawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance int) {
	if r.indexBuffer == nil || indexCount < 3 || instanceCount <= 0 || firstIndex < 0 || firstInstance < 0 {
		return
	}
	stride := 2
	switch r.indexFormat {
	case gpu.IndexFormatUint32:
		stride = 4
	case gpu.IndexFormatUint16:
	default:
		return
	}
	data := r.indexBuffer.data
	if len(data)%stride != 0 || firstIndex > len(data)/stride || indexCount > len(data)/stride-firstIndex {
		return
	}
	byteOffset := firstIndex * stride
	byteEnd := byteOffset + indexCount*stride
	r.rasterizeDraw(indexCount, instanceCount, baseVertex, firstInstance, data[byteOffset:byteEnd], stride)
}
func (r *RenderPassEncoder) DrawIndirect(b gpu.Buffer, offset int) {
	buf, ok := b.(*Buffer)
	if !ok || buf == nil || offset < 0 || offset+16 > len(buf.data) {
		return
	}
	vertexCount := int(binary.LittleEndian.Uint32(buf.data[offset : offset+4]))
	instanceCount := int(binary.LittleEndian.Uint32(buf.data[offset+4 : offset+8]))
	firstVertex := int(binary.LittleEndian.Uint32(buf.data[offset+8 : offset+12]))
	firstInstance := int(binary.LittleEndian.Uint32(buf.data[offset+12 : offset+16]))
	r.Draw(vertexCount, instanceCount, firstVertex, firstInstance)
}
func (r *RenderPassEncoder) End() {}

// If a fullscreen pass has no CPU implementation or lacks a required input,
// preserve the source image through the ping-pong chain.
func isFullscreenCopyPass(label string) bool {
	switch label {
	case "bundle.present", "bundle.present.compose", "bundle.fxaa311":
		return true
	}
	return strings.HasPrefix(label, "bundle.postfx.")
}

type ComputePassEncoder struct {
	device     *Device
	pipeline   *ComputePipeline
	bindGroups map[int]*BindGroup
}

func (c *ComputePassEncoder) SetPipeline(p gpu.ComputePipeline) {
	if pipeline, ok := p.(*ComputePipeline); ok {
		c.pipeline = pipeline
	}
}
func (c *ComputePassEncoder) SetBindGroup(slot int, bg gpu.BindGroup) {
	if group, ok := bg.(*BindGroup); ok {
		if c.bindGroups == nil {
			c.bindGroups = make(map[int]*BindGroup)
		}
		c.bindGroups[slot] = group
	}
}
func (c *ComputePassEncoder) DispatchWorkgroups(x, y, z int) {
	if c.pipeline == nil {
		return
	}
	bg := c.bindGroups[0]
	if bg == nil {
		return
	}
	if kernel, ok := strings.CutPrefix(c.pipeline.desc.Label, "bundle.ocean."); ok {
		runOceanKernel(kernel, bg, x)
		return
	}
	switch c.pipeline.desc.Label {
	case "bundle.cull":
		runCullFrustum(bg)
	case "bundle.particles.update":
		// The particle WGSL uses workgroup_size(64). Limit the CPU update
		// to the same logical invocation count the recorded dispatch asked
		// for; oversize buffers keep their untouched tail deterministic.
		runParticleUpdate(bg, max(0, x)*64)
	default:
		// Invoke a registered ComputeExecutor for this pipeline label, if any.
		if c.device != nil {
			if exec, ok := c.device.computeExecutors[c.pipeline.desc.Label]; ok {
				exec.Exec(c.bindGroups, x, y, z)
			}
		}
	}
}

// DispatchWorkgroupsIndirect approximates indirect dispatch in the CPU
// backend. The workgroup count lives in a GPU buffer this backend does not
// introspect, so only kernels that derive their own invocation count from the
// bound buffers run. runCullFrustum is one: it reads the instance count from
// the input buffer's last write size. Registered ComputeExecutors receive
// (0, 0, 0) for the workgroup dimensions and must do the same.
func (c *ComputePassEncoder) DispatchWorkgroupsIndirect(_ gpu.Buffer, _ int) {
	if c.pipeline == nil {
		return
	}
	bg := c.bindGroups[0]
	if bg == nil {
		return
	}
	switch c.pipeline.desc.Label {
	case "bundle.cull":
		runCullFrustum(bg)
	default:
		// Invoke a registered ComputeExecutor for this pipeline label, if any.
		// Pass (0,0,0) dims; the executor must use buffer state for its count.
		if c.device != nil {
			if exec, ok := c.device.computeExecutors[c.pipeline.desc.Label]; ok {
				exec.Exec(c.bindGroups, 0, 0, 0)
			}
		}
	}
}
func (c *ComputePassEncoder) End() {}

// fill paints the framebuffer with a clear color in sRGB-encoded bytes.
// Input color channels are already normalized 0..1.
func fill(img *image.RGBA, c gpu.Color) {
	r := uint8(clamp01(c.R) * 255)
	g := uint8(clamp01(c.G) * 255)
	b := uint8(clamp01(c.B) * 255)
	a := uint8(clamp01(c.A) * 255)
	col := color.RGBA{R: r, G: g, B: b, A: a}
	bounds := img.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			img.SetRGBA(x, y, col)
		}
	}
}

func clearTexture(t *Texture, c gpu.Color) {
	if t == nil {
		return
	}
	r := uint8(clamp01(c.R) * 255)
	g := uint8(clamp01(c.G) * 255)
	b := uint8(clamp01(c.B) * 255)
	a := uint8(clamp01(c.A) * 255)
	for i := 0; i+3 < len(t.rgba); i += 4 {
		t.rgba[i+0] = r
		t.rgba[i+1] = g
		t.rgba[i+2] = b
		t.rgba[i+3] = a
	}

	bpp := bytesPerPixel(t.format)
	if bpp == 0 || len(t.data) == 0 {
		return
	}
	switch t.format {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB:
		for i := 0; i+3 < len(t.data); i += bpp {
			t.data[i+0] = r
			t.data[i+1] = g
			t.data[i+2] = b
			t.data[i+3] = a
		}
	case gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB:
		for i := 0; i+3 < len(t.data); i += bpp {
			t.data[i+0] = b
			t.data[i+1] = g
			t.data[i+2] = r
			t.data[i+3] = a
		}
	case gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm:
		packed := packRGB10A2(r, g, b, a)
		for i := 0; i+3 < len(t.data); i += bpp {
			binary.LittleEndian.PutUint32(t.data[i:i+4], packed)
		}
	case gpu.FormatR32Uint:
		v := uint32(math.Round(clampNonNegative(c.R)))
		for i := 0; i+3 < len(t.data); i += bpp {
			binary.LittleEndian.PutUint32(t.data[i:i+4], v)
		}
	case gpu.FormatRGBA16Float: // a float target keeps values above one
		half := [4]uint16{
			float32ToHalf(float32(c.R)),
			float32ToHalf(float32(c.G)),
			float32ToHalf(float32(c.B)),
			float32ToHalf(float32(c.A)),
		}
		for i := 0; i+7 < len(t.data); i += bpp {
			binary.LittleEndian.PutUint16(t.data[i+0:i+2], half[0])
			binary.LittleEndian.PutUint16(t.data[i+2:i+4], half[1])
			binary.LittleEndian.PutUint16(t.data[i+4:i+6], half[2])
			binary.LittleEndian.PutUint16(t.data[i+6:i+8], half[3])
		}
	case gpu.FormatRGBA32Float:
		vals := [4]float32{
			float32(c.R),
			float32(c.G),
			float32(c.B),
			float32(c.A),
		}
		for i := 0; i+15 < len(t.data); i += bpp {
			for j, v := range vals {
				binary.LittleEndian.PutUint32(t.data[i+j*4:i+j*4+4], math.Float32bits(v))
			}
		}
	}
}

// clearDepthView fills one depth layer, or the whole texture when layer is
// negative, with a single depth value.
//
// The fill runs through repeatPattern instead of a per-texel loop because this is
// the hottest function in the whole backend. render/bundle clears three
// 2048-square shadow cascades on every frame, which is twelve million texels, and
// it does so whether or not the scene has a shadow caster. A CPU profile of an
// empty sixteen-pixel frame put 98.8 percent of all samples in this function.
func clearDepthView(t *Texture, layer int, depth float64) {
	if t == nil || !t.format.HasDepth() {
		return
	}
	v := float32(clamp01(depth))
	start, end := textureLayerRange(t, layer)
	if depthEnd := min(end, len(t.depth)); start < depthEnd {
		repeatFloat32(t.depth[start:depthEnd], v)
	}
	bpp := bytesPerPixel(t.format)
	if bpp == 0 || len(t.data) == 0 {
		return
	}
	dataStart := start * bpp
	dataEnd := end * bpp
	if layer < 0 {
		dataStart = 0
		dataEnd = len(t.data)
	}
	limit := min(dataEnd, len(t.data))
	if dataStart < 0 || dataStart+bpp > limit {
		return
	}
	// Round the span down to whole texels. The per-texel loop this replaced
	// stopped before a partial trailing texel, so keep that boundary exactly.
	region := t.data[dataStart : dataStart+((limit-dataStart)/bpp)*bpp]
	switch t.format {
	case gpu.FormatDepth16Unorm:
		binary.LittleEndian.PutUint16(region[:2], uint16(math.Round(float64(v*0xffff))))
	case gpu.FormatDepth24Plus, gpu.FormatDepth24PlusStencil8:
		binary.LittleEndian.PutUint32(region[:4], uint32(math.Round(float64(v*0x00ffffff))))
	case gpu.FormatDepth32Float:
		binary.LittleEndian.PutUint32(region[:4], math.Float32bits(v))
	default:
		return
	}
	repeatPattern(region, bpp)
}

// repeatPattern copies the first stride bytes of dst across the rest of dst. It
// doubles the written span each round, so the Go runtime serves the fill with
// memmove and it runs at memory bandwidth rather than one write per texel.
func repeatPattern(dst []byte, stride int) {
	if stride <= 0 || len(dst) <= stride {
		return
	}
	for filled := stride; filled < len(dst); {
		filled += copy(dst[filled:], dst[:filled])
	}
}

// repeatFloat32 fills dst with one value using the same doubling copy.
func repeatFloat32(dst []float32, value float32) {
	if len(dst) == 0 {
		return
	}
	dst[0] = value
	for filled := 1; filled < len(dst); {
		filled += copy(dst[filled:], dst[:filled])
	}
}

func copyTextureToFramebuffer(src *Texture, dst *image.RGBA) {
	if src == nil || dst == nil || len(src.rgba) == 0 {
		return
	}
	bounds := dst.Bounds()
	w := min(src.width, bounds.Dx())
	h := min(src.height, bounds.Dy())
	// The framebuffer is the non-sRGB surface (see PreferredSurfaceFormat),
	// so sources store verbatim; bundle's software encoding already happened
	// in the present pass when SRGBColors is on.
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			srcOff := (y*src.width + x) * 4
			dst.SetRGBA(bounds.Min.X+x, bounds.Min.Y+y, color.RGBA{
				R: src.rgba[srcOff+0],
				G: src.rgba[srcOff+1],
				B: src.rgba[srcOff+2],
				A: src.rgba[srcOff+3],
			})
		}
	}
}

func copyTextureToTexture(src, dst *Texture) {
	if src == nil || dst == nil || len(src.rgba) == 0 {
		return
	}
	w := min(src.width, dst.width)
	h := min(src.height, dst.height)
	// A linear source landing in an sRGB destination encodes on store, as
	// hardware would; every other pairing copies verbatim.
	encode := isSRGBFormat(dst.format) && !isSRGBFormat(src.format)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			srcOff := (y*src.width + x) * 4
			col := color.RGBA{
				R: src.rgba[srcOff+0],
				G: src.rgba[srcOff+1],
				B: src.rgba[srcOff+2],
				A: src.rgba[srcOff+3],
			}
			if encode {
				col.R = srgbEncodeByte(col.R)
				col.G = srgbEncodeByte(col.G)
				col.B = srgbEncodeByte(col.B)
			}
			writeTextureRGBA(dst, -1, x, y, col)
			if src.format == gpu.FormatRGBA16Float && dst.format == gpu.FormatRGBA16Float {
				writeTextureHalf(dst, -1, x, y, readTextureHalf(src, 0, x, y))
			}
		}
	}
}

func textureLayer(t *Texture, layer int) int {
	if t == nil || t.layers <= 1 || layer < 0 {
		return 0
	}
	if layer >= t.layers {
		return t.layers - 1
	}
	return layer
}

func texturePixelIndex(t *Texture, layer, x, y int) int {
	if t == nil {
		return -1
	}
	return (textureLayer(t, layer)*t.height+y)*t.width + x
}

func textureLayerRange(t *Texture, layer int) (int, int) {
	if t == nil || t.width <= 0 || t.height <= 0 {
		return 0, 0
	}
	plane := t.width * t.height
	if layer < 0 {
		return 0, plane * max(1, t.layers)
	}
	start := textureLayer(t, layer) * plane
	return start, start + plane
}

type rasterTarget struct {
	img      *image.RGBA
	tex      *Texture
	texLayer int
	id       *Texture
	idLayer  int
	pickID   uint32
	// litSide is the winding that a local shadow map drops: the sign of the
	// instance's determinant, or zero to keep both.
	litSide      float32
	blend        *gpu.BlendState
	writeMask    gpu.ColorWriteMask
	depth        *Texture
	depthLayer   int
	depthCompare gpu.CompareFunc
	depthWrite   bool
	// depthBias and depthSlope are the bias of the pipeline.
	depthBias  int32
	depthSlope float32
	width      int
	height     int
	// firstRow and rowStep pick the rows that this worker draws. A step below two
	// means all of them.
	firstRow, rowStep int
}

// instanceRecordStride is the byte size of one InstanceRecord in the cull
// shader: a column-major mat4 of float32 (64 B) plus a vec4 of u32 (16 B).
const instanceRecordStride = 80

// cullPlaneCount is the number of frustum planes the cull uniform carries.
const cullPlaneCount = 6

// cullUniformInstanceCountOffset is the byte offset of the live instance count
// inside the cull uniform block, and cullUnboundedInstanceCount is the value a
// caller writes when it supplies no count. Both mirror render/bundle/cull.go;
// keep the two in step. TestCullUniformCarriesLiveInstanceCount over there pins
// the writer, and TestCullDropsRecordsPastTheLiveInstanceCount here pins this
// reader.
const (
	cullUniformInstanceCountOffset = 104
	cullUnboundedInstanceCount     = uint32(0xffffffff)
)

// runCullFrustum executes the render/bundle cull shader on the CPU. It is a
// counterpart of cullWGSL: one bounding-sphere test per instance against six
// frustum planes, with the primitive radius scaled by the instance's largest
// axis scale, then compaction of the survivors into the output buffer.
//
// Headless used to pass every instance through untouched. Running the real test
// turns this device into an oracle for GPU-driven culling: a test can pin that a
// scaled instance survives, or that an off-screen instance is dropped, with no
// GPU present.
//
// A zero uniform block degrades to "everything visible", because a zero plane
// gives distance 0 and 0 is never below a negative radius. The instance-count
// lane is the exception: zero there means zero live instances, exactly as it
// does on a real device.
func runCullFrustum(bg *BindGroup) {
	var uniforms, input, output, drawArgs *Buffer
	for _, entry := range bg.desc.Entries {
		switch entry.Binding {
		case 0:
			uniforms, _ = entry.Buffer.(*Buffer)
		case 1:
			input, _ = entry.Buffer.(*Buffer)
		case 2:
			output, _ = entry.Buffer.(*Buffer)
		case 3:
			drawArgs, _ = entry.Buffer.(*Buffer)
		}
	}
	if input == nil || output == nil || drawArgs == nil || len(drawArgs.data) < 8 {
		return
	}
	instanceBytes := input.lastWriteSize
	if input.lastWriteOffset != 0 || instanceBytes < 0 {
		return
	}
	instanceBytes = min(instanceBytes, len(input.data), len(output.data))
	instanceBytes -= instanceBytes % instanceRecordStride
	instanceCount := instanceBytes / instanceRecordStride

	var planes [cullPlaneCount][4]float32
	baseRadius := float32(0)
	if uniforms != nil && len(uniforms.data) >= 104 {
		for p := 0; p < cullPlaneCount; p++ {
			for c := 0; c < 4; c++ {
				planes[p][c] = readFloat32(uniforms.data, p*16+c*4)
			}
		}
		baseRadius = readFloat32(uniforms.data, 100)
	}
	// The kernel bounds its threads on min(cull.instanceCount, buffer length).
	// Apply the same bound here, or this oracle keeps records a real device
	// drops. cullUnboundedInstanceCount means the caller supplied no count.
	if uniforms != nil && len(uniforms.data) >= cullUniformInstanceCountOffset+4 {
		live := binary.LittleEndian.Uint32(uniforms.data[cullUniformInstanceCountOffset : cullUniformInstanceCountOffset+4])
		if live != cullUnboundedInstanceCount && int(live) < instanceCount {
			instanceCount = int(live)
		}
	}

	visible := 0
	for i := 0; i < instanceCount; i++ {
		record := input.data[i*instanceRecordStride : (i+1)*instanceRecordStride]
		if !cullInstanceVisible(record, planes, baseRadius) {
			continue
		}
		dst := output.data[visible*instanceRecordStride : (visible+1)*instanceRecordStride]
		copy(dst, record)
		visible++
	}
	output.lastWriteOffset = 0
	output.lastWriteSize = visible * instanceRecordStride
	binary.LittleEndian.PutUint32(drawArgs.data[4:8], uint32(visible))
}

// cullInstanceVisible mirrors the per-thread body of cullWGSL for one packed
// instance record.
func cullInstanceVisible(record []byte, planes [cullPlaneCount][4]float32, baseRadius float32) bool {
	// Frobenius norm bounds the largest singular value under shear.
	scaleSquared := float32(0)
	for column := 0; column < 3; column++ {
		for row := 0; row < 3; row++ {
			value := readFloat32(record, column*16+row*4)
			scaleSquared += float32(value * value)
		}
	}
	scale := float32(math.Sqrt(float64(scaleSquared)))
	radius := baseRadius
	if scale > 0 {
		radius = float32(baseRadius * scale)
	}
	cx := readFloat32(record, 48)
	cy := readFloat32(record, 52)
	cz := readFloat32(record, 56)
	for _, plane := range planes {
		d := float32(plane[0]*cx) + float32(plane[1]*cy) + float32(plane[2]*cz) + plane[3]
		if d < -radius {
			return false
		}
	}
	return true
}

func runParticleUpdate(bg *BindGroup, maxInvocations int) {
	if maxInvocations <= 0 {
		return
	}
	var uniforms, particles *Buffer
	for _, entry := range bg.desc.Entries {
		switch entry.Binding {
		case 0:
			uniforms, _ = entry.Buffer.(*Buffer)
		case 1:
			particles, _ = entry.Buffer.(*Buffer)
		}
	}
	if uniforms == nil || particles == nil || len(uniforms.data) < headlessParticleUniformSize {
		return
	}
	dt := readFloat32(uniforms.data, 0)
	tSeconds := readFloat32(uniforms.data, 4)
	lifetime := readFloat32(uniforms.data, 8)
	forceCount := int(readFloat32(uniforms.data, 12) + 0.5)
	if forceCount < 0 {
		forceCount = 0
	}
	if forceCount > headlessParticleMaxForces {
		forceCount = headlessParticleMaxForces
	}
	emitter := [4]float32{
		readFloat32(uniforms.data, 16),
		readFloat32(uniforms.data, 20),
		readFloat32(uniforms.data, 24),
		readFloat32(uniforms.data, 28),
	}
	initialSpeed := readFloat32(uniforms.data, 32)
	count := min(len(particles.data)/32, maxInvocations)
	for i := 0; i < count; i++ {
		off := i * 32
		pos := [4]float32{
			readFloat32(particles.data, off+0),
			readFloat32(particles.data, off+4),
			readFloat32(particles.data, off+8),
			readFloat32(particles.data, off+12),
		}
		vel := [4]float32{
			readFloat32(particles.data, off+16),
			readFloat32(particles.data, off+20),
			readFloat32(particles.data, off+24),
			readFloat32(particles.data, off+28),
		}
		newAge := pos[3] + dt
		if newAge >= vel[3] || vel[3] <= 0 {
			pos, vel = respawnParticle(i, tSeconds, emitter, lifetime, initialSpeed)
		} else {
			acceleration := [3]float32{}
			drag := float32(0)
			for fi := 0; fi < forceCount; fi++ {
				forceOff := headlessParticleUniformForceOffset + fi*headlessParticleForceStride
				kind := int(readFloat32(uniforms.data, forceOff+0) + 0.5)
				strength := readFloat32(uniforms.data, forceOff+4)
				frequency := readFloat32(uniforms.data, forceOff+8)
				vector := [3]float32{
					readFloat32(uniforms.data, forceOff+16),
					readFloat32(uniforms.data, forceOff+20),
					readFloat32(uniforms.data, forceOff+24),
				}
				if kind == headlessParticleForceDrag {
					drag += strength
					continue
				}
				acceleration = addVec3(acceleration, headlessParticleForceAcceleration(kind, strength, frequency, vector, [3]float32{pos[0], pos[1], pos[2]}, tSeconds))
			}
			dragFactor := clamp01f(1 - float32(drag*dt))
			vel[0] = float32(vel[0]*dragFactor) + float32(acceleration[0]*dt)
			vel[1] = float32(vel[1]*dragFactor) + float32(acceleration[1]*dt)
			vel[2] = float32(vel[2]*dragFactor) + float32(acceleration[2]*dt)
			pos[0] += float32(vel[0] * dt)
			pos[1] += float32(vel[1] * dt)
			pos[2] += float32(vel[2] * dt)
			pos[3] = newAge
		}
		writeFloat32(particles.data, off+0, pos[0])
		writeFloat32(particles.data, off+4, pos[1])
		writeFloat32(particles.data, off+8, pos[2])
		writeFloat32(particles.data, off+12, pos[3])
		writeFloat32(particles.data, off+16, vel[0])
		writeFloat32(particles.data, off+20, vel[1])
		writeFloat32(particles.data, off+24, vel[2])
		writeFloat32(particles.data, off+28, vel[3])
	}
	particles.lastWriteOffset = 0
	particles.lastWriteSize = count * 32
}

const (
	headlessParticleMaxForces          = 8
	headlessParticleForceStride        = 32
	headlessParticleUniformForceOffset = 48
	headlessParticleUniformSize        = headlessParticleUniformForceOffset + headlessParticleMaxForces*headlessParticleForceStride

	headlessParticleForceGravity = 1
	headlessParticleForceDrag    = 2
	headlessParticleForceWind    = 3
	headlessParticleForceAttract = 4
	headlessParticleForceVortex  = 5
	headlessParticleForceNoise   = 6
)

func headlessParticleForceAcceleration(kind int, strength, frequency float32, vector, pos [3]float32, tSeconds float32) [3]float32 {
	switch kind {
	case headlessParticleForceGravity:
		return scaleVec3(vec3OrDefault(vector, [3]float32{0, -1, 0}), strength)
	case headlessParticleForceWind:
		return scaleVec3(vec3OrDefault(vector, [3]float32{1, 0, 0}), strength)
	case headlessParticleForceAttract:
		delta := subVec3(vector, pos)
		if lengthVec3(delta) <= 0.0001 {
			return [3]float32{}
		}
		return scaleVec3(normalizeVec3(delta), strength)
	case headlessParticleForceVortex:
		axis := normalizeVec3(vec3OrDefault(vector, [3]float32{0, 1, 0}))
		radial := subVec3(pos, scaleVec3(axis, dotVec3(pos, axis)))
		if lengthVec3(radial) <= 0.0001 {
			return [3]float32{}
		}
		return scaleVec3(normalizeVec3(crossVec3(radial, axis)), strength)
	case headlessParticleForceNoise:
		if frequency == 0 {
			frequency = 1
		}
		nx := float32(det.Sin(float64(float32(pos[0]*frequency)+float32(tSeconds*1.3))) * det.Cos(float64(float32(pos[2]*frequency)+float32(tSeconds*0.7))))
		ny := float32(det.Sin(float64(float32(pos[1]*frequency)+float32(tSeconds*0.9))) * det.Cos(float64(float32(pos[0]*frequency)+float32(tSeconds*1.1))))
		nz := float32(det.Sin(float64(float32(pos[2]*frequency)+float32(tSeconds*1.7))) * det.Cos(float64(float32(pos[1]*frequency)+tSeconds*0.5)))
		return scaleVec3([3]float32{nx, ny, nz}, strength)
	}
	return [3]float32{}
}

func vec3OrDefault(v, fallback [3]float32) [3]float32 {
	if dotVec3(v, v) <= 0.00000001 {
		return fallback
	}
	return v
}

func addVec3(a, b [3]float32) [3]float32 {
	return [3]float32{a[0] + b[0], a[1] + b[1], a[2] + b[2]}
}

func subVec3(a, b [3]float32) [3]float32 {
	return [3]float32{a[0] - b[0], a[1] - b[1], a[2] - b[2]}
}

func scaleVec3(v [3]float32, s float32) [3]float32 {
	return [3]float32{float32(v[0] * s), float32(v[1] * s), float32(v[2] * s)}
}

func dotVec3(a, b [3]float32) float32 {
	return float32(a[0]*b[0]) + float32(a[1]*b[1]) + float32(a[2]*b[2])
}

func crossVec3(a, b [3]float32) [3]float32 {
	return [3]float32{
		float32(a[1]*b[2]) - float32(a[2]*b[1]),
		float32(a[2]*b[0]) - float32(a[0]*b[2]),
		float32(a[0]*b[1]) - float32(a[1]*b[0]),
	}
}

func lengthVec3(v [3]float32) float32 {
	return float32(math.Sqrt(float64(dotVec3(v, v))))
}

func normalizeVec3(v [3]float32) [3]float32 {
	l := lengthVec3(v)
	if l <= 0.000001 {
		return [3]float32{}
	}
	return scaleVec3(v, 1/l)
}

func respawnParticle(i int, tSeconds float32, emitter [4]float32, lifetime, initialSpeed float32) ([4]float32, [4]float32) {
	seed := [3]float32{float32(i), tSeconds, float32(tSeconds * 1.37)}
	rx := hash13(seed)*2.0 - 1.0
	ry := hash13(add3(seed, [3]float32{1.7, 2.3, 3.1}))
	rz := hash13(add3(seed, [3]float32{4.1, 5.3, 6.7}))*2.0 - 1.0
	dir := normalize3([3]float32{rx, float32(ry*0.4) + 0.3, rz})
	offsetY := hash13(add3(seed, [3]float32{9.1, 3.3, 7.7}))*2.0 - 1.0
	radius := emitter[3]
	pos := [4]float32{
		emitter[0] + float32(rx*radius),
		emitter[1] + float32(offsetY*radius),
		emitter[2] + float32(rz*radius),
		0,
	}
	vel := [4]float32{
		float32(dir[0] * initialSpeed),
		float32(dir[1] * initialSpeed),
		float32(dir[2] * initialSpeed),
		lifetime,
	}
	return pos, vel
}

func mulMat4Vec4(m [16]float32, v [4]float32) [4]float32 {
	return [4]float32{
		float32(m[0]*v[0]) + float32(m[4]*v[1]) + float32(m[8]*v[2]) + float32(m[12]*v[3]),
		float32(m[1]*v[0]) + float32(m[5]*v[1]) + float32(m[9]*v[2]) + float32(m[13]*v[3]),
		float32(m[2]*v[0]) + float32(m[6]*v[1]) + float32(m[10]*v[2]) + float32(m[14]*v[3]),
		float32(m[3]*v[0]) + float32(m[7]*v[1]) + float32(m[11]*v[2]) + float32(m[15]*v[3]),
	}
}

func readJoints(buf *Buffer, vertex int) ([4]uint32, bool) {
	var out [4]uint32
	if buf == nil || vertex < 0 {
		return out, false
	}
	offset := vertex * 16
	if offset < 0 || offset+16 > len(buf.data) {
		return out, false
	}
	for i := range out {
		out[i] = binary.LittleEndian.Uint32(buf.data[offset+i*4 : offset+i*4+4])
	}
	return out, true
}

func readWeights(buf *Buffer, vertex int) ([4]float32, bool) {
	var out [4]float32
	if buf == nil || vertex < 0 {
		return out, false
	}
	offset := vertex * 16
	if offset < 0 || offset+16 > len(buf.data) {
		return out, false
	}
	for i := range out {
		out[i] = readFloat32(buf.data, offset+i*4)
	}
	return out, true
}

// skinVertex mirrors applySkinning/applySkinningNormal in lit-skinned.wgsl.
// Returns ok=false on an out-of-range joint so the caller drops the triangle.
func skinVertex(palette *Buffer, paletteOffset, paletteCount int, pos, normal [3]float32, joints [4]uint32, weights [4]float32) ([4]float32, [3]float32, bool) {
	var outPos [4]float32
	var outNrm [3]float32
	total := weights[0] + weights[1] + weights[2] + weights[3]
	for i := 0; i < 4; i++ {
		if joints[i] >= uint32(paletteCount) {
			return outPos, outNrm, false
		}
	}
	if total < 1e-4 {
		return [4]float32{pos[0], pos[1], pos[2], 1}, normal, true
	}
	baseP := [4]float32{pos[0], pos[1], pos[2], 1}
	baseN := [4]float32{normal[0], normal[1], normal[2], 0}
	for i := 0; i < 4; i++ {
		wgt := weights[i]
		if wgt == 0 {
			continue
		}
		m := readMat4At(palette, paletteOffset+int(joints[i])*64)
		p := mulMat4Vec4(m, baseP)
		n := mulMat4Vec4(m, baseN)
		outPos[0] += float32(p[0] * wgt)
		outPos[1] += float32(p[1] * wgt)
		outPos[2] += float32(p[2] * wgt)
		outPos[3] += float32(p[3] * wgt)
		outNrm[0] += float32(n[0] * wgt)
		outNrm[1] += float32(n[1] * wgt)
		outNrm[2] += float32(n[2] * wgt)
	}
	return outPos, normalize3(outNrm), true
}

func (r *RenderPassEncoder) rasterizeDraw(vertexCount, instanceCount, firstVertex, firstInstance int, indices []byte, indexStride int) {
	if r.pipeline == nil || instanceCount <= 0 {
		return
	}
	label := r.pipeline.desc.Label
	if strings.HasPrefix(label, "bundle.worldLine") {
		r.rasterizeLines(vertexCount, firstVertex)
		return
	}
	if vertexCount < 3 {
		return
	}
	if strings.HasPrefix(label, "bundle.wideLine") {
		r.rasterizeWideLines(instanceCount, firstInstance)
		return
	}
	if strings.HasPrefix(label, "bundle.motion") {
		r.rasterizeMotion(vertexCount, instanceCount)
		return
	}
	if label == "bundle.sky" {
		r.drawSky()
		return
	}
	if label == "bundle.ocean" || label == "bundle.ocean.waves" {
		r.drawOcean()
		return
	}
	if label == "bundle.sprites" {
		r.rasterizeSprite(instanceCount, firstInstance)
		return
	}
	if label == "bundle.decals" || label == "bundle.decals.multiply" {
		r.rasterizeDecals(instanceCount, firstInstance)
		return
	}
	if label == "bundle.points" {
		r.rasterizePoints(instanceCount, firstInstance)
		return
	}
	if label == "bundle.particles.render" {
		r.rasterizeParticles(instanceCount, firstInstance)
		return
	}
	if label == "bundle.terrain.shadow" {
		r.drawTerrainShadow(instanceCount, firstInstance, indices)
		return
	}
	if kind, ok := strings.CutPrefix(label, "bundle.lit.terrain"); ok {
		r.drawTerrain(kind, instanceCount, firstInstance, indices)
		return
	}
	maskedShadow := label == "bundle.shadow.mask"
	if maskedShadow {
		label = "bundle.shadow"
	}
	// The blended pipelines run the same shader. Their descriptor holds what
	// differs: the blend state and the depth write.
	for _, variant := range [...]string{".blended.depth", ".blended", ".depthless", ".overlay.always", ".overlay.bias"} {
		label = strings.TrimSuffix(label, variant)
	}
	label, normalsOnly := strings.CutSuffix(label, ".normals")
	label, strengthOnly := strings.CutSuffix(label, ".subsurface")
	label, weighted := strings.CutSuffix(label, ".weighted")
	label = strings.TrimSuffix(label, ".mirror")
	if label != "bundle.unlit" && label != "bundle.lit" && label != "bundle.lit.skinned" && label != "bundle.shadow" {
		return
	}
	skinned := label == "bundle.lit.skinned"
	isLit := label == "bundle.lit" || skinned
	posBuf := r.vertexBuffers[0]
	if posBuf == nil {
		return
	}
	target, ok := r.colorRasterTarget()
	if label == "bundle.shadow" {
		target, ok = r.depthRasterTarget()
	}
	if !ok {
		return
	}
	mvp := r.activeMVP()
	colorBuf := r.vertexBuffers[1]
	instanceBuf := r.vertexBuffers[4]
	normalBuf := r.vertexBuffers[2]
	uvBuf := r.vertexBuffers[3]
	if label == "bundle.unlit" {
		instanceCount = 1
		firstInstance = 0
		instanceBuf = nil
	} else if label == "bundle.shadow" {
		instanceBuf = r.vertexBuffers[1]
		colorBuf = nil
		normalBuf = nil
		uvBuf = nil
		if maskedShadow {
			uvBuf = r.vertexBuffers[2]
		}
	}
	var jointsBuf, weightsBuf, bindPoseBuf *Buffer
	var paletteBuf *Buffer
	paletteOffset, paletteCount := 0, 0
	paletteSize := 0
	if skinned {
		jointsBuf = r.vertexBuffers[5]
		weightsBuf = r.vertexBuffers[6]
		bindPoseBuf = r.vertexBuffers[7]
		bg := r.bindGroups[2]
		if bg != nil {
			for _, entry := range bg.desc.Entries {
				if entry.Binding == 0 {
					if buf, ok := entry.Buffer.(*Buffer); ok && buf != nil {
						paletteBuf = buf
						paletteOffset = entry.Offset
						paletteSize = entry.Size
					}
					break
				}
			}
		}
		if jointsBuf == nil || weightsBuf == nil || bindPoseBuf == nil || paletteBuf == nil || paletteOffset < 0 || paletteSize < 0 {
			return
		}
		remaining := len(paletteBuf.data) - paletteOffset
		if remaining < 64 {
			return
		}
		bound := remaining
		if paletteSize != 0 {
			if paletteSize > remaining {
				return
			}
			bound = paletteSize
		}
		if bound < 64 {
			return
		}
		paletteCount = bound / 64
	}
	material := r.activeMaterial()
	lighting := r.activeLighting()
	instanceStride := 64
	instanceSlot := 4
	if label == "bundle.shadow" {
		instanceSlot = 1
	}
	if instanceBuf != nil && instanceSlot < len(r.pipeline.desc.Vertex.Buffers) {
		if stride := r.pipeline.desc.Vertex.Buffers[instanceSlot].ArrayStride; stride >= 64 {
			instanceStride = stride
		}
	}
	// Masked depth draws need perspective-correct UVs and orientation,
	// but never the lighting calculations used by the surface pipeline.
	var shading *litProgram
	if isLit {
		program := newLitProgram(lighting, material)
		program.normalsOnly, program.strengthOnly = normalsOnly, strengthOnly
		program.clockwise = r.pipeline.desc.Primitive.FrontFace == gpu.FrontFaceCW
		program.tinted = tints(readVertexColor(colorBuf, 0))
		if weighted {
			program.weighted = r.weighted(target)
		}
		shading = &program
	} else if maskedShadow {
		shading = &litProgram{material: material, depthOnly: true}
	}
	farSides := label == "bundle.shadow" && r.keepsFarSides()
	var tri [3]clipVertex
	var clipScratch [4]clipVertex
	var basis affineBasis
	var sway instanceSway
	batch := newTriangleBatch()
	defer triangleBatches.Put(batch)
	for inst := firstInstance; inst < firstInstance+instanceCount; inst++ {
		model, ok := readMat4Stride(instanceBuf, inst, instanceStride)
		if !ok {
			model = identityMat4()
		}
		// The instance record carries its stable pick ID in the first u32 after
		// the model matrix. Writing it into the id attachment lets a test drive
		// the renderer's whole pick path — queue, copy, read back, resolve —
		// with no GPU present. The field stayed zero before, so every headless
		// pick reported background.
		target.pickID = readInstancePickID(instanceBuf, inst, instanceStride)
		// The lit path discards fragments whose winding disagrees with the model
		// matrix's orientation, as litWGSL does. Every other path keeps filling
		// both windings.
		if shading != nil {
			shading.orientation, shading.glassScale = 0, 1
			shading.instanceColor = [4]float32{1, 1, 1, 1}
			if isLit {
				shading.instanceColor = readInstanceColor(instanceBuf, inst, instanceStride)
				sway = newInstanceSway(&lighting, model, readInstanceWind(instanceBuf, inst, instanceStride))
			}
			if instanceBuf != nil {
				basis = newAffineBasis(model)
				shading.orientation = basis.orientation
				if material.transmission > 0 {
					shading.glassScale = glassScale(model)
				}
			}
		}
		// A cutout keeps both sides in a local shadow map.
		if farSides && maskedShadow {
			shading.orientation = 0
		} else if farSides {
			target.litSide = newAffineBasis(model).orientation
		}
		for base := 0; base+2 < vertexCount; base += 3 {
			valid := true
			for i := 0; i < 3; i++ {
				vertex := firstVertex + base + i
				if indices != nil {
					offset := (base + i) * indexStride
					var index uint32
					if indexStride == 2 {
						index = uint32(binary.LittleEndian.Uint16(indices[offset:]))
					} else {
						index = binary.LittleEndian.Uint32(indices[offset:])
					}
					if int64(firstVertex) > math.MaxInt64-int64(index) {
						valid = false
						break
					}
					resolved := int64(firstVertex) + int64(index)
					if resolved < 0 || resolved >= int64(len(posBuf.data)/12) {
						valid = false
						break
					}
					vertex = int(resolved)
				}
				pos, ok := readVec3(posBuf, vertex)
				if !ok {
					valid = false
					break
				}
				worldPos := pos
				var skinnedNormal [3]float32
				hasSkinnedNormal := false
				var clipPos [4]float32
				hasClipPos := false
				if skinned {
					joints, okJ := readJoints(jointsBuf, vertex)
					weights, okW := readWeights(weightsBuf, vertex)
					bindPose, okB := readMat4Stride(bindPoseBuf, vertex, 64)
					if !okJ || !okW || !okB {
						valid = false
						break
					}
					sp, sn, okS := skinVertex(paletteBuf, paletteOffset, paletteCount, pos, readNormal(normalBuf, vertex), joints, weights)
					if !okS {
						valid = false
						break
					}
					world4 := mulMat4Vec4(bindPose, sp)
					if instanceBuf != nil {
						world4 = mulMat4Vec4(model, world4)
					}
					worldPos = [3]float32{world4[0], world4[1], world4[2]}
					clipPos = mulMat4Vec4(mvp, world4)
					hasClipPos = true
					bindBasis := newAffineBasis(bindPose)
					skinnedNormal = bindBasis.normal(sn)
					hasSkinnedNormal = true
				} else if instanceBuf != nil {
					worldPos = transformPoint(model, pos)
					if sway.amount != 0 {
						worldPos = addVec3(worldPos, sway.offset(pos))
					}
				}
				if hasClipPos {
					tri[i].clip = clipPos
				} else {
					tri[i].clip = transformToClip(mvp, worldPos)
				}
				tri[i].world = worldPos
				if isLit {
					// The solid colour, the normal and the texture coordinate
					// travel to the fill, which runs the whole material model per
					// pixel as litWGSL does. Every map is sampled there, not here:
					// sampling at the corners quantized a texture to the triangle
					// and left a normal map with nothing to perturb.
					tri[i].color = shading.tint(material.solidColor(readVertexColor(colorBuf, vertex)))
					tri[i].uv = readUV(uvBuf, vertex)
					normal := readNormal(normalBuf, vertex)
					if hasSkinnedNormal {
						normal = skinnedNormal
					}
					if instanceBuf != nil {
						normal = basis.normal(normal)
					}
					tri[i].normal = normal
				} else if maskedShadow {
					tri[i].uv = readUV(uvBuf, vertex)
				} else {
					color := readColor(colorBuf, vertex)
					tri[i].color = [4]float32{color[0], color[1], color[2], 1}
				}
			}
			if !valid {
				continue
			}
			batch.addClipped(target, tri, clipScratch[:0], shading)
		}
		batch.flush(target, shading)
	}
}

// clipVertex is one triangle corner in homogeneous clip space plus every
// attribute the rasterizer interpolates across the face.
type clipVertex struct {
	clip   [4]float32
	color  [4]float32
	world  [3]float32
	normal [3]float32
	uv     [2]float32
}

// addClipped clips one triangle against the near plane and adds the surviving
// polygon as a fan.
//
// The rasterizer used to drop any triangle with a vertex behind the camera,
// because the projection of such a vertex has a non-positive w. That silently
// removed every large ground plane from every headless image: a plane wide
// enough to receive a shadow always has one corner behind the camera. No test
// in this package could witness a shadow landing on a ground plane, and the
// backend reported a black frame instead of failing.
func (b *triangleBatch) addClipped(
	target rasterTarget, tri [3]clipVertex, scratch []clipVertex, shading *litProgram,
) {
	poly := clipTriangleNearPlane(tri, scratch)
	if len(poly) < 3 {
		return
	}
	for i := 1; i+1 < len(poly); i++ {
		var verts [3]rasterVertex
		corners := [3]clipVertex{poly[0], poly[i], poly[i+1]}
		ok := true
		for j, v := range corners {
			x, y, depth, good := projectClip(v.clip, target.width, target.height)
			if !good {
				ok = false
				break
			}
			verts[j] = rasterVertex{
				x: x, y: y, depth: depth, invW: 1 / v.clip[3],
				color: v.color, world: v.world, normal: v.normal, uv: v.uv,
			}
		}
		if ok && !triangleOutsideClip([3]float32{verts[0].depth, verts[1].depth, verts[2].depth}) {
			b.add(target, verts, shading)
		}
	}
}

// clipTriangleNearPlane clips a triangle against the near plane in homogeneous
// clip space and appends the result to out.
//
// The near plane is z + w >= 0, the form that matches a projection whose clip
// depth runs from -1 to 1. Both mat4Perspective and mat4Orthographic in the
// bundle package produce that range. A point behind a perspective camera fails
// the test, so one plane covers both the near clip and the negative-w case.
//
// Clipping a triangle against one plane yields at most four vertices, so a
// four-element scratch array serves every call and the rasterizer allocates
// nothing per triangle.
func clipTriangleNearPlane(tri [3]clipVertex, out []clipVertex) []clipVertex {
	distance := func(v clipVertex) float32 { return v.clip[2] + v.clip[3] }
	inside := [3]bool{
		distance(tri[0]) >= 0,
		distance(tri[1]) >= 0,
		distance(tri[2]) >= 0,
	}
	if inside[0] && inside[1] && inside[2] {
		return append(out, tri[0], tri[1], tri[2])
	}
	if !inside[0] && !inside[1] && !inside[2] {
		return out
	}
	for i := 0; i < 3; i++ {
		current := tri[i]
		next := tri[(i+1)%3]
		if inside[i] {
			out = append(out, current)
		}
		if inside[i] != inside[(i+1)%3] {
			d0 := distance(current)
			d1 := distance(next)
			denom := d0 - d1
			if denom == 0 {
				continue
			}
			out = append(out, lerpClipVertex(current, next, d0/denom))
		}
	}
	return out
}

// lerpClipVertex interpolates a clip-space vertex. Clip space is linear in the
// homogeneous coordinates, so a straight interpolation of both the position and
// the colour is correct here; the perspective divide happens afterwards.
func lerpClipVertex(a, b clipVertex, t float32) clipVertex {
	var out clipVertex
	for i := 0; i < 4; i++ {
		out.clip[i] = a.clip[i] + float32((b.clip[i]-a.clip[i])*t)
		out.color[i] = a.color[i] + float32((b.color[i]-a.color[i])*t)
	}
	for i := 0; i < 3; i++ {
		out.world[i] = a.world[i] + float32((b.world[i]-a.world[i])*t)
		out.normal[i] = a.normal[i] + float32((b.normal[i]-a.normal[i])*t)
	}
	for i := 0; i < 2; i++ {
		out.uv[i] = a.uv[i] + float32((b.uv[i]-a.uv[i])*t)
	}
	return out
}

// transformToClip projects a world point into homogeneous clip space without
// dividing. Callers clip first and divide afterwards.
func transformToClip(m [16]float32, p [3]float32) [4]float32 {
	x, y, z := p[0], p[1], p[2]
	return [4]float32{
		float32(m[0]*x) + float32(m[4]*y) + float32(m[8]*z) + m[12],
		float32(m[1]*x) + float32(m[5]*y) + float32(m[9]*z) + m[13],
		float32(m[2]*x) + float32(m[6]*y) + float32(m[10]*z) + m[14],
		float32(m[3]*x) + float32(m[7]*y) + float32(m[11]*z) + m[15],
	}
}

// projectClip divides a clip-space position through and maps it to pixel
// coordinates plus a normalized depth.
func projectClip(clip [4]float32, width, height int) (float32, float32, float32, bool) {
	if width <= 0 || height <= 0 {
		return 0, 0, 0, false
	}
	w := clip[3]
	if w <= 0 || math.IsNaN(float64(w)) || math.IsInf(float64(w), 0) {
		return 0, 0, 0, false
	}
	ndcX := clip[0] / w
	ndcY := clip[1] / w
	ndcZ := clip[2] / w
	if math.IsNaN(float64(ndcX)) || math.IsNaN(float64(ndcY)) ||
		math.IsNaN(float64(ndcZ)) || math.IsInf(float64(ndcX), 0) ||
		math.IsInf(float64(ndcY), 0) || math.IsInf(float64(ndcZ), 0) {
		return 0, 0, 0, false
	}
	// Map NDC to viewport edges: -1 is the left/top edge (0) and +1 is
	// the right/bottom edge (width/height). Rasterization samples at
	// pixel centres, so mapping to width-1/height-1 would leave the
	// last column and row outside a full-viewport quad.
	sx := float32((ndcX*0.5 + 0.5) * float32(width))
	sy := float32((1 - (ndcY*0.5 + 0.5)) * float32(height))
	return sx, sy, ndcZ, true
}

func (r *RenderPassEncoder) rasterizeParticles(instanceCount, firstInstance int) {
	if r.pipeline == nil || instanceCount <= 0 {
		return
	}
	target, ok := r.colorRasterTarget()
	if !ok {
		return
	}
	bg := r.bindGroups[0]
	if bg == nil {
		bg = r.bindGroup
	}
	if bg == nil {
		return
	}
	scene, particles := particleBindings(bg)
	if scene == nil || particles == nil || len(scene.data) < 128 {
		return
	}
	viewProj := readMat4At(scene, 0)
	colorStart := [4]float32{
		readFloat32(scene.data, 80),
		readFloat32(scene.data, 84),
		readFloat32(scene.data, 88),
		readFloat32(scene.data, 92),
	}
	colorEnd := [4]float32{
		readFloat32(scene.data, 96),
		readFloat32(scene.data, 100),
		readFloat32(scene.data, 104),
		readFloat32(scene.data, 108),
	}
	sizeStart := readFloat32(scene.data, 112)
	sizeEnd := readFloat32(scene.data, 116)
	if firstInstance < 0 || firstInstance >= len(particles.data)/32 {
		return
	}
	count := min(instanceCount, len(particles.data)/32-firstInstance)
	if count <= 0 {
		return
	}
	for inst := firstInstance; inst < firstInstance+count; inst++ {
		off := inst * 32
		pos := [3]float32{
			readFloat32(particles.data, off+0),
			readFloat32(particles.data, off+4),
			readFloat32(particles.data, off+8),
		}
		age := readFloat32(particles.data, off+12)
		lifetime := readFloat32(particles.data, off+28)
		if lifetime <= 0 {
			continue
		}
		t := clamp01f(age / lifetime)
		alpha := float32(mix(colorStart[3], colorEnd[3], t) *
			smoothstep(0, 0.15, t) *
			(1 - smoothstep(0.85, 1, t)))
		if alpha <= 0 {
			continue
		}
		x, y, depth, ok := transformToScreen(viewProj, pos, target.width, target.height)
		if !ok || pointOutsideClip(depth) || !depthPasses(target, int(x+0.5), int(y+0.5), depth) {
			continue
		}
		size := mix(sizeStart, sizeEnd, t)
		// Clamp the radius to the target extent before converting to
		// int: an oversized particle can visit at most width*height
		// pixels, and an unbounded float-to-int conversion of a huge
		// size would overflow.
		radiusF := math.Ceil(float64(float64(size) * float64(min(target.width, target.height)) * 0.06))
		maxRadius := float64(max(target.width, target.height))
		radius := 1
		if radiusF >= 1 {
			if radiusF > maxRadius {
				radius = int(maxRadius)
			} else {
				radius = int(radiusF)
			}
		}
		radiusSq := float64(float64(radius) * float64(radius))
		col := [4]float32{
			float32(mix(colorStart[0], colorEnd[0], t) * alpha),
			float32(mix(colorStart[1], colorEnd[1], t) * alpha),
			float32(mix(colorStart[2], colorEnd[2], t) * alpha),
			alpha,
		}
		cx := int(math.Round(float64(x)))
		cy := int(math.Round(float64(y)))
		// Intersect the particle bounds with the target before
		// entering either loop, so work stays proportional to the
		// visible pixels rather than the projected diameter squared.
		minPX := max(0, cx-radius)
		maxPX := min(target.width-1, cx+radius)
		minPY := max(0, cy-radius)
		maxPY := min(target.height-1, cy+radius)
		for py := minPY; py <= maxPY; py++ {
			for px := minPX; px <= maxPX; px++ {
				dx := float64(px - cx)
				dy := float64(py - cy)
				if float64(dx*dx)+float64(dy*dy) > radiusSq {
					continue
				}
				if depthPasses(target, px, py, depth) {
					writeRasterColor(target, px, py, col)
				}
			}
		}
	}
}

func particleBindings(bg *BindGroup) (*Buffer, *Buffer) {
	var scene, particles *Buffer
	for _, entry := range bg.desc.Entries {
		switch entry.Binding {
		case 0:
			scene, _ = entry.Buffer.(*Buffer)
		case 1:
			particles, _ = entry.Buffer.(*Buffer)
		}
	}
	return scene, particles
}

func (r *RenderPassEncoder) colorRasterTarget() (rasterTarget, bool) {
	for _, att := range r.desc.ColorAttachments {
		if att.StoreOp == gpu.StoreOpDiscard {
			continue
		}
		switch view := att.View.(type) {
		case *SurfaceView:
			if view == nil || view.device == nil || view.device.framebuffer == nil {
				return rasterTarget{}, false
			}
			bounds := view.device.framebuffer.Bounds()
			target := rasterTarget{
				img:       view.device.framebuffer,
				texLayer:  -1,
				idLayer:   -1,
				blend:     firstColorBlend(r.pipeline),
				writeMask: firstColorWriteMask(r.pipeline),
				width:     bounds.Dx(),
				height:    bounds.Dy(),
			}
			r.attachDepth(&target)
			r.attachID(&target)
			return target, true
		case *TextureView:
			if view == nil || view.owner == nil || view.owner.format.HasDepth() {
				return rasterTarget{}, false
			}
			target := rasterTarget{
				tex:       view.owner,
				texLayer:  view.layer,
				idLayer:   -1,
				blend:     firstColorBlend(r.pipeline),
				writeMask: firstColorWriteMask(r.pipeline),
				width:     view.owner.width,
				height:    view.owner.height,
			}
			r.attachDepth(&target)
			r.attachID(&target)
			return target, true
		}
	}
	return rasterTarget{}, false
}

func (r *RenderPassEncoder) depthRasterTarget() (rasterTarget, bool) {
	if r.desc.DepthStencilAttachment == nil || r.pipeline == nil || r.pipeline.desc.DepthStencil == nil {
		return rasterTarget{}, false
	}
	view, ok := r.desc.DepthStencilAttachment.View.(*TextureView)
	if !ok || view == nil || view.owner == nil || !view.owner.format.HasDepth() {
		return rasterTarget{}, false
	}
	target := rasterTarget{
		depth:        view.owner,
		depthLayer:   view.layer,
		depthCompare: r.pipeline.desc.DepthStencil.DepthCompare,
		depthWrite:   r.pipeline.desc.DepthStencil.DepthWriteEnabled,
		depthBias:    r.pipeline.desc.DepthStencil.DepthBias,
		depthSlope:   r.pipeline.desc.DepthStencil.DepthBiasSlopeScale,
		texLayer:     -1,
		idLayer:      -1,
		width:        view.owner.width,
		height:       view.owner.height,
	}
	return target, true
}

func (r *RenderPassEncoder) attachDepth(target *rasterTarget) {
	if target == nil || r.pipeline == nil || r.pipeline.desc.DepthStencil == nil ||
		r.desc.DepthStencilAttachment == nil {
		return
	}
	view, ok := r.desc.DepthStencilAttachment.View.(*TextureView)
	if !ok || view == nil || view.owner == nil || !view.owner.format.HasDepth() {
		return
	}
	target.depth = view.owner
	target.depthLayer = view.layer
	target.depthCompare = r.pipeline.desc.DepthStencil.DepthCompare
	target.depthWrite = r.pipeline.desc.DepthStencil.DepthWriteEnabled
	target.depthBias, target.depthSlope = r.pipeline.desc.DepthStencil.DepthBias, r.pipeline.desc.DepthStencil.DepthBiasSlopeScale
}

func (r *RenderPassEncoder) attachID(target *rasterTarget) {
	if target == nil || len(r.desc.ColorAttachments) < 2 {
		return
	}
	att := r.desc.ColorAttachments[1]
	if att.StoreOp == gpu.StoreOpDiscard {
		return
	}
	view, ok := att.View.(*TextureView)
	if !ok || view == nil || view.owner == nil || view.owner.format != gpu.FormatR32Uint {
		return
	}
	target.id = view.owner
	target.idLayer = view.layer
}

func firstColorBlend(p *RenderPipeline) *gpu.BlendState {
	if p == nil || len(p.desc.Fragment.Targets) == 0 {
		return nil
	}
	return p.desc.Fragment.Targets[0].Blend
}

func firstColorWriteMask(p *RenderPipeline) gpu.ColorWriteMask {
	if p == nil || len(p.desc.Fragment.Targets) == 0 {
		return gpu.ColorWriteAll
	}
	mask := p.desc.Fragment.Targets[0].WriteMask
	if mask == 0 {
		return gpu.ColorWriteAll
	}
	return mask
}

func (r *RenderPassEncoder) activeMVP() [16]float32 {
	m := identityMat4()
	bg := r.bindGroups[0]
	if bg == nil {
		bg = r.bindGroup
	}
	if bg == nil {
		return m
	}
	for _, entry := range bg.desc.Entries {
		if entry.Binding != 0 {
			continue
		}
		buf, ok := entry.Buffer.(*Buffer)
		if !ok || buf == nil {
			continue
		}
		offset := entry.Offset
		if offset < 0 || offset+64 > len(buf.data) {
			continue
		}
		for i := range m {
			m[i] = readFloat32(buf.data, offset+i*4)
		}
		return m
	}
	return m
}

func identityMat4() [16]float32 {
	var m [16]float32
	m[0], m[5], m[10], m[15] = 1, 1, 1, 1
	return m
}

func transformPoint(m [16]float32, p [3]float32) [3]float32 {
	x, y, z := p[0], p[1], p[2]
	w := float32(m[3]*x) + float32(m[7]*y) + float32(m[11]*z) + m[15]
	if w == 0 {
		w = 1
	}
	return [3]float32{
		(float32(m[0]*x) + float32(m[4]*y) + float32(m[8]*z) + m[12]) / w,
		(float32(m[1]*x) + float32(m[5]*y) + float32(m[9]*z) + m[13]) / w,
		(float32(m[2]*x) + float32(m[6]*y) + float32(m[10]*z) + m[14]) / w,
	}
}

// affineBasis copies affineNormal in litWGSL (render/bundle/lit.go). It holds
// what that function derives from one model matrix, so a draw computes it once
// per instance instead of once per vertex.
//
// The normal moves by the cofactor matrix of the upper 3x3, which is the
// inverse transpose up to a positive scale, times the sign of the determinant.
// Columns are divided by the largest absolute entry first, so the determinant
// test does not depend on the size of the transform. A zero matrix or a
// determinant at or below 1e-12 is degenerate: the normal is the plain
// normalized input and the orientation is +1.
type affineBasis struct {
	co          [3][3]float32 // cofactor columns co0, co1, co2
	orientation float32
	degenerate  bool
}

func newAffineBasis(m [16]float32) affineBasis {
	linearScale := float32(0)
	for _, i := range [...]int{0, 1, 2, 4, 5, 6, 8, 9, 10} {
		if a := float32(math.Abs(float64(m[i]))); a > linearScale {
			linearScale = a
		}
	}
	if linearScale == 0 {
		return affineBasis{orientation: 1, degenerate: true}
	}
	c0 := [3]float32{m[0] / linearScale, m[1] / linearScale, m[2] / linearScale}
	c1 := [3]float32{m[4] / linearScale, m[5] / linearScale, m[6] / linearScale}
	c2 := [3]float32{m[8] / linearScale, m[9] / linearScale, m[10] / linearScale}
	co0 := cross3(c1, c2)
	co1 := cross3(c2, c0)
	co2 := cross3(c0, c1)
	determinant := float32(c0[0]*co0[0]) + float32(c0[1]*co0[1]) + float32(c0[2]*co0[2])
	if math.Abs(float64(determinant)) <= 1e-12 {
		return affineBasis{orientation: 1, degenerate: true}
	}
	orientation := float32(-1)
	if determinant > 0 {
		orientation = 1
	}
	return affineBasis{co: [3][3]float32{co0, co1, co2}, orientation: orientation}
}

// normal returns the world normal for the local normal n.
//
// normalize3 answers (0, 1, 0) for a vector 1e-6 long or shorter, and litWGSL
// has no such threshold. Under a scale like (10, 0.001, 0.001) the cofactor
// product of the normal along x is about 1e-8 long, so a short vector is
// divided by its largest component first. Above the threshold the arithmetic is
// unchanged. Only an exactly zero product falls back to the input normal.
func (b *affineBasis) normal(n [3]float32) [3]float32 {
	if b.degenerate {
		return normalize3(n)
	}
	var out [3]float32
	for i := 0; i < 3; i++ {
		sum := float32(b.co[0][i]*n[0]) + float32(b.co[1][i]*n[1]) + float32(b.co[2][i]*n[2])
		out[i] = float32(sum * b.orientation)
	}
	if length3(out) <= 1e-6 {
		largest := float32(0)
		for _, v := range out {
			if a := float32(math.Abs(float64(v))); a > largest {
				largest = a
			}
		}
		if largest == 0 {
			return normalize3(n)
		}
		for i := range out {
			out[i] /= largest
		}
	}
	return normalize3(out)
}

func cross3(a, b [3]float32) [3]float32 {
	return [3]float32{
		float32(a[1]*b[2]) - float32(a[2]*b[1]),
		float32(a[2]*b[0]) - float32(a[0]*b[2]),
		float32(a[0]*b[1]) - float32(a[1]*b[0]),
	}
}

func transformToNDC(m [16]float32, p [3]float32) ([3]float32, bool) {
	x, y, z := p[0], p[1], p[2]
	clipX := float32(m[0]*x) + float32(m[4]*y) + float32(m[8]*z) + m[12]
	clipY := float32(m[1]*x) + float32(m[5]*y) + float32(m[9]*z) + m[13]
	clipZ := float32(m[2]*x) + float32(m[6]*y) + float32(m[10]*z) + m[14]
	clipW := float32(m[3]*x) + float32(m[7]*y) + float32(m[11]*z) + m[15]
	if clipW == 0 || math.IsNaN(float64(clipW)) || math.IsInf(float64(clipW), 0) {
		return [3]float32{}, false
	}
	ndc := [3]float32{clipX / clipW, clipY / clipW, clipZ / clipW}
	if math.IsNaN(float64(ndc[0])) || math.IsNaN(float64(ndc[1])) ||
		math.IsNaN(float64(ndc[2])) || math.IsInf(float64(ndc[0]), 0) ||
		math.IsInf(float64(ndc[1]), 0) || math.IsInf(float64(ndc[2]), 0) {
		return [3]float32{}, false
	}
	return ndc, true
}

func transformToScreen(m [16]float32, p [3]float32, width, height int) (float32, float32, float32, bool) {
	if width <= 0 || height <= 0 {
		return 0, 0, 0, false
	}
	x, y, z := p[0], p[1], p[2]
	clipX := float32(m[0]*x) + float32(m[4]*y) + float32(m[8]*z) + m[12]
	clipY := float32(m[1]*x) + float32(m[5]*y) + float32(m[9]*z) + m[13]
	clipZ := float32(m[2]*x) + float32(m[6]*y) + float32(m[10]*z) + m[14]
	clipW := float32(m[3]*x) + float32(m[7]*y) + float32(m[11]*z) + m[15]
	if clipW <= 0 || math.IsNaN(float64(clipW)) || math.IsInf(float64(clipW), 0) {
		return 0, 0, 0, false
	}
	ndcX := clipX / clipW
	ndcY := clipY / clipW
	ndcZ := clipZ / clipW
	if math.IsNaN(float64(ndcX)) || math.IsNaN(float64(ndcY)) ||
		math.IsNaN(float64(ndcZ)) || math.IsInf(float64(ndcX), 0) ||
		math.IsInf(float64(ndcY), 0) || math.IsInf(float64(ndcZ), 0) {
		return 0, 0, 0, false
	}
	sx := float32((ndcX*0.5 + 0.5) * float32(width))
	sy := float32((1 - (ndcY*0.5 + 0.5)) * float32(height))
	return sx, sy, ndcZ, true
}

func readVec3(buf *Buffer, vertex int) ([3]float32, bool) {
	var out [3]float32
	if buf == nil || vertex < 0 {
		return out, false
	}
	offset := vertex * 12
	if offset < 0 || offset+12 > len(buf.data) {
		return out, false
	}
	out[0] = readFloat32(buf.data, offset)
	out[1] = readFloat32(buf.data, offset+4)
	out[2] = readFloat32(buf.data, offset+8)
	return out, true
}

func readColor(buf *Buffer, vertex int) [3]float32 {
	if col, ok := readVec3(buf, vertex); ok {
		return col
	}
	return [3]float32{1, 1, 1}
}

// readVertexColor reads the color stream of the lit pipelines, which has four
// floats per vertex.
func readVertexColor(buf *Buffer, vertex int) [4]float32 {
	if buf != nil && vertex >= 0 && vertex < len(buf.data)/16 {
		return readVec4At(buf.data, vertex*16)
	}
	return [4]float32{1, 1, 1, -1}
}

func readNormal(buf *Buffer, vertex int) [3]float32 {
	if n, ok := readVec3(buf, vertex); ok {
		return normalize3(n)
	}
	return [3]float32{0, 0, 1}
}

func readUV(buf *Buffer, vertex int) [2]float32 {
	if buf == nil || vertex < 0 {
		return [2]float32{}
	}
	offset := vertex * 8
	if offset < 0 || offset+8 > len(buf.data) {
		return [2]float32{}
	}
	return [2]float32{
		readFloat32(buf.data, offset),
		readFloat32(buf.data, offset+4),
	}
}

// textureBinding is one bound texture view: the texture plus the array layer the
// view selects, or -1 when the view covers the whole texture.
type textureBinding struct {
	tex     *Texture
	layer   int
	clamped bool // sampleLevel stops at the left and right edges too
	tiled   bool // sampleLevel repeats along v too
}

func (b textureBinding) bound() bool { return b.tex != nil }

// sampleRGB reads the texture at one UV and returns white when nothing is bound.
// White is the identity for every place litWGSL multiplies a sample in, so an
// absent map leaves the flat material factor alone.
func (b textureBinding) sampleRGB(uv [2]float32) [3]float32 {
	return sampleTextureRGB(b.tex, b.layer, uv)
}

// sampleCube reads a cube map along dir.
//
// WebGPU orders the six cube faces +X, -X, +Y, -Y, +Z, -Z, and stores each one in
// its own array layer. Pick the layer from the major axis, then project the other
// two axes onto that face. render/bundle builds one texel per face today, so the
// projection changes nothing yet; write it out so a larger cube map still reads
// correctly.
func (b textureBinding) sampleCube(dir [3]float32) [3]float32 {
	if b.tex == nil || b.tex.layers < 6 {
		return [3]float32{1, 1, 1}
	}
	face, u, v, ok := cubeFace(dir)
	if !ok {
		return [3]float32{1, 1, 1}
	}
	return sampleTexturePixelRGB(b.tex, face,
		clampIndex(int(u*float32(b.tex.width)), b.tex.width),
		clampIndex(int(v*float32(b.tex.height)), b.tex.height))
}

// cubeFace finds the face that a direction meets, and the place on it.
func cubeFace(dir [3]float32) (face int, u, v float32, ok bool) {
	ax, ay, az := absf(dir[0]), absf(dir[1]), absf(dir[2])
	var major, sc, tc float32
	switch {
	case ax >= ay && ax >= az:
		if dir[0] > 0 {
			face, major, sc, tc = 0, ax, -dir[2], -dir[1]
		} else {
			face, major, sc, tc = 1, ax, dir[2], -dir[1]
		}
	case ay >= az:
		if dir[1] > 0 {
			face, major, sc, tc = 2, ay, dir[0], dir[2]
		} else {
			face, major, sc, tc = 3, ay, dir[0], -dir[2]
		}
	default:
		if dir[2] > 0 {
			face, major, sc, tc = 4, az, dir[0], -dir[1]
		} else {
			face, major, sc, tc = 5, az, -dir[0], -dir[1]
		}
	}
	if major <= 1e-8 {
		return 0, 0, 0, false
	}
	return face, 0.5 * (sc/major + 1), 0.5 * (tc/major + 1), true
}

func clampIndex(i, size int) int {
	if i < 0 {
		return 0
	}
	if i >= size {
		return size - 1
	}
	return i
}

// The look flags match the LOOK_ constants of litWGSL.
const (
	lookBlended uint8 = 1 << iota
	lookUnlit
	lookAdditive
	lookDoubleSided
	lookNoShadow
)

// materialState is the CPU copy of the Material uniform litWGSL reads at group 1
// binding 0, plus the nine texture views bound beside it.
//
// The byte offsets follow materialUniformBytes in render/bundle/material.go. Add
// a lane there and add a field here, or the rasterizer shades a material the
// shader would shade differently and no golden frame can see the difference.
type materialState struct {
	look          uint8
	subsurface    uint8
	baseColor     [3]float32
	opacity       float32
	alphaCutoff   float32
	metalness     float32
	roughness     float32
	emissiveScale float32
	emissionColor [4]float32
	rimLight      [4]float32
	specularAA    [2]float32
	coatRoughness float32
	// layerMask holds the maps in layerMaps, one MAPPED_ bit of litWGSL each.
	layerMask       uint32
	layerMaps       *Texture
	coatNormalScale float32
	filmLeast       float32
	// stretchTurn is the cosine and the sine of the turned anisotropy.
	stretchTurn    [2]float32
	sheen          fabricSheen
	sheenParams    [4]float32
	film           [2]float32
	glass          [4]float32
	glassColor     [3]float32
	thin           [4]float32
	normalScale    float32
	useVertexColor bool
	// A specular tint map uses Material.emissive.rgb for unclamped dielectric
	// reflectance. Emission comes from the base colour or the emissive map.
	emissive [3]float32

	clearcoat    float32
	transmission float32
	iridescence  float32
	anisotropy   float32
	// dielectricF0 is the authored normal-incidence reflectance carried in
	// physicalParams2.y. Zero is a valid authored value (IOR 1); the default
	// 0.04 applies only when the lane was never written.
	dielectricF0 float32

	// specularF0 is the effective dielectric F0 in linear light and
	// specularF90 its grazing reflectance, decoded from the prepared
	// specular vec4 at byte 112 of the material uniform. When that vec4 is
	// absent the legacy IOR F0 at byte 100 is replicated across RGB with
	// F90 = 1. A full vec4 of zeros is a legitimate authored intensity of
	// zero and is kept as zeros, never re-defaulted.
	specularF0  [3]float32
	specularF90 float32

	hasNormalMap   bool
	hasRoughMap    bool
	hasMetalMap    bool
	hasEmissiveMap bool

	baseColorMap                                            textureBinding
	normalMap                                               textureBinding
	roughMap                                                textureBinding
	metalMap                                                textureBinding
	emissiveMap                                             textureBinding
	mapFlags                                                uint32
	parallaxScale, occlusionStrength                        float32
	occlusionMap, heightMap, specIntensityMap, specColorMap textureBinding
}

// defaultMaterialState matches defaultVertexColorMaterial in render/bundle: a
// vertex-coloured dielectric at roughness 0.6. A draw with no material bind group
// takes it.
func defaultMaterialState() materialState {
	return materialState{
		baseColor:      [3]float32{1, 1, 1},
		opacity:        1,
		roughness:      0.6,
		useVertexColor: true,
		normalScale:    1,
		dielectricF0:   dielectricF0,
		specularF0:     [3]float32{dielectricF0, dielectricF0, dielectricF0},
		specularF90:    1,
		baseColorMap:   textureBinding{layer: -1},
		normalMap:      textureBinding{layer: -1},
		roughMap:       textureBinding{layer: -1},
		metalMap:       textureBinding{layer: -1},
		emissiveMap:    textureBinding{layer: -1},
	}
}

func boundTexture(entry gpu.BindGroupEntry) textureBinding {
	view, ok := entry.TextureView.(*TextureView)
	if !ok || view == nil {
		return textureBinding{layer: -1}
	}
	return textureBinding{tex: view.owner, layer: view.layer}
}

func (r *RenderPassEncoder) activeMaterial() materialState {
	state := defaultMaterialState()
	bg := r.bindGroups[1]
	if bg == nil {
		return state
	}
	for _, entry := range bg.desc.Entries {
		switch entry.Binding {
		case 0:
			buf, ok := entry.Buffer.(*Buffer)
			if !ok || buf == nil {
				continue
			}
			offset := entry.Offset
			// Bounds-check the offset without overflow: only subtract.
			if offset < 0 || offset > len(buf.data) {
				continue
			}
			// Every lane past the base colour reads through a bounds-checked
			// helper. A unit test binds a short buffer on purpose, and a short
			// buffer must yield zeros rather than panic. When the entry declares
			// an explicit size, clip the local slice to it so reads never cross
			// the binding's end into unrelated buffer bytes. size <= 0 keeps the
			// unbounded convention: the buffer length is the only bound.
			data := buf.data
			if entry.Size > 0 && entry.Size <= len(data)-offset {
				data = data[:offset+entry.Size]
			}
			// Guard the base colour pair: a binding too short to hold the
			// full 16-byte vec4 must not overwrite any default with zeros.
			// Continue past this entry entirely, leaving the state as-is.
			if len(data)-offset < 16 {
				continue
			}
			state.baseColor = readVec3At(data, offset+0)
			state.opacity = clamp01f(readFloat32At(data, offset+12))
			state.metalness = readFloat32At(data, offset+16)
			state.roughness = readFloat32At(data, offset+20)
			state.emissiveScale = readFloat32At(data, offset+24)
			state.useVertexColor = readFloat32At(data, offset+28) >= 0.5
			state.emissive = readVec3At(data, offset+32)
			if len(data)-offset >= 144 {
				state.normalScale = readFloat32At(data, offset+44)
				color := readVec3At(data, offset+128)
				state.emissionColor = [4]float32{color[0], color[1], color[2], readFloat32At(data, offset+140)}
			}
			if len(data)-offset >= 160 {
				state.rimLight = readVec4At(data, offset+144)
			}
			if len(data)-offset >= 176 {
				state.specularAA = [2]float32{readFloat32At(data, offset+160), readFloat32At(data, offset+164)}
				state.coatRoughness = readFloat32At(data, offset+168)
				turn := float64(readFloat32At(data, offset+172))
				state.stretchTurn = [2]float32{float32(det.Cos(turn)), float32(det.Sin(turn))}
			}
			if len(data)-offset >= 192 {
				state.sheenParams = readVec4At(data, offset+176)
				state.sheen = newFabricSheen(state.sheenParams)
			}
			if len(data)-offset >= 208 {
				state.film = [2]float32{readFloat32At(data, offset+192), readFloat32At(data, offset+196)}
				state.filmLeast, state.layerMask = readFloat32At(data, offset+200), uint32(readFloat32At(data, offset+204))
			}
			if len(data)-offset >= 240 {
				state.glass, state.glassColor = readVec4At(data, offset+208), readVec3At(data, offset+224)
				state.coatNormalScale = readFloat32At(data, offset+236)
			}
			if len(data)-offset >= 256 {
				state.thin = readVec4At(data, offset+240)
			}
			state.hasNormalMap = readFloat32At(data, offset+52) >= 0.5
			state.hasRoughMap = readFloat32At(data, offset+56) >= 0.5
			state.hasMetalMap = readFloat32At(data, offset+60) >= 0.5
			state.hasEmissiveMap = readFloat32At(data, offset+64) >= 0.5
			state.alphaCutoff = readFloat32At(data, offset+68)
			state.mapFlags = uint32(readFloat32At(data, offset+72))
			if state.mapFlags&(litmaps.Height|litmaps.ORM) != 0 {
				state.parallaxScale = clampRange(readFloat32At(data, offset+76), 0, litmaps.MaxScale)
			}
			state.occlusionStrength = clamp01f(readFloat32At(data, offset+104))
			state.clearcoat = readFloat32At(data, offset+80)
			state.transmission = readFloat32At(data, offset+88)
			state.iridescence = readFloat32At(data, offset+92)
			state.anisotropy = readFloat32At(data, offset+96)
			packed := uint32(readFloat32At(data, offset+108))
			state.look, state.subsurface = uint8(packed), uint8(packed>>8)
			if f0, ok := materialDielectricF0(data, offset); ok {
				state.dielectricF0 = f0
			}
			// Assign the specular params unconditionally. When the vec4 is
			// absent the caller must still carry the legacy fallback: the
			// dielectric F0 replicated across RGB with F90 = 1, so the state
			// never holds a stale or zero default.
			specF0, specF90, ok := materialSpecularParams(data, offset, entry.Size, state.dielectricF0)
			if ok {
				state.specularF0 = specF0
				state.specularF90 = specF90
			} else {
				state.specularF0 = [3]float32{state.dielectricF0, state.dielectricF0, state.dielectricF0}
				state.specularF90 = 1
			}
		case 1:
			state.baseColorMap = boundTexture(entry)
		case 3:
			state.normalMap = boundTexture(entry)
		case 5:
			state.roughMap = boundTexture(entry)
		case 6:
			state.metalMap = boundTexture(entry)
		case 7:
			state.emissiveMap = boundTexture(entry)
		case 8:
			state.occlusionMap = boundTexture(entry)
		case 9:
			state.heightMap = boundTexture(entry)
		case 10:
			state.specIntensityMap = boundTexture(entry)
		case 11:
			state.specColorMap = boundTexture(entry)
		case 12:
			state.layerMaps = boundTexture(entry).tex
		}
	}
	return state
}

// materialDielectricF0 reads the authored dielectric F0 from physicalParams2.y
// at byte 100 of the material uniform. ok is false when the buffer does not
// actually hold the lane, in which case the caller keeps the default 0.04. A
// full buffer with a zero lane is a legitimate authored F0 (IOR 1) and is
// returned as zero, never re-defaulted.
func materialDielectricF0(data []byte, offset int) (float32, bool) {
	// Subtraction form is overflow-safe for large offsets.
	if offset < 0 || 104 > len(data)-offset {
		return dielectricF0, false
	}
	return readFloat32At(data, offset+100), true
}

// materialSpecularParams reads the prepared specular vec4 at byte 112 of the
// material uniform: the effective dielectric F0 in linear light, then F90.
//
// size bounds the binding the entry declared. A legacy 112-byte binding that
// sits inside a bigger buffer must not read unrelated bytes past its end, so
// an entry bounded shorter than 128 bytes counts as absent. size <= 0 means
// the entry declared no explicit size and the buffer length bounds the read.
//
// ok is false when the full vec4 is not present; the caller then keeps the
// legacy dielectric F0 replicated across RGB with F90 = 1 (the default 0.04
// when even the byte-100 lane is missing). A full vec4 of zeros is a
// legitimate authored intensity of zero and is returned as zeros, never
// re-defaulted. Absence is the boolean, not a sentinel float.
func materialSpecularParams(data []byte, offset, size int, legacyF0 float32) ([3]float32, float32, bool) {
	if offset < 0 {
		return [3]float32{legacyF0, legacyF0, legacyF0}, 1, false
	}
	// available is how many bytes the read may touch from offset, computed
	// with subtraction so a huge offset cannot overflow.
	available := len(data) - offset
	if size > 0 && size < available {
		available = size
	}
	if available < 128 {
		return [3]float32{legacyF0, legacyF0, legacyF0}, 1, false
	}
	return readVec3At(data, offset+112), readFloat32At(data, offset+124), true
}

// solidColor returns the untextured base colour, times the vertex color of a mesh
// whose vertices tint the material, and the opacity, which is what
// litWGSL resolves before it samples the base colour map. The rasterizer carries
// this value on the vertex and applies the map per pixel, so a texture no longer
// gets quantized to the triangle corners.
func (m *materialState) solidColor(vertex [4]float32) [4]float32 {
	base, opacity := m.baseColor, m.opacity
	if tints(vertex) {
		opacity = float32(opacity * vertex[3])
	}
	for i := range base {
		if m.useVertexColor {
			base[i] = vertex[i]
		} else if tints(vertex) {
			base[i] = float32(base[i] * vertex[i])
		}
	}
	return [4]float32{base[0], base[1], base[2], opacity}
}

// tints reports whether a color of the lit stream multiplies the material. The
// opacity is -1 in a mesh whose vertices have no colors of their own.
func tints(vertex [4]float32) bool { return vertex[3] >= 0 }

// resolve composes the solid colour with the base colour map at one UV.
func (m materialState) resolve(vertex [3]float32, uv [2]float32) [4]float32 {
	solid := m.solidColor([4]float32{vertex[0], vertex[1], vertex[2], -1})
	sample := m.baseColorMap.sampleRGB(uv)
	return [4]float32{
		float32(solid[0] * sample[0]),
		float32(solid[1] * sample[1]),
		float32(solid[2] * sample[2]),
		solid[3],
	}
}

type sceneLighting struct {
	// viewProj is the camera view-projection from the Scene uniform. The PCF
	// cascade selection reads view depth from its w lane, exactly as litWGSL
	// reads out.pos.w; the single-tap path selects by radial distance instead.
	viewProj       [16]float32
	lightViewProjs [3][16]float32
	cameraPos      [3]float32
	lightDir       [3]float32
	lightColor     [4]float32
	ambientColor   [4]float32
	skyColor       [4]float32
	groundColor    [4]float32
	cascadeSplits  [3]float32
	// envParams mirrors the Scene uniform lane litWGSL reads: x is the cubemap
	// intensity, y is the rotation about Y in radians, z is one when a cubemap
	// is authored. z stays zero for a scene with no environment map, and then
	// the whole image-based term drops out.
	envParams [4]float32
	envCube   textureBinding
	// panorama is the environment image. envParams.w is one more than its last mip
	// level, or zero for a scene without one. With baked image light envParams.w
	// is negative, envCube holds the radiance and panorama the BRDF table.
	panorama textureBinding
	// behind is the copy of the opaque scene that glass shows, and behindLevels how
	// many levels of it the frame has, or zero without glass.
	behind       textureBinding
	behindLevels float32
	irradiance   textureBinding
	probeSH      [7][4]float32
	// probeInfo and probeVolumes describe the environment probes.
	probeInfo    [4]float32
	probeVolumes [4]probeVolume
	shadow       *Texture
	shadowLayer  int

	// lights holds every authored scene light, in bundle order. litWGSL reads
	// the same records from a storage buffer at group 0 binding 5 and shades one
	// Cook-Torrance lobe per light.
	//
	// lightParams.x is the live record count and lightParams.y is the index of
	// the light the cascaded shadow map is fitted to. The storage buffer's
	// capacity is a power of two, so it runs past the count; bound on the count,
	// never on the buffer length, or a zero record shades as a black ambient
	// light at the origin.
	// localMap and localShadows belong to the lights without cascades.
	localMap     *Texture
	localShadows []localShadow
	rectTable    []byte // the table of rectangular lights, see rectLTCFit
	lights       []sceneLight
	lightParams  [4]float32

	// staticLightViewProj and staticParams mirror the static-layer lanes at
	// offsets 400 and 464 of the Scene uniform. staticParams.x is one when the
	// layer holds a map, and y is its depth bias. A uniform buffer that stops at
	// 400 bytes leaves both zero, which turns the layer off.
	staticLightViewProj [16]float32
	staticParams        [4]float32
	// fogParams mirrors the lane at offset 480: the fog color and its density.
	fogParams [4]float32
	// displayParams mirrors the lane at offset 496: one more than the tone curve
	// that the materials apply, or zero, the exposure, whether to encode sRGB, and
	// a flag for textured surfaces.
	displayParams [4]float32
	// wind and windGust mirror the lanes at 960 and 976, see windOffset.
	wind, windGust [4]float32
}

// sceneLight is one decoded record of the light storage buffer. Every field
// names the lane it comes from in the Light struct of litWGSL.
type sceneLight struct {
	position    [3]float32 // world position; a directional light leaves it zero
	kind        int        // 0 ambient, 1 directional, 2 point, 3 spot, 4 hemisphere, 5 rect-area
	direction   [3]float32 // the direction the light shines
	intensity   float32
	color       [3]float32 // colour, or the sky colour of a hemisphere light
	rangeLimit  float32    // zero means no windowed falloff
	decay       float32
	firstMap    int        // 1 + the first map of localShadows, or 0
	coneAngle   float32    // or the shape of an area light
	groundColor [3]float32 // hemisphere ground colour
	penumbra    float32    // spot penumbra, zero to one
	halfWidth   [3]float32 // half of one edge of a rect-area light
	halfHeight  [3]float32 // half of the other edge, or the radius of a tube along X
}

// lightKind codes. These are the codes lightKindCode in render/bundle writes and
// both browser renderers read. A light probe folds onto ambient, because a probe
// carries no position.
const (
	lightKindAmbient     = 0
	lightKindDirectional = 1
	lightKindPoint       = 2
	lightKindSpot        = 3
	lightKindHemisphere  = 4
	lightKindRectArea    = 5
)

// lightRecordSize is the byte size of one packed light: seven vec4 of float32.
// render/bundle/renderer.go writes this layout; keep the two in step.
const lightRecordSize = 112

// sceneUniformSize is the byte size of the Scene struct litWGSL reads: four mat4
// and nine vec4. It mirrors sceneUniformSize in render/bundle/renderer.go, and
// activeLighting reads every lane of it.
const sceneUniformSize = 400

// sceneUniformSizeWithStatic is the Scene struct size once the static shadow
// layer lanes are counted: a mat4 at 400 and a vec4 at 464. A buffer of exactly
// sceneUniformSize bytes is still a valid scene uniform without them.
const sceneUniformSizeWithStatic = 480

// sceneUniformSizeWithFog adds the fog vec4 at 480. A shorter buffer has no fog.
const sceneUniformSizeWithFog = 496

// sceneUniformSizeWithDisplay adds the display vec4 at 496. Without it an unlit
// color goes through the tone curve.
const sceneUniformSizeWithDisplay = 512

// sceneUniformSizeWithProbes adds the seven vec4 of the light probes at 512.
const sceneUniformSizeWithProbes = 624

// sceneUniformSizeWithVolumes adds the environment probes at 624: a vec4 and four
// volumes of five vec4.
const sceneUniformSizeWithVolumes = 960

// sceneUniformSizeWithWind adds the two vec4 of the wind at 960.
const sceneUniformSizeWithWind = 992

// staticShadowLayer is the array layer of the shadow map that holds the static
// layer. It follows the three cascade layers.
const staticShadowLayer = 3

func defaultSceneLighting() sceneLighting {
	state := sceneLighting{
		lightDir:     [3]float32{-0.4, -1.0, -0.3},
		lightColor:   [4]float32{1, 0.96, 0.9, 1},
		ambientColor: [4]float32{0.35, 0.38, 0.45, 0.35},
		skyColor:     [4]float32{0.8, 0.88, 1, 1},
		groundColor:  [4]float32{0.28, 0.24, 0.22, 1},
		envCube:      textureBinding{layer: -1},
		panorama:     textureBinding{layer: -1},
		irradiance:   textureBinding{layer: -1},
		shadowLayer:  -1,
	}
	for i := range state.lightViewProjs {
		state.lightViewProjs[i] = identityMat4()
	}
	state.lights = []sceneLight{keyLightFrom(state)}
	state.lightParams = [4]float32{1, 0, 0, 0}
	return state
}

// keyLightFrom builds one directional light out of the primary light lanes of
// the scene uniform.
//
// It exists because a caller may bind a scene uniform and no light storage
// buffer. Every such caller predates the light array, and the old single-light
// path shaded exactly one directional light from scene.lightDir and
// scene.lightColor, with the intensity in the alpha lane. Rebuilding that light
// keeps those callers rendering the image they rendered before, so no golden
// frame moves.
//
// resolveSceneLights in render/bundle always uploads at least one record, so the
// real path never reaches this.
func keyLightFrom(state sceneLighting) sceneLight {
	return sceneLight{
		kind:      lightKindDirectional,
		direction: state.lightDir,
		intensity: state.lightColor[3],
		color:     [3]float32{state.lightColor[0], state.lightColor[1], state.lightColor[2]},
		decay:     2,
	}
}

func (r *RenderPassEncoder) activeLighting() sceneLighting {
	state := defaultSceneLighting()
	bg := r.bindGroups[0]
	if bg == nil {
		bg = r.bindGroup
	}
	if bg == nil {
		return state
	}
	var localShadows gpu.BindGroupEntry
	for _, entry := range bg.desc.Entries {
		switch entry.Binding {
		case 0:
			buf, ok := entry.Buffer.(*Buffer)
			if !ok || buf == nil {
				continue
			}
			offset := entry.Offset
			// The guard covers every lane this switch reads. It used to stop at
			// 368, which is the offset of envParams and not its end, so the
			// envParams read below could run past a buffer of exactly 384 bytes.
			// lightParams ends at 400.
			if offset < 0 || offset+sceneUniformSize > len(buf.data) {
				continue
			}
			state.viewProj = readMat4At(buf, offset)
			for i := range state.lightViewProjs {
				state.lightViewProjs[i] = readMat4At(buf, offset+64+i*64)
			}
			state.cameraPos = readVec3At(buf.data, offset+256)
			state.lightDir = readVec3At(buf.data, offset+272)
			state.behindLevels = readFloat32At(buf.data, offset+284)
			state.lightColor = readVec4At(buf.data, offset+288)
			state.ambientColor = readVec4At(buf.data, offset+304)
			state.skyColor = readVec4At(buf.data, offset+320)
			state.groundColor = readVec4At(buf.data, offset+336)
			splits := readVec4At(buf.data, offset+352)
			state.cascadeSplits = [3]float32{splits[0], splits[1], splits[2]}
			state.envParams = readVec4At(buf.data, offset+368)
			state.lightParams = readVec4At(buf.data, offset+384)
			if offset+sceneUniformSizeWithStatic <= len(buf.data) {
				state.staticLightViewProj = readMat4At(buf, offset+400)
				state.staticParams = readVec4At(buf.data, offset+464)
			}
			if offset+sceneUniformSizeWithFog <= len(buf.data) {
				state.fogParams = readVec4At(buf.data, offset+480)
			}
			if offset+sceneUniformSizeWithDisplay <= len(buf.data) {
				state.displayParams = readVec4At(buf.data, offset+496)
			}
			if offset+sceneUniformSizeWithProbes <= len(buf.data) {
				for i := range state.probeSH {
					state.probeSH[i] = readVec4At(buf.data, offset+512+i*16)
				}
			}
			if offset+sceneUniformSizeWithVolumes <= len(buf.data) {
				state.probeInfo = readVec4At(buf.data, offset+624)
				for i := range state.probeVolumes {
					state.probeVolumes[i] = readProbeVolume(buf.data, offset+640+i*80)
				}
			}
			if offset+sceneUniformSizeWithWind <= len(buf.data) {
				state.wind, state.windGust = readVec4At(buf.data, offset+960), readVec4At(buf.data, offset+976)
			}
		case 5:
			buf, ok := entry.Buffer.(*Buffer)
			if !ok || buf == nil {
				continue
			}
			state.lights = decodeSceneLightsCached(buf, entry.Offset)
		case 1:
			view, ok := entry.TextureView.(*TextureView)
			if !ok || view == nil {
				continue
			}
			state.shadow = view.owner
			state.shadowLayer = view.layer
		case 3:
			view, ok := entry.TextureView.(*TextureView)
			if !ok || view == nil {
				continue
			}
			state.envCube = textureBinding{tex: view.owner, layer: view.layer}
		case 6:
			view, ok := entry.TextureView.(*TextureView)
			if !ok || view == nil {
				continue
			}
			state.panorama = textureBinding{tex: view.owner, layer: view.layer}
		case 8:
			view, ok := entry.TextureView.(*TextureView)
			if !ok || view == nil {
				continue
			}
			state.irradiance = textureBinding{tex: view.owner, layer: view.layer}
		case 9:
			if buf, ok := entry.Buffer.(*Buffer); ok && buf != nil && entry.Offset <= len(buf.data) {
				state.rectTable = buf.data[entry.Offset:]
			}
		case 10:
			if view, ok := entry.TextureView.(*TextureView); ok && view != nil {
				state.localMap = view.owner
			}
		case 11:
			localShadows = entry
		case 12:
			state.behind = boundTexture(entry)
			state.behind.clamped = true
		}
	}
	if buf, ok := localShadows.Buffer.(*Buffer); ok {
		state.localShadows = decodeLocalShadows(buf, localShadows.Offset, state.lights)
	}
	// A caller that bound a scene uniform and no light storage buffer gets the
	// primary light rebuilt as one directional record. Read keyLightFrom for why.
	if len(state.lights) == 0 {
		state.lights = []sceneLight{keyLightFrom(state)}
		state.lightParams[0] = 1
		state.lightParams[1] = 0
	}
	return state
}

// decodeSceneLightsCached decodes the light storage buffer once per upload.
//
// activeLighting runs once per draw call, so a scene with a thousand meshes
// decoded the same records a thousand times and allocated a slice each time. The
// buffer's write generation is the whole invalidation rule: a frame writes the
// lights once, before the first pass, so every draw in that frame reads the same
// bytes. A caller that never writes the buffer keeps the first decode, which is
// correct because the bytes never change either.
func decodeSceneLightsCached(buf *Buffer, offset int) []sceneLight {
	if buf.lightCache != nil && buf.lightCacheGen == buf.writeGeneration && buf.lightCacheAt == offset {
		return buf.lightCache
	}
	decoded := decodeSceneLights(buf.data, offset)
	buf.lightCache = decoded
	buf.lightCacheGen = buf.writeGeneration
	buf.lightCacheAt = offset
	return decoded
}

// decodeSceneLights reads every record the light storage buffer holds.
//
// It decodes the whole buffer, not the live count. The count lives in the scene
// uniform, which this switch may not have read yet, and shade bounds its loop on
// that count exactly as litWGSL does. Decoding the tail costs a few reads on a
// buffer whose capacity is at most 256 records.
func decodeSceneLights(data []byte, offset int) []sceneLight {
	if offset < 0 || offset > len(data) {
		return nil
	}
	data = data[offset:]
	count := len(data) / lightRecordSize
	if count == 0 {
		return nil
	}
	out := make([]sceneLight, count)
	for i := range out {
		base := i * lightRecordSize
		position := readVec4At(data, base+0)
		direction := readVec4At(data, base+16)
		color := readVec4At(data, base+32)
		params := readVec4At(data, base+48)
		ground := readVec4At(data, base+64)
		width, height := readVec4At(data, base+80), readVec4At(data, base+96)
		out[i] = sceneLight{
			position:    [3]float32{position[0], position[1], position[2]},
			kind:        int(position[3]),
			direction:   [3]float32{direction[0], direction[1], direction[2]},
			intensity:   direction[3],
			color:       [3]float32{color[0], color[1], color[2]},
			rangeLimit:  color[3],
			decay:       params[0],
			firstMap:    int(params[2]),
			coneAngle:   params[3],
			groundColor: [3]float32{ground[0], ground[1], ground[2]},
			penumbra:    ground[3],
			halfWidth:   [3]float32{width[0], width[1], width[2]},
			halfHeight:  [3]float32{height[0], height[1], height[2]},
		}
	}
	return out
}

// litProgram is the CPU copy of the fragment stage of litWGSL in
// render/bundle/lit.go. rasterizeTriangle runs it at every covered pixel, so a
// headless frame answers the same material question as the WebGPU backend.
//
// The model was Lambert diffuse plus an ambient dome until 2026-07-26. It carried
// no specular lobe, so roughness and metalness reached the uniform and left no
// mark on a pixel, and every material feature added for three.js parity was
// unverifiable by the only GPU-free oracle in the repository.
//
// Read litWGSL as the specification, not this file. Each term below names the
// shader line it copies. render/bundle/lit_drift_test.go records where litWGSL
// and the browser copies still disagree and which one this repository judges
// correct.
type litProgram struct {
	depthOnly bool
	motion    *motionProgram // replaces the lighting in the motion pass
	// normalsOnly stores the normal and the roughness instead of the light.
	normalsOnly bool
	// strengthOnly stores how strongly light spreads under the surface.
	strengthOnly bool
	// weighted adds up see-through surfaces in any order, or is nil.
	weighted *weightedProgram
	// orientation is the sign of the current instance's model determinant, set
	// per instance by rasterizeDraw. Zero means no instance matrix, so no winding
	// test.
	orientation float32
	// tinted is true while the vertices of the mesh have colors of their own.
	tinted bool
	// instanceColor is the color of the current instance, white when it has none.
	instanceColor [4]float32
	lighting      sceneLighting
	material      materialState

	// light is the direction toward the primary light, which is the light the
	// cascade fit uses. litWGSL keeps it as `let L = normalize(-scene.lightDir.xyz)`
	// outside its light loop and takes the Fresnel term of the image-based
	// lighting block from it, so a cubemap keeps the response it had before the
	// light array arrived. It is constant for a draw, so resolve it once.
	light [3]float32

	// lights is the slice shade loops over, already cut to the live count the
	// scene uniform carries. shadowLight is the index inside it that reads the
	// cascaded shadow map, or -1 when no light does.
	lights      []sceneLight
	shadowLight int

	// glassScale is that of the current instance.
	glassScale float32

	// clockwise is true for a pipeline whose front faces are those.
	clockwise bool

	// backSide is true while the fill draws a triangle that faces away.
	backSide bool

	// ground gives a terrain its surface, or is nil.
	ground *terrain
}

// tint applies the instance color to the solid color of a vertex.
func (p *litProgram) tint(solid [4]float32) [4]float32 {
	for i := 0; i < 3; i++ {
		solid[i] = float32(solid[i] * p.instanceColor[i])
	}
	solid[3] = float32(solid[3] * p.instanceColor[3])
	return solid
}

// opacity returns the opacity of a pixel without its texture. Without vertex colors
// it is the same everywhere, and the interpolated value would not be exact.
func (p *litProgram) opacity(interpolated float32) float32 {
	if p.tinted {
		return interpolated
	}
	return float32(p.material.opacity * p.instanceColor[3])
}

// maxLight is the brightest color that a shader writes. The scene is drawn into half
// floats, which end at 65504, and more would become infinite.
const maxLight = 65000

func limitLight(color [3]float32) [3]float32 {
	return [3]float32{min(color[0], maxLight), min(color[1], maxLight), min(color[2], maxLight)}
}

// finish mirrors finish in litWGSL: an opaque material ignores its opacity, and
// a blended one gives premultiplied color.
func (p *litProgram) finish(color [3]float32, opacity float32) [4]float32 {
	color = limitLight(color)
	if p.material.look&lookBlended == 0 {
		return [4]float32{color[0], color[1], color[2], 1}
	}
	a := clamp01f(opacity)
	out := [4]float32{float32(color[0] * a), float32(color[1] * a), float32(color[2] * a), a}
	if p.material.look&lookAdditive != 0 {
		out[3] = 0
	}
	return out
}

// encodeDisplay mirrors encodeDisplay in litWGSL.
func (l *sceneLighting) encodeDisplay(color [3]float32) [3]float32 {
	for i, v := range color {
		color[i] = maxF(v, 0)
		if l.displayParams[2] > 0.5 {
			color[i] = encodeSRGBChannel(color[i])
		}
	}
	return color
}

// toDisplay mirrors toDisplay in litWGSL.
func (l *sceneLighting) toDisplay(light [3]float32) [3]float32 {
	curve := l.displayParams[0]
	if curve == 0 {
		return light
	}
	color := applyToneMap(light, curve-1, l.displayParams[1])
	if curve == 4 {
		return color
	}
	return l.encodeDisplay(color)
}

// newLitProgram binds one lighting state to one material and precomputes the
// per-draw constants.
func newLitProgram(lighting sceneLighting, material materialState) litProgram {
	// Cut the light slice to the live count. The storage buffer's capacity is a
	// power of two, so the tail holds zero records, and a zero record decodes to
	// a black ambient light. litWGSL takes the same minimum.
	count := int(maxF(lighting.lightParams[0], 0))
	if count > len(lighting.lights) {
		count = len(lighting.lights)
	}
	return litProgram{
		lighting: lighting,
		material: material,
		light: normalize3([3]float32{
			-lighting.lightDir[0], -lighting.lightDir[1], -lighting.lightDir[2],
		}),
		lights:      lighting.lights[:count],
		shadowLight: int(lighting.lightParams[1]),
	}
}

// pointLightAttenuation is the distance falloff of a point or spot light.
//
// The light falls off by the inverse power of its decay. A light with a range
// fades that out to nothing at the range, with the window three.js uses. Both
// browser renderers and litWGSL carry the same two expressions.
func pointLightAttenuation(dist, rangeLimit, decay float32) float32 {
	if rangeLimit > 0 {
		if dist >= rangeLimit {
			return 0
		}
		ratio := clamp01f(1 - float32(det.Pow(float64(dist/rangeLimit), float64(rangeWindowExponent))))
		return ratio * ratio / max32(float32(det.Pow(float64(dist), float64(decay))), attenuationFloor)
	}
	return 1 / max32(float32(det.Pow(float64(dist), float64(decay))), attenuationFloor)
}

// spotConeAttenuation is the cone falloff of a spot light. L points from the
// surface toward the light and spotDir is the direction the light shines. A
// penumbra of zero gives a hard edge; a penumbra of one fades from the axis.
func spotConeAttenuation(L, spotDir [3]float32, angle, penumbra float32) float32 {
	axis := normalize3(spotDir)
	cosAngle := dotVec3(L, [3]float32{-axis[0], -axis[1], -axis[2]})
	outerCos := float32(det.Cos(float64(angle)))
	innerCos := float32(det.Cos(float64(angle * (1 - penumbra))))
	return clamp01f((cosAngle - outerCos) / max32(innerCos-outerCos, spotConeFloor))
}

func max32(a, b float32) float32 {
	if a > b {
		return a
	}
	return b
}

// fragment is one interpolated surface point: the CPU equivalent of the VSOut
// litWGSL receives.
//
// base is the solid material colour before the base colour map. frame is the
// texture-space basis of the triangle, which a normal map needs and every other
// material reads past.
type fragment struct {
	base            [3]float32
	world           [3]float32
	normal          [3]float32
	uv              [2]float32
	frame           tangentFrame
	reliefDepth, ao float32
	// turn is how fast the shaded normal changes from pixel to pixel: the squared
	// lengths of both screen derivatives, added.
	turn float32
	// groundNormal and groundRoughness are those of the layers of the terrain. The
	// roughness is zero on everything else.
	groundNormal    [3]float32
	groundRoughness float32
}

// tangentFrame is the texture-space tangent of one triangle.
//
// litWGSL derives the same basis from screen-space derivatives, because a
// fragment shader cannot see the other two corners of its triangle. A CPU
// rasterizer can, so it solves the same equation from the triangle itself. The
// two agree on a planar triangle, and this form carries no quad quantization.
// lit_drift_test.go records the tangent basis as a known divergence from the
// browser, which uses an authored vertex tangent.
type tangentFrame struct {
	tangent [3]float32
	valid   bool
	flip    bool
}

// triangleTangent solves the same linear system litWGSL solves with dpdx and
// dpdy. Substituting the two triangle edges for the two screen derivatives gives
// the same tangent, because both pairs span the same surface.
func triangleTangent(verts [3]rasterVertex) tangentFrame {
	e1 := subVec3(verts[1].world, verts[0].world)
	e2 := subVec3(verts[2].world, verts[0].world)
	du1 := verts[1].uv[0] - verts[0].uv[0]
	dv1 := verts[1].uv[1] - verts[0].uv[1]
	du2 := verts[2].uv[0] - verts[0].uv[0]
	dv2 := verts[2].uv[1] - verts[0].uv[1]
	det := float32(du1*dv2) - float32(du2*dv1)
	if absf(det) < 1e-8 {
		return tangentFrame{}
	}
	inv := 1 / det
	tangent := [3]float32{
		float32((float32(e1[0]*dv2) - float32(e2[0]*dv1)) * inv),
		float32((float32(e1[1]*dv2) - float32(e2[1]*dv1)) * inv),
		float32((float32(e1[2]*dv2) - float32(e2[2]*dv1)) * inv),
	}
	if length3(tangent) < 1e-8 {
		return tangentFrame{}
	}
	// Determine handedness from dP/dv, including mirrored islands.
	dv := scaleVec3(subVec3(scaleVec3(e2, du1), scaleVec3(e1, du2)), inv)
	flip := dotVec3(crossVec3(verts[0].normal, tangent), dv) < 0
	return tangentFrame{tangent: tangent, valid: true, flip: flip}
}

// perturbNormal rotates the geometric normal by a tangent-space normal map
// sample. It copies perturbNormal in litWGSL, including the Gram-Schmidt step
// that squares the tangent against the normal.
func perturbNormal(geomN [3]float32, frame tangentFrame, sample [3]float32, tilt [2]float32) [3]float32 {
	tangent, bitangent, ok := frame.axes(geomN)
	if !ok {
		return geomN
	}
	mapped := [3]float32{float32((sample[0]*2 - 1) * tilt[0]), float32((sample[1]*2 - 1) * tilt[1]), sample[2]*2 - 1}
	return normalize3([3]float32{
		float32(tangent[0]*mapped[0]) + float32(bitangent[0]*mapped[1]) + float32(geomN[0]*mapped[2]),
		float32(tangent[1]*mapped[0]) + float32(bitangent[1]*mapped[1]) + float32(geomN[1]*mapped[2]),
		float32(tangent[2]*mapped[0]) + float32(bitangent[2]*mapped[1]) + float32(geomN[2]*mapped[2]),
	})
}

// distributionGGX is the Trowbridge-Reitz normal distribution, copied from
// litWGSL. It sets the width of the specular highlight.
func distributionGGX(NdotH, roughness float32) float32 {
	a := float32(roughness * roughness)
	a2 := float32(a * a)
	d := float32(NdotH*NdotH*(a2-1)) + 1
	return a2 / (float32(math.Pi*d*d) + 1e-7)
}

// geometrySmith is the Hammon height-correlated Smith visibility term, copied
// from litWGSL. It already contains the 1/(4 NdotL NdotV) factor, so the caller
// multiplies D, G and F and divides by nothing.
//
// This is the one term where the Go shader and the browser shaders disagree on
// purpose. lit_drift_test.go row "specular-geometry-term" holds the measurement
// and the verdict: the correlated form approaches no masking as the surface
// approaches a mirror, and the browser Schlick form never does.
func geometrySmith(NdotV, NdotL, roughness float32) float32 {
	a := float32(roughness * roughness)
	ggxV := float32(NdotL * (float32(NdotV*(1-a)) + a))
	ggxL := float32(NdotV * (float32(NdotL*(1-a)) + a))
	return 0.5 / max(ggxV+ggxL, 1e-5)
}

// fresnelSchlick is the Schlick approximation with an explicit F90, copied
// from litWGSL. The fifth power runs as four multiplications, because math.Pow
// on a constant integer exponent costs about twenty times as much and this
// call sits in the pixel loop.
func fresnelSchlick(f0 [3]float32, f90 float32, VdotH float32) [3]float32 {
	t := clamp01f(1 - VdotH)
	t2 := float32(t * t)
	k := float32(t2 * t2 * t)
	return [3]float32{
		f0[0] + float32((f90-f0[0])*k),
		f0[1] + float32((f90-f0[1])*k),
		f0[2] + float32((f90-f0[2])*k),
	}
}

// approximateDFG fits the split-sum BRDF table, copied from litWGSL: the first
// number scales F0 and the second F90.
func approximateDFG(NdotV, roughness float32) [2]float32 {
	x := 1 - roughness
	y := 0.0425 - float32(roughness*0.0275)
	a004 := float32(min(float32(x*x), float32(det.Exp2(float64(-9.28*float64(NdotV)))))*x) + y
	return [2]float32{
		1.04 - float32(roughness*0.572) - float32(1.04*a004),
		float32(roughness*0.022) - 0.04 + float32(1.04*a004),
	}
}

// scatteringEnergy scales a direct lobe by the light that bounces between the
// facets of a rough surface, which a single lobe loses.
func scatteringEnergy(f0 [3]float32, dfg [2]float32) [3]float32 {
	lost := 1/max(dfg[0]+dfg[1], 0.05) - 1
	return [3]float32{1 + float32(f0[0]*lost), 1 + float32(f0[1]*lost), 1 + float32(f0[2]*lost)}
}

// rotateEnvY turns a direction about the Y axis, copied from litWGSL. It applies
// the authored environment rotation to a cubemap lookup.
func rotateEnvY(v [3]float32, radians float32) [3]float32 {
	if radians == 0 {
		return v
	}
	c := float32(det.Cos(float64(radians)))
	s := float32(det.Sin(float64(radians)))
	return [3]float32{float32(v[0]*c) + float32(v[2]*s), v[1], float32(v[2]*c) - float32(v[0]*s)}
}

// The constants below are the numbers litProgram.shade shares with litWGSL in
// render/bundle/lit.go. Naming them buys one thing: lit_parity_test.go compares
// each value against the shader source, so a change to one copy fails a test
// instead of producing a picture only one backend draws.
//
// The name of each constant is the identifier used by the pinned row that guards
// it. Do not change a value here without changing litWGSL and the browser copies
// in the same commit.
const (
	// dielectricF0 is the normal-incidence reflectance of a non-metal with no
	// authored IOR. The shaders read the authored lane from the material
	// uniform; this constant is only the fallback for a missing lane.
	dielectricF0 = float32(0.04)
	// roughnessFloor stops a polished material collapsing to a pinpoint mirror.
	roughnessFloor = float32(0.04)
	// coatRoughnessFloor and coatLightLimit bound the highlight of the clear coat.
	coatRoughnessFloor = float32(0.06)
	coatLightLimit     = float32(64)
	// envSpecularRoughFade is how fast a rough surface loses its cubemap
	// reflection.
	envSpecularRoughFade = float32(0.65)
	// rangeWindowExponent shapes the window a ranged point or spot light fades
	// through. three.js uses the fourth power and both browser renderers copy it.
	rangeWindowExponent = float32(4)
	// attenuationFloor stops a light at zero distance dividing by zero.
	attenuationFloor = float32(0.0001)
	// spotConeFloor stops a spot light with a zero-width penumbra band dividing
	// by zero.
	spotConeFloor = float32(0.001)
)

// shade evaluates the material at one surface point.
//
// directLight sums one Cook-Torrance lobe per scene light. It is the CPU copy of
// the light loop in litWGSL, term for term and branch for branch.
//
// The kinds are the codes both browser renderers use: ambient, directional,
// point, spot and hemisphere. Ambient and hemisphere carry no bidirectional
// reflectance distribution function and no cosine term, so each adds a flat
// product and skips the lobe. rectAreaRadiance shades a rect-area light.
//
// The cascades are fitted to the primary directional light. The other lights
// have maps of their own.
func (p *litProgram) directLight(
	f fragment,
	coat clearCoat,
	fuzz *fabricSheen,
	brushed *brushedHighlight,
	N, V [3]float32,
	thin thinSurface,
	bodyColor, f0 [3]float32,
	f90 float32,
	dielectricF0 [3]float32,
	dielectricF90 float32,
	metalness, roughness, NdotV float32,
	energy [3]float32,
) [3]float32 {
	const invPi = float32(1 / math.Pi)
	var sum [3]float32
	if p.lighting.probeSH[6][3] > 0 {
		sum = p.lighting.probeDiffuse(N)
		for i := range sum {
			sum[i] = float32(sum[i] * thin.even[i] * f.ao)
		}
	}
	for index := range p.lights {
		light := &p.lights[index]
		switch light.kind {
		case lightKindAmbient:
			for i := 0; i < 3; i++ {
				sum[i] += float32(thin.even[i] * light.color[i] * light.intensity * f.ao)
			}
			continue
		case lightKindHemisphere:
			hemiBlend := N[1]*0.5 + 0.5
			for i := 0; i < 3; i++ {
				hemiColor := mix(light.groundColor[i], light.color[i], hemiBlend)
				sum[i] += float32(thin.even[i] * hemiColor * light.intensity * f.ao)
				if thin.share > 0 {
					across := mix(light.color[i], light.groundColor[i], hemiBlend) - hemiColor
					sum[i] += float32(across * light.intensity * f.ao * thin.body[i] * (1 - metalness))
				}
			}
			continue
		case lightKindRectArea:
			added := p.rectAreaRadiance(light, f.world, N, V, thin.front, thin.behind, f0, f90, metalness, roughness, NdotV)
			for i := range sum {
				sum[i] += added[i]
			}
			continue
		}

		var L [3]float32
		attenuation := float32(1)
		switch light.kind {
		case lightKindDirectional:
			L = normalize3([3]float32{-light.direction[0], -light.direction[1], -light.direction[2]})
			if f.reliefDepth > 0 {
				attenuation = p.material.reliefShadow(f, L)
				f.reliefDepth = 0
			}
		case lightKindSpot:
			toLight := subVec3(light.position, f.world)
			dist := length3(toLight)
			L = scaleVec3(toLight, 1/max32(dist, 0.0001))
			cone := spotConeAttenuation(L, light.direction, light.coneAngle, light.penumbra)
			attenuation = float32(pointLightAttenuation(dist, light.rangeLimit, light.decay) * cone)
		default:
			toLight := subVec3(light.position, f.world)
			dist := length3(toLight)
			L = scaleVec3(toLight, 1/max32(dist, 0.0001))
			attenuation = pointLightAttenuation(dist, light.rangeLimit, light.decay)
		}
		if attenuation == 0 {
			continue // out of its range or cone
		}

		H := normalize3(add3(V, L))
		facing := dotVec3(N, L)
		if facing <= 0 && thin.share <= 0 {
			continue
		}
		NdotL := max(0, facing)
		NdotH := max(0, dotVec3(N, H))
		VdotH := max(0, dotVec3(V, H))

		fresnel := fresnelSchlick(f0, f90, VdotH)
		fdiel := fresnelSchlick(dielectricF0, dielectricF90, VdotH)
		dielectricMax := max32(fdiel[0], max32(fdiel[1], fdiel[2]))
		var dg float32
		if brushed.strength > 0 {
			dg = brushed.lobe(N, V, L, H, roughness)
		} else {
			dg = float32(distributionGGX(NdotH, roughness) * geometrySmith(NdotV, NdotL, roughness))
		}

		shadow := float32(1)
		if p.material.look&lookNoShadow != 0 {
			shadow = 1
		} else if light.kind == lightKindDirectional && index == p.shadowLight {
			shadow = p.lighting.sampleShadow(f.world)
		} else if light.firstMap > 0 {
			shadow = p.lighting.sampleLocalShadow(light, f.world)
		}
		if facing <= 0 {
			// The light is on the other side. Only a thin surface shows it.
			for i := range sum {
				radiance := float32(light.color[i] * light.intensity * attenuation)
				sum[i] += float32(thin.behind[i] * invPi * radiance * -facing * shadow)
			}
			continue
		}
		sheenScale, sheenLight := float32(1), float32(0)
		if fuzz.peak > 0 && NdotL > 0 {
			sheenScale = 1 - float32(fuzz.peak*max(fuzz.share, fuzz.albedo(NdotL)))
			sheenLight = fuzz.lobe(NdotH, NdotV, NdotL)
		}
		coatFresnel, coatLight := float32(0), float32(0)
		if coat.strength > 0 {
			coatFresnel, coatLight = coat.light(V, L, H, NdotL, VdotH)
		}
		for i := 0; i < 3; i++ {
			// Energy conservation: the diffuse weight is a scalar built from
			// the dielectric Fresnel alone, so the dielectric specular tint
			// no longer adds an inverse RGB tint to the diffuse lobe; the
			// base colour still multiplies the diffuse term itself.
			kD := float32((1 - dielectricMax) * (1 - metalness))
			diffuse := float32(kD * bodyColor[i] * invPi)
			specular := float32(dg * fresnel[i] * energy[i])
			// The falloff rides in the radiance, exactly as litWGSL puts it
			// there, so the direct term is the same product in both copies.
			radiance := float32(light.color[i] * light.intensity * attenuation)
			sum[i] += float32((float32((float32((diffuse+specular)*sheenScale)+float32(fuzz.color[i]*sheenLight))*(1-coatFresnel)) + coatLight) * radiance * NdotL * shadow)
		}
	}
	return sum
}

// Every term below carries the name it has in litWGSL, in the same order, so the
// two copies can be read side by side. A term whose parameter is zero contributes
// exactly zero, so the guards that skip those terms change no pixel; they only
// keep a plain dielectric off the cost of five physical lobes.
func (p *litProgram) bentNormal(f fragment, geomN [3]float32) [3]float32 {
	if f.groundRoughness > 0 {
		return f.groundNormal
	}
	m, N := &p.material, geomN
	if m.hasNormalMap {
		tilt := [2]float32{m.normalScale, m.normalScale}
		if p.backSide {
			tilt[0] = -tilt[0]
		}
		N = perturbNormal(geomN, f.frame, m.normalMap.sampleRGB(f.uv), tilt)
	}
	if p.backSide {
		N = scaleVec3(N, -1)
	}
	return N
}

// filteredRoughness mirrors specularRoughness in litWGSL.
func (m *materialState) filteredRoughness(f fragment, roughness float32) float32 {
	kernel := min(float32(2*m.specularAA[0]*f.turn), m.specularAA[1])
	if !(kernel > 0) {
		return roughness
	}
	square := float32(roughness * roughness)
	return float32(math.Sqrt(math.Sqrt(float64(min(float32(square*square)+kernel, 1)))))
}

// normalTurn measures fragment.turn as a GPU does, over the block of two by two
// pixels that holds x and y.
func (p *litProgram) normalTurn(verts [3]rasterVertex, frame tangentFrame, x, y int) float32 {
	at := func(x, y int) [3]float32 {
		f := surfacePoint(verts, x, y)
		f.frame = frame
		if p.material.parallaxScale > 0 && frame.valid {
			p.displace(&f)
		}
		return p.bentNormal(f, normalize3(f.normal))
	}
	left, top := x&^1, y&^1
	dx := subVec3(at(left+1, y), at(left, y))
	dy := subVec3(at(x, top+1), at(x, top))
	return dotVec3(dx, dx) + dotVec3(dy, dy)
}

// surfacePoint interpolates the triangle at a pixel, which may lie outside it.
func surfacePoint(verts [3]rasterVertex, x, y int) (f fragment) {
	a, b, c := [2]float32{verts[0].x, verts[0].y}, [2]float32{verts[1].x, verts[1].y}, [2]float32{verts[2].x, verts[2].y}
	pixel := [2]float32{float32(x) + 0.5, float32(y) + 0.5}
	weights := [3]float32{edge(b, c, pixel), edge(c, a, pixel), edge(a, b, pixel)}
	total := float32(0)
	for i := range weights {
		weights[i] = float32(weights[i] * verts[i].invW)
		total += weights[i]
	}
	if total == 0 {
		return f
	}
	for i, vertex := range verts {
		weight := weights[i] / total
		for k := range f.world {
			f.world[k] += float32(vertex.world[k] * weight)
			f.normal[k] += float32(vertex.normal[k] * weight)
		}
		f.uv[0] += float32(vertex.uv[0] * weight)
		f.uv[1] += float32(vertex.uv[1] * weight)
	}
	return f
}

// normalRoughness mirrors fs_normals in litWGSL.
func (p *litProgram) normalRoughness(f fragment) [4]float32 {
	m := &p.material
	n := p.bentNormal(f, normalize3(f.normal))
	roughness := clampRange(m.roughness, roughnessFloor, 1)
	if m.look&lookUnlit == 0 {
		roughness, _, _ = m.surfaceFactors(f.uv)
		if f.groundRoughness > 0 {
			roughness = f.groundRoughness
		}
		roughness = m.filteredRoughness(f, clampRange(roughness, roughnessFloor, 1))
	}
	return [4]float32{float32(n[0]*0.5) + 0.5, float32(n[1]*0.5) + 0.5, float32(n[2]*0.5) + 0.5, roughness}
}

func (p *litProgram) shade(f fragment) [3]float32 {
	m := &p.material
	l := &p.lighting

	geomN := normalize3(f.normal)
	N := p.bentNormal(f, geomN)
	V := normalize3(subVec3(l.cameraPos, f.world))
	// The primary light decides the Fresnel term the image-based lighting block
	// reuses. litWGSL keeps the same two lines outside its light loop.
	H := normalize3(add3(V, p.light))

	NdotV := max(1e-4, dotVec3(N, V))
	VdotH := max(0, dotVec3(V, H))

	// Base colour: the solid colour the vertex carried, modulated by the base
	// colour map. A texture tints, it does not replace.
	sample := m.baseColorMap.sampleRGB(f.uv)
	baseColor := [3]float32{
		float32(f.base[0] * sample[0]),
		float32(f.base[1] * sample[1]),
		float32(f.base[2] * sample[2]),
	}

	// Emissive. The map replaces the base colour; it does not tint it. An
	// authored emissive colour replaces it too, and tints the map.
	var emissive [3]float32
	if m.emissiveScale != 0 {
		emissiveColor := baseColor
		if m.hasEmissiveMap {
			emissiveColor = m.emissiveMap.sampleRGB(f.uv)
		}
		if tint := m.emissionColor; tint[3] > 0 {
			if !m.hasEmissiveMap {
				emissiveColor = [3]float32{1, 1, 1}
			}
			for i := range emissiveColor {
				emissiveColor[i] = float32(emissiveColor[i] * tint[i])
			}
		}
		for i := range emissive {
			emissive[i] = float32(emissiveColor[i] * m.emissiveScale)
		}
	}
	if m.look&lookUnlit != 0 {
		if l.displayParams[0] > 0 {
			return l.encodeDisplay(add3(baseColor, emissive))
		}
		return add3(baseColor, emissive)
	}

	// glTF 2.0 packs roughness in green and metalness in blue. Read the same two
	// channels litWGSL reads, or a packed texture drives both factors from the
	// occlusion channel.
	roughness, metalness, ao := m.surfaceFactors(f.uv)
	f.ao = ao
	if f.groundRoughness > 0 {
		roughness = f.groundRoughness
	}
	roughness = m.filteredRoughness(f, clampRange(roughness, roughnessFloor, 1))

	// F0 is the effective dielectric F0 the material preparation uploaded
	// (min(IOR F0 * colour, 1) * intensity), and F90 its grazing reflectance
	// (the intensity). A fully metallic surface takes the base colour
	// exactly, so no dielectric lane can leak in through lerp rounding.
	specF0, specF90 := m.dielectricAt(f.uv)
	f0 := [3]float32{
		mix(specF0[0], baseColor[0], metalness),
		mix(specF0[1], baseColor[1], metalness),
		mix(specF0[2], baseColor[2], metalness),
	}
	f90 := mix(specF90, float32(1), metalness)
	if metalness >= 1 {
		f0 = baseColor
		f90 = 1
	}
	if iridescence := clamp01f(m.iridescence); iridescence > 0.0001 {
		film := m.filmReflectance(f0, NdotV, m.filmThickness(f.uv))
		for i := range f0 {
			f0[i] = mix(f0[i], film[i], iridescence)
		}
	}
	// Fresnel at the primary light. The image-based terms at the end reuse it,
	// so a cubemap keeps the exact response it had before the light array
	// arrived. Each light in the loop below computes its own pair. The
	// diffuse weight is a scalar built from the dielectric Fresnel alone:
	// (1 - maxRGB(Fdiel)) * (1 - metalness). The earlier componentwise mixed
	// form tinted the diffuse by the metallic Fresnel and double-counted the
	// base colour; the browser copy still does. See the divergence ledger.
	fresnel := fresnelSchlick(f0, f90, VdotH)
	fdiel := fresnelSchlick(specF0, specF90, VdotH)
	kD := float32((1 - max32(fdiel[0], max32(fdiel[1], fdiel[2]))) * (1 - metalness))

	dfg := approximateDFG(NdotV, roughness)
	if l.envParams[3] < 0 {
		dfg = l.bakedDFG(NdotV, roughness)
	}

	coat := clearCoat{strength: clamp01f(m.clearcoat), roughness: m.mappedCoatRoughness(f.uv), normal: geomN}
	if p.backSide {
		coat.normal = scaleVec3(coat.normal, -1)
	}
	coat.normal = m.mappedCoatNormal(f, geomN, coat.normal)

	fuzz := m.mappedSheen(f.uv).seen(NdotV)
	stretch, turn := m.mappedStretch(f.uv)
	brushed := newBrushedHighlight(stretch, turn, f.frame, geomN, N)
	mirrorRay := reflect3(V, brushed.bentNormal(N, V, roughness))

	// What passes through the surface scatters no light in it.
	transmission := float32(clamp01f(m.transmission) * (1 - metalness) * m.mappedTransmission(f.uv))
	thin := m.shineThrough(f.uv, baseColor, specF0, metalness, transmission)
	bodyColor := scaleVec3(thin.front, 1-transmission)
	evenBody := add3(bodyColor, thin.body)

	// Direct light: one Cook-Torrance lobe per scene light, summed.
	direct := p.directLight(f, coat, &fuzz, &brushed, N, V, thin, bodyColor, f0, f90, specF0, specF90, metalness, roughness, NdotV, scatteringEnergy(f0, dfg))

	// Environment ambient: three independent terms, each gated by its own
	// intensity only. The sky and ground intensities arrive premultiplied into
	// the colour from resolveHemisphereAmbient in render/bundle/renderer.go.
	color := direct
	hemi := clamp01f(N[1]*0.5 + 0.5)
	var ambient, envDiffuse [3]float32
	for i := 0; i < 3; i++ {
		envDiffuse[i] = float32(l.ambientColor[i]*l.ambientColor[3]) +
			float32(l.skyColor[i]*hemi) + float32(l.groundColor[i]*(1-hemi))
		light := float32(envDiffuse[i] * bodyColor[i])
		if thin.share > 0 {
			behind := float32(l.ambientColor[i]*l.ambientColor[3]) + float32(l.skyColor[i]*(1-hemi)) + float32(l.groundColor[i]*hemi)
			light += float32(behind * thin.body[i])
		}
		ambient[i] = float32(light * ao)
		color[i] += ambient[i]
	}

	// Image-based lighting. envParams.z is zero for a scene with no environment
	// map, and then this whole block contributes nothing.
	if l.envParams[2] != 0 && l.envCube.bound() {
		rotation := l.envParams[1]
		diffuseEnv := l.envCube.sampleCube(rotateEnvY(N, rotation))
		reflected := mirrorRay
		specularEnv := l.envCube.sampleCube(rotateEnvY(reflected, rotation))
		gain := float32(l.envParams[0] * l.envParams[2] * ao)
		roughFade := 1 - float32(roughness*envSpecularRoughFade)
		for i := 0; i < 3; i++ {
			cubeDiffuse := float32(diffuseEnv[i] * evenBody[i] * kD)
			cubeSpecular := float32(specularEnv[i] * fresnel[i] * roughFade)
			color[i] += float32((cubeDiffuse + cubeSpecular) * gain)
		}
	}

	if l.envParams[3] > 0 {
		light := l.panoramaLight(N, mirrorRay, bodyColor, thin.body, f0, f90, specF0, specF90, metalness, roughness, NdotV)
		for i := range color {
			color[i] += float32(light[i] * ao)
		}
	} else if l.envParams[3] < 0 {
		light := l.bakedLight(N, mirrorRay, evenBody, f0, f90, specF0, specF90, metalness, roughness, dfg)
		for i := range color {
			color[i] += float32(light[i] * ao)
		}
	}

	if fuzz.peak > 0 {
		light := l.sheenSurroundings(N)
		for i := range color {
			around := color[i] - direct[i]
			color[i] += float32(fuzz.color[i]*fuzz.share*(envDiffuse[i]+light[i])*ao) - float32(around*fuzz.peak*fuzz.share)
		}
	}
	if coat.strength > 0 {
		// Only the light around is left to coat: directLight coated its own.
		mirrored := l.coatReflection(reflect3(V, coat.normal), coat.roughness)
		edge := l.coatEdge(coat, V)
		for i := range color {
			around := color[i] - direct[i]
			color[i] += float32((float32((envDiffuse[i]+mirrored[i])*ao) - around) * edge)
		}
	}

	// Glass shows the scene behind it.
	var shown [3]float32
	if transmission > 0 {
		glassEdge := fresnelSchlickRoughness(specF0, specF90, NdotV, roughness)
		var mirrored [3]float32
		if l.envParams[2] == 0 && l.envParams[3] == 0 {
			// An environment image has its reflection above. Without one, glass
			// mirrors the ambient light.
			mirrored = l.surroundings(reflect3(V, N), roughness)
		}
		through := p.throughGlass(f.world, N, V, roughness, m.mappedThickness(f.uv))
		for i := range color {
			color[i] += float32(transmission * float32(glassEdge[i]*mirrored[i]*ao))
			shown[i] = float32(transmission * float32((1-glassEdge[i])*through[i]))
		}
	}

	if l.probeInfo[0] > 0 {
		around := subVec3(color, direct)
		color = add3(direct, l.probeLight(around, f.world, N, V, NdotV, evenBody, f0, f90, specF0, specF90, metalness, roughness, coat.strength, coat.roughness, ao))
	}

	// The emissive term is added after the light, so a dark face still glows.
	color = add3(color, emissive)
	color = add3(color, shown)

	// Rim: light at the silhouette, on top of the lit surface.
	if rim := m.rimLight; rim[3] > 0 {
		weight := float32(det.Pow(float64(clamp01f(1-NdotV)), float64(rim[3])))
		for i := 0; i < 3; i++ {
			color[i] += float32(rim[i] * weight)
		}
	}

	// Fog: fade the finished color toward the fog color with the square of the
	// distance.
	if density := l.fogParams[3]; density > 0 {
		toCamera := subVec3(f.world, l.cameraPos)
		squared := float64(float32(density*density) * dotVec3(toCamera, toCamera))
		factor := clamp01f(float32(det.Exp(-squared)))
		for i := 0; i < 3; i++ {
			color[i] = mix(l.fogParams[i], color[i], factor)
		}
	}
	return l.toDisplay(color)
}

// sampleShadow combines the cascaded map and the static layer with min, so
// either one can darken a point. Each returns 1 when it has nothing to say.
func (l sceneLighting) sampleShadow(worldPos [3]float32) float32 {
	if l.shadow == nil || l.shadow.width <= 0 || l.shadow.height <= 0 {
		return 1
	}
	return minF(l.sampleCascadeShadow(worldPos), l.sampleStaticShadow(worldPos))
}

// sampleCascadeShadow mirrors sampleShadow in litWGSL. With PCF off it
// selects a cascade by radial distance from the camera and takes one tap.
// With PCF on (lightParams.z) it selects by view depth (the clip-space w the
// vertex shader emits), blends across the far edge of the selected cascade
// band, and takes the four rotated taps of sampleShadowCascade.
func (l sceneLighting) sampleCascadeShadow(worldPos [3]float32) float32 {
	if l.lightParams[2] <= 0 {
		return l.sampleCascadeTap(worldPos, l.pickCascade(worldPos))
	}
	viewZ := transformToClip(l.viewProj, worldPos)[3]
	if l.lightParams[3] > 0 {
		// The clip W of an orthographic camera is always one.
		viewZ = length3(subVec3(worldPos, l.cameraPos))
	}
	idx := l.pickCascadeViewZ(viewZ)
	if l.cascadeSplits[2] > 0 && viewZ >= l.cascadeSplits[2] {
		return 1
	}
	far := l.cascadeSplits[idx]
	var near float32
	if idx > 0 {
		near = l.cascadeSplits[idx-1]
	}
	band := maxF(float32((far-near)*0.12), 0.0001)
	t := clamp01f((viewZ - (far - band)) / band)
	current := l.sampleCascadePCF(worldPos, idx)
	if t <= 0 {
		return current
	}
	if idx == 2 {
		return mix(current, 1, t)
	}
	return mix(current, l.sampleCascadePCF(worldPos, idx+1), t)
}

// sampleCascadeTap is the single comparison tap of sampleShadowCascade.
func (l sceneLighting) sampleCascadeTap(worldPos [3]float32, cascade int) float32 {
	proj, ok := transformToNDC(l.lightViewProjs[cascade], worldPos)
	if !ok || pointOutsideClip(proj[2]) {
		return 1
	}
	u := proj[0]*0.5 + 0.5
	v := 0.5 - proj[1]*0.5
	if u < 0 || u > 1 || v < 0 || v > 1 {
		return 1
	}
	layer := cascade
	if l.shadowLayer >= 0 {
		layer = l.shadowLayer
	}
	// The shadow map holds depth in the zero-to-one range, so the reference
	// depth has to travel through the same mapping the raster write uses.
	bias := float32(0.003 + float32(0.003*float32(cascade)))
	return sampleShadowCompare(l.shadow, layer, u, v, ndcToDepth(proj[2])-bias)
}

// sampleCascadePCF is the four-tap branch of sampleShadowCascade: the same
// bias, applied inside the depth remap as the shader applies it, sampled at
// the two rotated texel offsets and their negations.
func (l sceneLighting) sampleCascadePCF(worldPos [3]float32, cascade int) float32 {
	proj, ok := transformToNDC(l.lightViewProjs[cascade], worldPos)
	if !ok || pointOutsideClip(proj[2]) {
		return 1
	}
	u := proj[0]*0.5 + 0.5
	v := 0.5 - proj[1]*0.5
	if u < 0 || u > 1 || v < 0 || v > 1 {
		return 1
	}
	layer := cascade
	if l.shadowLayer >= 0 {
		layer = l.shadowLayer
	}
	bias := float32(0.003 + float32(0.003*float32(cascade)))
	depthRef := (proj[2]-bias)*0.5 + 0.5
	texelX := 1 / float32(l.shadow.width)
	texelY := 1 / float32(l.shadow.height)
	aU, aV := float32(0.85*texelX), float32(0.35*texelY)
	bU, bV := float32(-0.35*texelX), float32(0.85*texelY)
	return 0.25 * (sampleShadowCompare(l.shadow, layer, u+aU, v+aV, depthRef) +
		sampleShadowCompare(l.shadow, layer, u-aU, v-aV, depthRef) +
		sampleShadowCompare(l.shadow, layer, u+bU, v+bV, depthRef) +
		sampleShadowCompare(l.shadow, layer, u-bU, v-bV, depthRef))
}

// pickCascadeViewZ selects a cascade by view depth, the PCF path's measure.
func (l sceneLighting) pickCascadeViewZ(viewZ float32) int {
	if l.cascadeSplits[0] > 0 && viewZ < l.cascadeSplits[0] {
		return 0
	}
	if l.cascadeSplits[1] > 0 && viewZ < l.cascadeSplits[1] {
		return 1
	}
	if l.cascadeSplits[2] > 0 {
		return 2
	}
	return 0
}

// sampleStaticShadow reads the static layer, the way sampleStaticShadow in
// litWGSL does: 1 when the layer is empty or the point lies outside its box.
func (l sceneLighting) sampleStaticShadow(worldPos [3]float32) float32 {
	if l.staticParams[0] < 0.5 {
		return 1
	}
	proj, ok := transformToNDC(l.staticLightViewProj, worldPos)
	if !ok {
		return 1
	}
	u := proj[0]*0.5 + 0.5
	v := 0.5 - proj[1]*0.5
	if u < 0 || u > 1 || v < 0 || v > 1 {
		return 1
	}
	// A receiver beyond the far plane lies behind every static caster: clamp.
	depth := ndcToDepth(proj[2])
	if depth > 1 {
		depth = 1
	} else if depth < 0 {
		depth = 0
	}
	return sampleShadowCompare(l.shadow, staticShadowLayer, u, v, depth-l.staticParams[1])
}

func (l sceneLighting) pickCascade(worldPos [3]float32) int {
	viewZ := length3([3]float32{
		worldPos[0] - l.cameraPos[0],
		worldPos[1] - l.cameraPos[1],
		worldPos[2] - l.cameraPos[2],
	})
	if l.cascadeSplits[0] > 0 && viewZ < l.cascadeSplits[0] {
		return 0
	}
	if l.cascadeSplits[1] > 0 && viewZ < l.cascadeSplits[1] {
		return 1
	}
	if l.cascadeSplits[2] > 0 {
		return 2
	}
	return 0
}

// readInstancePickID reads the stable pick ID an instance record carries in the
// first u32 after its model matrix. Returns 0 when the buffer is absent or the
// record has no room for the pick tail, which means "background" downstream.
func readInstancePickID(buf *Buffer, index, stride int) uint32 {
	if buf == nil || index < 0 || stride < instanceRecordStride {
		return 0
	}
	offset := index*stride + 64
	if offset < 0 || offset+4 > len(buf.data) {
		return 0
	}
	return binary.LittleEndian.Uint32(buf.data[offset : offset+4])
}

// readInstanceColor reads the color that follows the pick ID, the way
// unpackInstanceColor in litWGSL does: four half floats stored XOR 1.0. A record
// without room for it is white.
func readInstanceColor(buf *Buffer, index, stride int) [4]float32 {
	out := [4]float32{1, 1, 1, 1}
	if buf == nil || index < 0 || stride < instanceRecordStride {
		return out
	}
	offset := index*stride + 68
	if offset < 0 || offset+8 > len(buf.data) {
		return out
	}
	for i := range out {
		out[i] = halfToFloat32(binary.LittleEndian.Uint16(buf.data[offset+i*2:]) ^ 0x3c00)
	}
	out[3] = clamp01f(out[3])
	return out
}

func readMat4Stride(buf *Buffer, index, stride int) ([16]float32, bool) {
	var out [16]float32
	if buf == nil || index < 0 || stride < 64 {
		return out, false
	}
	offset := index * stride
	if offset < 0 || offset+64 > len(buf.data) {
		return out, false
	}
	for i := range out {
		out[i] = readFloat32(buf.data, offset+i*4)
	}
	return out, true
}

func readMat4At(buf *Buffer, offset int) [16]float32 {
	m := identityMat4()
	if buf == nil || offset < 0 || offset+64 > len(buf.data) {
		return m
	}
	for i := range m {
		m[i] = readFloat32(buf.data, offset+i*4)
	}
	return m
}

func readVec3At(data []byte, offset int) [3]float32 {
	if offset < 0 || offset+12 > len(data) {
		return [3]float32{}
	}
	return [3]float32{
		readFloat32(data, offset+0),
		readFloat32(data, offset+4),
		readFloat32(data, offset+8),
	}
}

func readVec4At(data []byte, offset int) [4]float32 {
	if offset < 0 || offset+16 > len(data) {
		return [4]float32{}
	}
	return [4]float32{
		readFloat32(data, offset+0),
		readFloat32(data, offset+4),
		readFloat32(data, offset+8),
		readFloat32(data, offset+12),
	}
}

func readFloat32(data []byte, offset int) float32 {
	return math.Float32frombits(binary.LittleEndian.Uint32(data[offset : offset+4]))
}

func writeFloat32(data []byte, offset int, v float32) {
	if offset < 0 || offset+4 > len(data) {
		return
	}
	binary.LittleEndian.PutUint32(data[offset:offset+4], math.Float32bits(v))
}

// rasterVertex is one screen-space triangle corner: pixel position, normalized
// depth, the reciprocal of the clip w, and the attributes the rasterizer
// interpolates. invW drives perspective-correct interpolation.
type rasterVertex struct {
	x, y   float32
	depth  float32
	invW   float32
	color  [4]float32
	world  [3]float32
	normal [3]float32
	uv     [2]float32
}

// rasterizeTriangle fills one screen-space triangle.
//
// When shading is non-nil the fill evaluates the lighting model at every pixel,
// exactly as litWGSL evaluates it in its fragment stage. The rasterizer used to
// shade at the three corners and interpolate the result, which meant a shadow
// only appeared where it happened to land on a vertex. A ground plane has four
// corners, so no shadow could ever be seen on one, and the headless backend
// reported an evenly lit plane whatever the shadow map held.
//
// Interpolation is perspective correct: attributes are carried as attr/w, the
// reciprocal 1/w is carried alongside, and the divide happens per pixel. Screen
// linear interpolation is close enough on a small triangle but wildly wrong on
// a ground plane running to the horizon, which is precisely the surface a
// shadow lands on.
func rasterizeTriangle(target rasterTarget, verts [3]rasterVertex, shading *litProgram) {
	// The texture-space basis is a property of the triangle, so solve it once
	// outside the pixel loop, and only for a material that reads it.
	var frame tangentFrame
	if shading != nil && !shading.depthOnly && (shading.material.hasNormalMap || shading.material.parallaxScale > 0 || shading.material.anisotropy != 0 || shading.material.hasLayerMap(litmaps.MappedCoatNormal)) {
		frame = triangleTangent(verts)
	}
	pts := [3][2]float32{
		{verts[0].x, verts[0].y},
		{verts[1].x, verts[1].y},
		{verts[2].x, verts[2].y},
	}
	area := edge(pts[0], pts[1], pts[2])
	if math.Abs(float64(area)) < 1e-6 {
		return
	}
	// Winding convention, matching a GPU with FrontFaceCCW: edge() equals the
	// cross product of the triangle in NDC (y up) because the screen y flip and
	// edge()'s own sign cancel, so area > 0 means counter-clockwise, which is
	// front facing. litWGSL and the shadow map keep a back face only for a
	// double-sided material. litWGSL also turns its normal around.
	if target.litSide != 0 && (area > 0) == (target.litSide > 0) {
		return
	}
	if shading != nil {
		shading.backSide = shading.orientation != 0 && (area > 0) != ((shading.orientation > 0) != shading.clockwise)
		if shading.backSide && shading.material.look&lookDoubleSided == 0 {
			return
		}
	}
	minX, minY, maxX, maxY := triangleBox(target, &verts)
	if maxX < minX || maxY < minY {
		return
	}
	bias := target.triangleBias(pts, [3]float32{verts[0].depth, verts[1].depth, verts[2].depth}, area)
	for y := target.firstRowFrom(minY); y <= maxY; y += max(target.rowStep, 1) {
		for x := minX; x <= maxX; x++ {
			p := [2]float32{float32(x) + 0.5, float32(y) + 0.5}
			w0 := edge(pts[1], pts[2], p)
			w1 := edge(pts[2], pts[0], p)
			w2 := edge(pts[0], pts[1], p)
			if !covers(pts[1], pts[2], p, area) || !covers(pts[2], pts[0], p, area) || !covers(pts[0], pts[1], p, area) {
				continue
			}
			w0 /= area
			w1 /= area
			w2 /= area
			depth := float32(verts[0].depth*w0) + float32(verts[1].depth*w1) + float32(verts[2].depth*w2)
			if bias != 0 && !pointOutsideClip(depth) {
				depth = min(max(depth+bias, -1), 1)
			}
			if !depthPasses(target, x, y, depth) {
				continue
			}
			// Perspective-correct weights. invSum is the interpolated 1/w.
			invSum := float32(verts[0].invW*w0) + float32(verts[1].invW*w1) + float32(verts[2].invW*w2)
			p0, p1, p2 := w0, w1, w2
			if invSum > 0 {
				p0 = verts[0].invW * w0 / invSum
				p1 = verts[1].invW * w1 / invSum
				p2 = verts[2].invW * w2 / invSum
			}
			var out [4]float32
			for i := 0; i < 4; i++ {
				out[i] = float32(verts[0].color[i]*p0) + float32(verts[1].color[i]*p1) + float32(verts[2].color[i]*p2)
			}
			if shading != nil && shading.motion != nil {
				var world [3]float32
				for i := range world {
					world[i] = float32(verts[0].world[i]*p0) + float32(verts[1].world[i]*p1) + float32(verts[2].world[i]*p2)
				}
				color, seen := shading.motion.pixel(target, x, y, depth, out, world)
				if !seen {
					continue
				}
				out = color
			} else if shading != nil {
				frag := fragment{
					base:  [3]float32{out[0], out[1], out[2]},
					frame: frame,
				}
				for i := 0; i < 2; i++ {
					frag.uv[i] = float32(verts[0].uv[i]*p0) + float32(verts[1].uv[i]*p1) + float32(verts[2].uv[i]*p2)
				}
				if !shading.depthOnly {
					for i := 0; i < 3; i++ {
						frag.world[i] = float32(verts[0].world[i]*p0) + float32(verts[1].world[i]*p1) + float32(verts[2].world[i]*p2)
						frag.normal[i] = float32(verts[0].normal[i]*p0) + float32(verts[1].normal[i]*p1) + float32(verts[2].normal[i]*p2)
					}
					if shading.material.parallaxScale > 0 && frame.valid {
						shading.displace(&frag)
					}
					if aa := shading.material.specularAA; aa[0] > 0 && aa[1] > 0 {
						frag.turn = shading.normalTurn(verts, frame, x, y)
					}
					if shading.ground != nil {
						shading.ground.surface(&frag, verts, x, y)
					}
				}
				if m := &shading.material; m.alphaCutoff > 0 && shading.opacity(out[3])*m.baseColorMap.sampleAlpha(frag.uv) < m.alphaCutoff {
					continue
				}
				if shading.depthOnly {
					if target.depthWrite {
						writeDepth(target.depth, target.depthLayer, x, y, ndcToDepth(depth))
					}
					continue
				}
				if shading.normalsOnly {
					out = shading.normalRoughness(frag)
				} else if shading.strengthOnly {
					out = shading.material.subsurfaceStrength()
				} else {
					out = shading.finish(shading.shade(frag), out[3])
					if shading.weighted != nil {
						out = shading.weighted.weigh(&shading.lighting, x, y, out, frag.world)
					}
				}
			}
			writeRasterColor(target, x, y, out)
			if target.id != nil {
				writeTextureUint32(target.id, target.idLayer, x, y, target.pickID)
			}
			if target.depthWrite {
				writeDepth(target.depth, target.depthLayer, x, y, ndcToDepth(depth))
			}
		}
	}
}

// triangleBox returns the pixels that a triangle can cover, the last ones included.
func triangleBox(target rasterTarget, v *[3]rasterVertex) (minX, minY, maxX, maxY int) {
	return max(0, int(math.Floor(float64(min3(v[0].x, v[1].x, v[2].x))))),
		max(0, int(math.Floor(float64(min3(v[0].y, v[1].y, v[2].y))))),
		min(target.width-1, int(math.Ceil(float64(max3(v[0].x, v[1].x, v[2].x))))),
		min(target.height-1, int(math.Ceil(float64(max3(v[0].y, v[1].y, v[2].y)))))
}

// ndcToDepth maps a clip-space depth into the zero-to-one range a depth texture
// holds. mat4Perspective and mat4Orthographic in the bundle package both put
// clip depth between -1 and 1, and a depth texture stores no negative value.
//
// The rasterizer used to store the clip depth directly. writeDepth clamps to
// zero and one, so every sample in the near half of a light volume landed on
// zero, and a shadow comparison against zero always reported "lit". No shadow
// could ever darken a headless image, whatever the shadow map held.
func ndcToDepth(ndc float32) float32 {
	return clamp01f(ndc*0.5 + 0.5)
}

func depthPasses(target rasterTarget, x, y int, depth float32) bool {
	if target.depth == nil {
		return true
	}
	if pointOutsideClip(depth) {
		return false
	}
	value := ndcToDepth(depth)
	stored := readDepth(target.depth, target.depthLayer, x, y)
	switch target.depthCompare {
	case gpu.CompareAlways:
		return true
	case gpu.CompareNever:
		return false
	case gpu.CompareLess:
		return value < stored
	case gpu.CompareLessEqual:
		return value <= stored
	case gpu.CompareEqual:
		return math.Abs(float64(value-stored)) <= 1e-6
	case gpu.CompareGreater:
		return value > stored
	case gpu.CompareGreaterEqual:
		return value >= stored
	case gpu.CompareNotEqual:
		return math.Abs(float64(value-stored)) > 1e-6
	default:
		return true
	}
}

func readDepth(t *Texture, layer, x, y int) float32 {
	if t == nil || x < 0 || x >= t.width || y < 0 || y >= t.height {
		return 1
	}
	idx := texturePixelIndex(t, layer, x, y)
	if idx >= 0 && idx < len(t.depth) {
		return t.depth[idx]
	}
	bpp := bytesPerPixel(t.format)
	off := idx * bpp
	if bpp == 0 || off < 0 || off+bpp > len(t.data) {
		return 1
	}
	switch t.format {
	case gpu.FormatDepth16Unorm:
		return float32(binary.LittleEndian.Uint16(t.data[off:off+2])) / 0xffff
	case gpu.FormatDepth24Plus, gpu.FormatDepth24PlusStencil8:
		return float32(binary.LittleEndian.Uint32(t.data[off:off+4])&0x00ffffff) / 0x00ffffff
	case gpu.FormatDepth32Float:
		return math.Float32frombits(binary.LittleEndian.Uint32(t.data[off : off+4]))
	default:
		return 1
	}
}

func sampleShadowCompare(t *Texture, layer int, u, v, depthRef float32) float32 {
	if t == nil || t.width <= 0 || t.height <= 0 {
		return 1
	}
	x := float32(u*float32(t.width)) - 0.5
	y := float32(v*float32(t.height)) - 0.5
	x0 := int(math.Floor(float64(x)))
	y0 := int(math.Floor(float64(y)))
	tx := x - float32(x0)
	ty := y - float32(y0)
	c00 := shadowComparePixel(t, layer, x0, y0, depthRef)
	c10 := shadowComparePixel(t, layer, x0+1, y0, depthRef)
	c01 := shadowComparePixel(t, layer, x0, y0+1, depthRef)
	c11 := shadowComparePixel(t, layer, x0+1, y0+1, depthRef)
	return mix(mix(c00, c10, tx), mix(c01, c11, tx), ty)
}

func shadowComparePixel(t *Texture, layer, x, y int, depthRef float32) float32 {
	x = clampTextureIndex(x, t.width)
	y = clampTextureIndex(y, t.height)
	if depthRef <= readDepth(t, layer, x, y)+1e-6 {
		return 1
	}
	return 0
}

func clampTextureIndex(i, size int) int {
	if size <= 1 {
		return 0
	}
	if i < 0 {
		return 0
	}
	if i >= size {
		return size - 1
	}
	return i
}

func writeDepth(t *Texture, layer, x, y int, depth float32) {
	if t == nil || x < 0 || x >= t.width || y < 0 || y >= t.height {
		return
	}
	v := clamp01f(depth)
	idx := texturePixelIndex(t, layer, x, y)
	if idx >= 0 && idx < len(t.depth) {
		t.depth[idx] = v
	}
	bpp := bytesPerPixel(t.format)
	off := idx * bpp
	if bpp == 0 || off < 0 || off+bpp > len(t.data) {
		return
	}
	switch t.format {
	case gpu.FormatDepth16Unorm:
		binary.LittleEndian.PutUint16(t.data[off:off+2], uint16(math.Round(float64(v*0xffff))))
	case gpu.FormatDepth24Plus, gpu.FormatDepth24PlusStencil8:
		binary.LittleEndian.PutUint32(t.data[off:off+4], uint32(math.Round(float64(v*0x00ffffff))))
	case gpu.FormatDepth32Float:
		binary.LittleEndian.PutUint32(t.data[off:off+4], math.Float32bits(v))
	}
}

// writeRasterColor blends one fragment into the color target. A float target
// keeps values outside 0 to 1, as on a GPU, so tone mapping and bloom see them.
func writeRasterColor(target rasterTarget, x, y int, col [4]float32) {
	hdr := target.tex != nil && target.img == nil && target.tex.format == gpu.FormatRGBA16Float
	if !hdr {
		col = quantizeColor(col)
	}
	mask := target.writeMask
	if mask == 0 {
		mask = gpu.ColorWriteAll
	}
	if target.blend != nil || mask != gpu.ColorWriteAll {
		dst := readRasterColor(target, hdr, x, y)
		if target.blend != nil {
			col = blendRasterColor(dst, col, *target.blend)
		}
		for i, channel := range [4]gpu.ColorWriteMask{gpu.ColorWriteRed, gpu.ColorWriteGreen, gpu.ColorWriteBlue, gpu.ColorWriteAlpha} {
			if mask&channel == 0 {
				col[i] = dst[i]
			}
		}
	}
	bytes := color.RGBA{R: clampByte(col[0]), G: clampByte(col[1]), B: clampByte(col[2]), A: clampByte(col[3])}
	if target.img != nil {
		bounds := target.img.Bounds()
		target.img.SetRGBA(bounds.Min.X+x, bounds.Min.Y+y, bytes)
		return
	}
	writeTextureRGBA(target.tex, target.texLayer, x, y, bytes)
	if hdr {
		writeTextureHalf(target.tex, target.texLayer, x, y, col)
	}
}

// quantizeColor rounds a color to what an 8-bit target stores.
func quantizeColor(col [4]float32) [4]float32 {
	for i, v := range col {
		col[i] = float32(clampByte(v)) / 255
	}
	return col
}

func blendRasterColor(dst, src [4]float32, blend gpu.BlendState) [4]float32 {
	var out [4]float32
	for i := 0; i < 3; i++ {
		equation := blend.Color
		source := src[i]
		if equation.SrcFactor == gpu.BlendDst {
			source, equation.SrcFactor = float32(source*dst[i]), gpu.BlendOne
		}
		out[i] = blendComponent(source, dst[i], src[3], dst[3], equation)
	}
	out[3] = blendComponent(src[3], dst[3], src[3], dst[3], blend.Alpha)
	return out
}

func blendComponent(src, dst, srcA, dstA float32, c gpu.BlendComponent) float32 {
	s := float32(src * blendFactor(c.SrcFactor, srcA, dstA))
	d := float32(dst * blendFactor(c.DstFactor, srcA, dstA))
	switch c.Operation {
	case gpu.BlendOpSubtract:
		return s - d
	case gpu.BlendOpReverseSubtract:
		return d - s
	case gpu.BlendOpMin:
		return float32(math.Min(float64(s), float64(d)))
	case gpu.BlendOpMax:
		return float32(math.Max(float64(s), float64(d)))
	default:
		return s + d
	}
}

func blendFactor(f gpu.BlendFactor, srcA, dstA float32) float32 {
	switch f {
	case gpu.BlendZero:
		return 0
	case gpu.BlendSrcAlpha:
		return srcA
	case gpu.BlendOneMinusSrcAlpha:
		return 1 - srcA
	case gpu.BlendDstAlpha, gpu.BlendDst: // blendRasterColor handles the colors of BlendDst
		return dstA
	case gpu.BlendOneMinusDstAlpha:
		return 1 - dstA
	default:
		return 1
	}
}

func readRasterColor(target rasterTarget, hdr bool, x, y int) [4]float32 {
	if hdr {
		return readTextureHalf(target.tex, target.texLayer, x, y)
	}
	var c color.RGBA
	if target.img != nil {
		bounds := target.img.Bounds()
		c = target.img.RGBAAt(bounds.Min.X+x, bounds.Min.Y+y)
	} else {
		c = readTextureRGBA(target.tex, target.texLayer, x, y)
	}
	return [4]float32{float32(c.R) / 255, float32(c.G) / 255, float32(c.B) / 255, float32(c.A) / 255}
}

// readTextureHalf reads an RGBA16Float texel without clamping it.
func readTextureHalf(t *Texture, layer, x, y int) [4]float32 {
	var out [4]float32
	off := texturePixelIndex(t, layer, x, y) * 8
	if x < 0 || x >= t.width || y < 0 || y >= t.height || off < 0 || off+8 > len(t.data) {
		return out
	}
	for i := range out {
		out[i] = halfToFloat32(binary.LittleEndian.Uint16(t.data[off+i*2:]))
	}
	return out
}

func writeTextureHalf(t *Texture, layer, x, y int, col [4]float32) {
	off := texturePixelIndex(t, layer, x, y) * 8
	if x < 0 || x >= t.width || y < 0 || y >= t.height || off < 0 || off+8 > len(t.data) {
		return
	}
	for i, v := range col {
		binary.LittleEndian.PutUint16(t.data[off+i*2:], float32ToHalf(v))
	}
}

// The cutout test uses the same repeat addressing, half-texel offset
// and bilinear footprint as the base color. Alpha stays linear in sRGB.
func (b textureBinding) sampleAlpha(uv [2]float32) float32 {
	t, layer := b.tex, b.layer
	if t == nil || t.width < 1 || t.height < 1 {
		return 1
	}
	if t.width == 1 && t.height == 1 {
		return sampleTexturePixelAlpha(t, layer, 0, 0)
	}
	u := fract32(uv[0])
	v := fract32(uv[1])
	x := float32(u*float32(t.width)) - 0.5
	y := float32(v*float32(t.height)) - 0.5
	x0 := int(math.Floor(float64(x)))
	y0 := int(math.Floor(float64(y)))
	tx := x - float32(x0)
	ty := y - float32(y0)
	c00 := sampleTexturePixelAlpha(t, layer, x0, y0)
	c10 := sampleTexturePixelAlpha(t, layer, x0+1, y0)
	c01 := sampleTexturePixelAlpha(t, layer, x0, y0+1)
	c11 := sampleTexturePixelAlpha(t, layer, x0+1, y0+1)
	return mix(mix(c00, c10, tx), mix(c01, c11, tx), ty)
}

func sampleTexturePixelAlpha(t *Texture, layer, x, y int) float32 {
	x, y = wrapTextureIndex(x, t.width), wrapTextureIndex(y, t.height)
	switch t.format {
	case gpu.FormatRGBA16Float:
		off := texturePixelIndex(t, layer, x, y)*8 + 6
		if off >= 0 && off+2 <= len(t.data) {
			return halfToFloat32(binary.LittleEndian.Uint16(t.data[off:]))
		}
		return 0
	case gpu.FormatRGBA32Float:
		off := texturePixelIndex(t, layer, x, y)*16 + 12
		if off >= 0 && off+4 <= len(t.data) {
			return math.Float32frombits(binary.LittleEndian.Uint32(t.data[off:]))
		}
		return 0
	}
	return float32(readTextureRGBA(t, layer, x, y).A) / 255
}

func sampleTextureRGB(t *Texture, layer int, uv [2]float32) [3]float32 {
	if t == nil || t.width <= 0 || t.height <= 0 {
		return [3]float32{1, 1, 1}
	}
	// render/bundle binds a one-texel fallback in every unused map slot, so this
	// case is the common one. Bilinear filtering of one texel costs four reads
	// and three blends and returns that same texel.
	if t.width == 1 && t.height == 1 {
		return sampleTexturePixelRGB(t, layer, 0, 0)
	}
	u := fract32(uv[0])
	v := fract32(uv[1])
	x := float32(u*float32(t.width)) - 0.5
	y := float32(v*float32(t.height)) - 0.5
	x0 := int(math.Floor(float64(x)))
	y0 := int(math.Floor(float64(y)))
	tx := x - float32(x0)
	ty := y - float32(y0)
	c00 := sampleTexturePixelRGB(t, layer, x0, y0)
	c10 := sampleTexturePixelRGB(t, layer, x0+1, y0)
	c01 := sampleTexturePixelRGB(t, layer, x0, y0+1)
	c11 := sampleTexturePixelRGB(t, layer, x0+1, y0+1)
	return [3]float32{
		mix(mix(c00[0], c10[0], tx), mix(c01[0], c11[0], tx), ty),
		mix(mix(c00[1], c10[1], tx), mix(c01[1], c11[1], tx), ty),
		mix(mix(c00[2], c10[2], tx), mix(c01[2], c11[2], tx), ty),
	}
}

func sampleTexturePixelRGB(t *Texture, layer, x, y int) [3]float32 {
	x = wrapTextureIndex(x, t.width)
	y = wrapTextureIndex(y, t.height)
	switch t.format {
	case gpu.FormatRGBA16Float:
		off := texturePixelIndex(t, layer, x, y) * 8
		if off >= 0 && off+8 <= len(t.data) {
			return [3]float32{halfToFloat32(binary.LittleEndian.Uint16(t.data[off:])), halfToFloat32(binary.LittleEndian.Uint16(t.data[off+2:])), halfToFloat32(binary.LittleEndian.Uint16(t.data[off+4:]))}
		}
		return [3]float32{}
	case gpu.FormatRGBA32Float:
		off := texturePixelIndex(t, layer, x, y) * 16
		if off >= 0 && off+16 <= len(t.data) {
			return [3]float32{math.Float32frombits(binary.LittleEndian.Uint32(t.data[off:])), math.Float32frombits(binary.LittleEndian.Uint32(t.data[off+4:])), math.Float32frombits(binary.LittleEndian.Uint32(t.data[off+8:]))}
		}
		return [3]float32{}
	}
	col := readTextureRGBA(t, layer, x, y)
	if isSRGBFormat(t.format) {
		// A GPU decodes each texel before it filters.
		return [3]float32{srgbLinear[col.R], srgbLinear[col.G], srgbLinear[col.B]}
	}
	return [3]float32{
		float32(col.R) / 255,
		float32(col.G) / 255,
		float32(col.B) / 255,
	}
}

func wrapTextureIndex(i, size int) int {
	if size <= 0 {
		return 0
	}
	i %= size
	if i < 0 {
		i += size
	}
	return i
}

func mipSize(width, height, level int) (int, int) {
	if width < 1 {
		width = 1
	}
	if height < 1 {
		height = 1
	}
	for i := 0; i < level; i++ {
		if width > 1 {
			width /= 2
		}
		if height > 1 {
			height /= 2
		}
	}
	return width, height
}

func readTextureRGBA(t *Texture, layer, x, y int) color.RGBA {
	if t == nil || x < 0 || x >= t.width || y < 0 || y >= t.height {
		return color.RGBA{}
	}
	switch t.format {
	case gpu.FormatRGBA16Float:
		off := texturePixelIndex(t, layer, x, y) * 8
		if off < 0 || off+8 > len(t.data) {
			return color.RGBA{}
		}
		return color.RGBA{
			R: clampByte(halfToFloat32(binary.LittleEndian.Uint16(t.data[off:]))),
			G: clampByte(halfToFloat32(binary.LittleEndian.Uint16(t.data[off+2:]))),
			B: clampByte(halfToFloat32(binary.LittleEndian.Uint16(t.data[off+4:]))),
			A: clampByte(halfToFloat32(binary.LittleEndian.Uint16(t.data[off+6:]))),
		}
	case gpu.FormatRGBA32Float:
		off := texturePixelIndex(t, layer, x, y) * 16
		if off < 0 || off+16 > len(t.data) {
			return color.RGBA{}
		}
		return color.RGBA{
			R: clampByte(math.Float32frombits(binary.LittleEndian.Uint32(t.data[off:]))),
			G: clampByte(math.Float32frombits(binary.LittleEndian.Uint32(t.data[off+4:]))),
			B: clampByte(math.Float32frombits(binary.LittleEndian.Uint32(t.data[off+8:]))),
			A: clampByte(math.Float32frombits(binary.LittleEndian.Uint32(t.data[off+12:]))),
		}
	}
	if layer <= 0 {
		rgbaOff := (y*t.width + x) * 4
		if rgbaOff+3 < len(t.rgba) {
			return color.RGBA{
				R: t.rgba[rgbaOff+0],
				G: t.rgba[rgbaOff+1],
				B: t.rgba[rgbaOff+2],
				A: t.rgba[rgbaOff+3],
			}
		}
	}
	bpp := bytesPerPixel(t.format)
	dataOff := texturePixelIndex(t, layer, x, y) * bpp
	if bpp == 0 || dataOff < 0 || dataOff+bpp > len(t.data) {
		return color.RGBA{}
	}
	switch t.format {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB:
		return color.RGBA{R: t.data[dataOff+0], G: t.data[dataOff+1], B: t.data[dataOff+2], A: t.data[dataOff+3]}
	case gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB:
		return color.RGBA{R: t.data[dataOff+2], G: t.data[dataOff+1], B: t.data[dataOff+0], A: t.data[dataOff+3]}
	case gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm:
		return unpackRGB10A2(binary.LittleEndian.Uint32(t.data[dataOff : dataOff+4]))
	}
	return color.RGBA{}
}

func writeTextureRGBA(t *Texture, layer, x, y int, col color.RGBA) {
	if t == nil || x < 0 || x >= t.width || y < 0 || y >= t.height {
		return
	}
	rgbaOff := (y*t.width + x) * 4
	if rgbaOff+3 < len(t.rgba) {
		t.rgba[rgbaOff+0] = col.R
		t.rgba[rgbaOff+1] = col.G
		t.rgba[rgbaOff+2] = col.B
		t.rgba[rgbaOff+3] = col.A
	}

	bpp := bytesPerPixel(t.format)
	dataOff := texturePixelIndex(t, layer, x, y) * bpp
	if bpp == 0 || dataOff < 0 || dataOff+bpp > len(t.data) {
		return
	}
	switch t.format {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB:
		t.data[dataOff+0] = col.R
		t.data[dataOff+1] = col.G
		t.data[dataOff+2] = col.B
		t.data[dataOff+3] = col.A
	case gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB:
		t.data[dataOff+0] = col.B
		t.data[dataOff+1] = col.G
		t.data[dataOff+2] = col.R
		t.data[dataOff+3] = col.A
	case gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm:
		binary.LittleEndian.PutUint32(t.data[dataOff:dataOff+4], packRGB10A2(col.R, col.G, col.B, col.A))
	case gpu.FormatRGBA16Float:
		vals := [4]uint16{
			float32ToHalf(float32(col.R) / 255),
			float32ToHalf(float32(col.G) / 255),
			float32ToHalf(float32(col.B) / 255),
			float32ToHalf(float32(col.A) / 255),
		}
		for i, v := range vals {
			binary.LittleEndian.PutUint16(t.data[dataOff+i*2:dataOff+i*2+2], v)
		}
	case gpu.FormatRGBA32Float:
		vals := [4]float32{
			float32(col.R) / 255,
			float32(col.G) / 255,
			float32(col.B) / 255,
			float32(col.A) / 255,
		}
		for i, v := range vals {
			binary.LittleEndian.PutUint32(t.data[dataOff+i*4:dataOff+i*4+4], math.Float32bits(v))
		}
	}
}

func writeTextureUint32(t *Texture, layer, x, y int, v uint32) {
	if t == nil || t.format != gpu.FormatR32Uint || x < 0 || x >= t.width || y < 0 || y >= t.height {
		return
	}
	idx := texturePixelIndex(t, layer, x, y)
	off := idx * 4
	if off < 0 || off+4 > len(t.data) {
		return
	}
	binary.LittleEndian.PutUint32(t.data[off:off+4], v)
	if layer <= 0 {
		rgbaOff := (y*t.width + x) * 4
		if rgbaOff+3 < len(t.rgba) {
			b := uint8(min(int(v), 255))
			t.rgba[rgbaOff+0] = b
			t.rgba[rgbaOff+1] = b
			t.rgba[rgbaOff+2] = b
			t.rgba[rgbaOff+3] = 255
		}
	}
}

func edge(a, b, c [2]float32) float32 {
	return float32((c[0]-a[0])*(b[1]-a[1])) - float32((c[1]-a[1])*(b[0]-a[0]))
}

// covers reports whether p lies on the inner side of the edge from a to b, for a
// triangle with this signed area. A point right on the edge belongs to the
// triangle only when that is its top or left edge, as on a GPU, so two triangles
// that share the edge draw the pixel once. A see-through surface would show it
// twice. The arithmetic is in float64, so both triangles agree on the side.
func covers(a, b, p [2]float32, area float32) bool {
	dx, dy := float64(b[0])-float64(a[0]), float64(b[1])-float64(a[1])
	side := float64((float64(p[0])-float64(a[0]))*dy) - float64((float64(p[1])-float64(a[1]))*dx)
	if area < 0 {
		dx, dy, side = -dx, -dy, -side
	}
	return side > 0 || side == 0 && (dy > 0 || dy == 0 && dx < 0)
}

func pointOutsideClip(depth float32) bool {
	return math.IsNaN(float64(depth)) || math.IsInf(float64(depth), 0) || depth < -1 || depth > 1
}

func triangleOutsideClip(depths [3]float32) bool {
	return (depths[0] < -1 && depths[1] < -1 && depths[2] < -1) ||
		(depths[0] > 1 && depths[1] > 1 && depths[2] > 1)
}

func mix(a, b, t float32) float32 {
	return a + float32((b-a)*t)
}

func smoothstep(edge0, edge1, x float32) float32 {
	if edge0 == edge1 {
		if x < edge0 {
			return 0
		}
		return 1
	}
	t := clamp01f((x - edge0) / (edge1 - edge0))
	return float32(t * t * (3 - 2*t))
}

func add3(a, b [3]float32) [3]float32 {
	return [3]float32{a[0] + b[0], a[1] + b[1], a[2] + b[2]}
}

func length3(v [3]float32) float32 {
	return float32(math.Sqrt(float64(float32(v[0]*v[0]) + float32(v[1]*v[1]) + float32(v[2]*v[2]))))
}

func normalize3(v [3]float32) [3]float32 {
	l := length3(v)
	if l <= 1e-6 || math.IsNaN(float64(l)) || math.IsInf(float64(l), 0) {
		return [3]float32{0, 1, 0}
	}
	return [3]float32{v[0] / l, v[1] / l, v[2] / l}
}

// reflect3 mirrors the view vector about the normal and returns the direction a
// cubemap lookup needs. litWGSL writes reflect(-V, N); this is the same vector.
func reflect3(v, n [3]float32) [3]float32 {
	d := 2 * dotVec3(n, v)
	return [3]float32{float32(d*n[0]) - v[0], float32(d*n[1]) - v[1], float32(d*n[2]) - v[2]}
}

func absf(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}

func clampRange(v, low, high float32) float32 {
	if math.IsNaN(float64(v)) || v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}

// readFloat32At reads one float and returns zero when the offset falls outside
// the buffer. A unit test binds a uniform buffer shorter than the shader struct
// on purpose, and a short buffer must read as zero rather than panic.
func readFloat32At(data []byte, offset int) float32 {
	if offset < 0 || offset+4 > len(data) {
		return 0
	}
	return readFloat32(data, offset)
}

func hash13(p [3]float32) float32 {
	p0 := fract32(float32(p[0] * 0.1031))
	p1 := fract32(float32(p[1] * 0.1031))
	p2 := fract32(float32(p[2] * 0.1031))
	d := float32(p0*(p1+33.33)) + float32(p1*(p2+33.33)) + float32(p2*(p0+33.33))
	p0 += d
	p1 += d
	p2 += d
	return fract32(float32((p0 + p1) * p2))
}

func fract32(v float32) float32 {
	return v - float32(math.Floor(float64(v)))
}

func min3(a, b, c float32) float32 {
	return float32(math.Min(float64(a), math.Min(float64(b), float64(c))))
}

func max3(a, b, c float32) float32 {
	return float32(math.Max(float64(a), math.Max(float64(b), float64(c))))
}

func clampByte(v float32) uint8 {
	if math.IsNaN(float64(v)) || v <= 0 {
		return 0
	}
	if v >= 1 {
		return 255
	}
	return uint8(float32(v*255) + 0.5)
}

func packRGB10A2(r, g, b, a uint8) uint32 {
	rr := uint32(r) * 1023 / 255
	gg := uint32(g) * 1023 / 255
	bb := uint32(b) * 1023 / 255
	aa := uint32(a) * 3 / 255
	return rr | (gg << 10) | (bb << 20) | (aa << 30)
}

func unpackRGB10A2(v uint32) color.RGBA {
	return color.RGBA{
		R: uint8((v & 0x3ff) * 255 / 1023),
		G: uint8(((v >> 10) & 0x3ff) * 255 / 1023),
		B: uint8(((v >> 20) & 0x3ff) * 255 / 1023),
		A: uint8(((v >> 30) & 0x3) * 255 / 3),
	}
}

func (t *Texture) refreshRGBALevel(level int) {
	if t == nil {
		return
	}
	switch t.format {
	case gpu.FormatRGBA16Float:
		rgba := t.levelRGBA(level)
		data := t.levelData(level)
		pixels := min(len(rgba)/4, len(data)/8)
		for px := 0; px < pixels; px++ {
			s := px * 8
			d := px * 4
			rgba[d+0] = clampByte(halfToFloat32(binary.LittleEndian.Uint16(data[s+0:])))
			rgba[d+1] = clampByte(halfToFloat32(binary.LittleEndian.Uint16(data[s+2:])))
			rgba[d+2] = clampByte(halfToFloat32(binary.LittleEndian.Uint16(data[s+4:])))
			rgba[d+3] = clampByte(halfToFloat32(binary.LittleEndian.Uint16(data[s+6:])))
		}
		return
	case gpu.FormatRGBA32Float:
		rgba := t.levelRGBA(level)
		data := t.levelData(level)
		pixels := min(len(rgba)/4, len(data)/16)
		for px := 0; px < pixels; px++ {
			s := px * 16
			d := px * 4
			rgba[d+0] = clampByte(math.Float32frombits(binary.LittleEndian.Uint32(data[s+0:])))
			rgba[d+1] = clampByte(math.Float32frombits(binary.LittleEndian.Uint32(data[s+4:])))
			rgba[d+2] = clampByte(math.Float32frombits(binary.LittleEndian.Uint32(data[s+8:])))
			rgba[d+3] = clampByte(math.Float32frombits(binary.LittleEndian.Uint32(data[s+12:])))
		}
		return
	}
	rgba := t.levelRGBA(level)
	data := t.levelData(level)
	if t == nil || len(rgba) == 0 {
		return
	}
	switch t.format {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB:
		for i := 0; i+3 < len(data) && i+3 < len(rgba); i += 4 {
			copy(rgba[i:i+4], data[i:i+4])
		}
	case gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB:
		for i := 0; i+3 < len(data) && i+3 < len(rgba); i += 4 {
			rgba[i+0] = data[i+2]
			rgba[i+1] = data[i+1]
			rgba[i+2] = data[i+0]
			rgba[i+3] = data[i+3]
		}
	case gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm:
		for i := 0; i+3 < len(data) && i+3 < len(rgba); i += 4 {
			col := unpackRGB10A2(binary.LittleEndian.Uint32(data[i : i+4]))
			rgba[i+0] = col.R
			rgba[i+1] = col.G
			rgba[i+2] = col.B
			rgba[i+3] = col.A
		}
	case gpu.FormatR32Uint:
		for i := 0; i+3 < len(data) && i+3 < len(rgba); i += 4 {
			v := data[i]
			rgba[i+0] = v
			rgba[i+1] = v
			rgba[i+2] = v
			rgba[i+3] = 255
		}
	}
}

func bytesPerPixel(f gpu.TextureFormat) int {
	switch f {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB,
		gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB,
		gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm,
		gpu.FormatR32Uint, gpu.FormatDepth24Plus, gpu.FormatDepth32Float:
		return 4
	case gpu.FormatDepth16Unorm:
		return 2
	case gpu.FormatDepth24PlusStencil8:
		return 4
	case gpu.FormatRGBA16Float:
		return 8
	case gpu.FormatRGBA32Float:
		return 16
	default:
		return 0
	}
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clamp01f(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clampNonNegative(v float64) float64 {
	if v < 0 {
		return 0
	}
	return v
}

func halfToFloat32(h uint16) float32 {
	sign := uint32(h>>15) << 31
	exp := int((h >> 10) & 0x1f)
	frac := uint32(h & 0x3ff)
	switch {
	case exp == 31:
		if frac != 0 {
			return math.Float32frombits(sign | 0x7fc00000)
		}
		return math.Float32frombits(sign | 0x7f800000)
	case exp == 0:
		if frac == 0 {
			return math.Float32frombits(sign)
		}
		// Subnormal half: normalize.
		e := -14
		f := frac
		for f&0x400 == 0 {
			f <<= 1
			e--
		}
		f &^= 0x400
		return math.Float32frombits(sign | uint32(e+127)<<23 | f<<13)
	default:
		return math.Float32frombits(sign | uint32(exp-15+127)<<23 | frac<<13)
	}
}

func float32ToHalf(f float32) uint16 {
	bits := math.Float32bits(f)
	sign := uint16((bits >> 16) & 0x8000)
	exp := int((bits>>23)&0xff) - 127 + 15
	mant := bits & 0x7fffff
	switch {
	case exp <= 0:
		if exp < -10 {
			return sign
		}
		mant = (mant | 0x800000) >> uint(1-exp)
		return sign | uint16((mant+0x1000)>>13)
	case exp >= 31:
		return sign | 0x7c00
	default:
		// Add, so that a mantissa that rounds up to 1024 carries into the exponent.
		return sign | uint16(uint32(exp)<<10+(mant+0x1000)>>13)
	}
}
