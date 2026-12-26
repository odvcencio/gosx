package compositor

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"image"
	"math"
	"sync"
	"time"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
	"m31labs.dev/gosx/desktop/nativegpu/input"
)

const (
	sdfInstanceFloats      = 40 // 4(quad)+4(geom)+4(radii)+4(fillFrom)+4(fillTo)+4(borderCol)+4(params)+4(clipRect)+4(clipRadii)+4(filter)
	imageInstanceFloats    = 25 // 4(dstRect)+4(rect)+4(radii)+4(clipRect)+4(clipRadii)+1(opacity)+4(filter)
	textInstanceFloats     = 25 // 4(dstRect)+4(uvRect)+4(color)+4(clipRect)+4(clipRadii)+1(shear)+4(filter)
	backdropInstanceFloats = 24 // 4(dstRect)+4(rect)+4(radii)+4(clipRect)+4(clipRadii)+4(params)
)

type batchKind uint8

const (
	batchSDF batchKind = iota
	batchImage
	batchText
	batchBackdrop
)

type drawBatch struct {
	kind          batchKind
	scissor       gputypes.ScissorRect
	firstInstance uint32
	instanceCount uint32
	imageKey      string
}

type frameStats struct {
	drawCalls      int
	sdfInstances   int
	imageInstances int
	textInstances  int
	uploadBytes    int
}

type cachedImage struct {
	texture   *wgpu.Texture
	view      *wgpu.TextureView
	bindGroup *wgpu.BindGroup
	width     int
	height    int
	hash      uint64
}

// WGPUCompositor renders displaylist.Frame commands via real GPU pipelines
// powered by github.com/gogpu/wgpu (Vulkan / Metal / DX12).
type WGPUCompositor struct {
	mu sync.Mutex

	width   int
	height  int
	scale   float32
	surface input.NativeSurfaceHandle
	closed  bool

	instance *wgpu.Instance
	adapter  *wgpu.Adapter
	device   *wgpu.Device
	queue    *wgpu.Queue
	surf     *wgpu.Surface

	adapterInfo gputypes.AdapterInfo
	targetFmt   gputypes.TextureFormat
	backendDesc string

	vpBuf    *wgpu.Buffer
	vpLayout *wgpu.BindGroupLayout
	vpGroup  *wgpu.BindGroup

	texLayout *wgpu.BindGroupLayout
	sampler   *wgpu.Sampler

	sdfPipeline       *wgpu.RenderPipeline
	imagePipeline     *wgpu.RenderPipeline
	textPipeline      *wgpu.RenderPipeline
	backdropHPipeline *wgpu.RenderPipeline
	backdropVPipeline *wgpu.RenderPipeline

	sdfIB        *wgpu.Buffer
	sdfIBSz      uint64
	imgIB        *wgpu.Buffer
	imgIBSz      uint64
	txtIB        *wgpu.Buffer
	txtIBSz      uint64
	backdropIB   *wgpu.Buffer
	backdropIBSz uint64

	sdfScratch      []float32
	imgScratch      []float32
	txtScratch      []float32
	backdropScratch []float32
	batchScratch    []drawBatch
	uploadScratch   []byte
	lastStats       frameStats

	offTex   *wgpu.Texture
	offView  *wgpu.TextureView
	offW     int
	offH     int
	readBuf  *wgpu.Buffer
	readBSz  uint64
	readRowB uint32

	backdropTex       *wgpu.Texture
	backdropView      *wgpu.TextureView
	backdropGroup     *wgpu.BindGroup
	backdropTempTex   *wgpu.Texture
	backdropTempView  *wgpu.TextureView
	backdropTempGroup *wgpu.BindGroup
	backdropW         int
	backdropH         int
	backdropFmt       gputypes.TextureFormat

	fonts      *fontCache
	atlas      *glyphAtlas
	atlasTex   *wgpu.Texture
	atlasView  *wgpu.TextureView
	atlasGroup *wgpu.BindGroup

	images map[string]*cachedImage
}

// NewWGPU creates a real GPU compositor backed by github.com/gogpu/wgpu. It
// fails loudly if no hardware/platform GPU adapter is available (it never
// selects wgpu's CPU software stub backend or falls back to NewSoftware).
func NewWGPU(cfg Config) (Compositor, error) {
	cfg = normalizeConfig(cfg)

	inst, err := wgpu.CreateInstance(&wgpu.InstanceDescriptor{
		Backends: wgpu.BackendsAll,
	})
	if err != nil {
		return nil, fmt.Errorf("nativegpu: create wgpu instance: %w", err)
	}

	var surf *wgpu.Surface
	if !isHeadlessSurface(cfg.Surface) {
		target, err := makeSurfaceTarget(cfg.Surface)
		if err != nil {
			inst.Release()
			return nil, err
		}
		surf, err = inst.CreateSurfaceUnsafe(target)
		if err != nil {
			inst.Release()
			return nil, fmt.Errorf("nativegpu: create native surface: %w", err)
		}
	}

	adapter, err := selectBestAdapter(inst, surf)
	if err != nil {
		if surf != nil {
			surf.Release()
		}
		inst.Release()
		return nil, err
	}
	info := adapter.Info()

	device, err := adapter.RequestDevice(nil)
	if err != nil {
		adapter.Release()
		if surf != nil {
			surf.Release()
		}
		inst.Release()
		return nil, fmt.Errorf("nativegpu: request device (%s): %w", info.Name, err)
	}

	targetFmt := gputypes.TextureFormatRGBA8Unorm
	if surf != nil {
		if caps := adapter.GetSurfaceCapabilities(surf); caps != nil && len(caps.Formats) > 0 {
			chosen := gputypes.TextureFormatUndefined
			for _, f := range caps.Formats {
				if f == gputypes.TextureFormatRGBA8Unorm || f == gputypes.TextureFormatBGRA8Unorm {
					chosen = f
					break
				}
			}
			if chosen == gputypes.TextureFormatUndefined {
				chosen = caps.Formats[0]
			}
			targetFmt = chosen
		}
		physW, physH, _ := resolveFrameSize(displaylist.Frame{}, cfg.Width, cfg.Height, cfg.Scale)
		if err := surf.Configure(device, &wgpu.SurfaceConfiguration{
			Width:       uint32(physW),
			Height:      uint32(physH),
			Format:      targetFmt,
			Usage:       wgpu.TextureUsageRenderAttachment | wgpu.TextureUsageCopySrc,
			PresentMode: wgpu.PresentModeFifo,
		}); err != nil {
			device.Release()
			adapter.Release()
			surf.Release()
			inst.Release()
			return nil, fmt.Errorf("nativegpu: configure surface: %w", err)
		}
	}

	c := &WGPUCompositor{
		width:       cfg.Width,
		height:      cfg.Height,
		scale:       cfg.Scale,
		surface:     cfg.Surface,
		instance:    inst,
		adapter:     adapter,
		device:      device,
		queue:       device.Queue(),
		surf:        surf,
		adapterInfo: info,
		targetFmt:   targetFmt,
		backendDesc: fmt.Sprintf("wgpu %s (%s, %s)", info.Backend, info.Name, info.DeviceType),
		fonts:       defaultFontCache(),
		atlas:       newGlyphAtlas(defaultAtlasSize),
		images:      make(map[string]*cachedImage),
	}

	if err := c.initResources(); err != nil {
		_ = c.Close()
		return nil, err
	}
	return c, nil
}

func makeSurfaceTarget(h input.NativeSurfaceHandle) (wgpu.SurfaceTargetUnsafe, error) {
	switch h.Kind {
	case "xlib":
		return wgpu.SurfaceTargetFromXlibWindow(h.Display, h.Window), nil
	case "wayland":
		return wgpu.SurfaceTargetFromWaylandSurface(h.Display, h.Window), nil
	case "windows":
		return wgpu.SurfaceTargetFromWindowsHWND(h.HInstance, h.Window), nil
	case "metal":
		return wgpu.SurfaceTargetFromMetalLayer(h.MetalLayer), nil
	default:
		return wgpu.SurfaceTargetUnsafe{}, fmt.Errorf("nativegpu: unsupported surface kind %q", h.Kind)
	}
}

func selectBestAdapter(inst *wgpu.Instance, surf *wgpu.Surface) (*wgpu.Adapter, error) {
	// Prime lazy adapter enumeration via RequestAdapter when no compatible surface exists.
	primary, reqErr := inst.RequestAdapter(&wgpu.RequestAdapterOptions{
		PowerPreference:   wgpu.PowerPreferenceHighPerformance,
		CompatibleSurface: surf,
	})
	adapters := inst.EnumerateAdapters()
	if len(adapters) == 0 {
		if primary != nil {
			return primary, nil
		}
		if reqErr != nil {
			return nil, fmt.Errorf("nativegpu: no GPU adapter available: %w", reqErr)
		}
		return nil, errors.New("nativegpu: no GPU adapter available")
	}

	// Score adapters to prefer real discrete/integrated/virtual GPUs over CPU (llvmpipe),
	// while never accepting wgpu's stub Software backend.
	rank := func(info gputypes.AdapterInfo) int {
		if info.Backend == gputypes.BackendSoftware {
			return -1
		}
		switch info.DeviceType {
		case gputypes.DeviceTypeDiscreteGPU:
			return 4
		case gputypes.DeviceTypeIntegratedGPU:
			return 3
		case gputypes.DeviceTypeVirtualGPU:
			return 2
		case gputypes.DeviceTypeOther:
			return 1
		case gputypes.DeviceTypeCPU:
			return 0
		default:
			return 0
		}
	}

	if primary != nil && surf != nil {
		// When targeting a native surface, prefer the adapter RequestAdapter vetted for it
		// unless it's CPU and another adapter is hardware.
		pInfo := primary.Info()
		if rank(pInfo) > 0 {
			return primary, nil
		}
	}

	var best *wgpu.Adapter
	bestRank := -1
	for _, a := range adapters {
		r := rank(a.Info())
		if r > bestRank {
			bestRank = r
			best = a
		}
	}
	if best == nil {
		if primary != nil {
			primary.Release()
		}
		return nil, errors.New("nativegpu: no hardware/Vulkan GPU adapter found")
	}
	if primary != nil && primary != best {
		primary.Release()
	}
	return best, nil
}

func (c *WGPUCompositor) initResources() error {
	var err error
	c.vpBuf, err = c.device.CreateBuffer(&wgpu.BufferDescriptor{
		Label: "nativegpu.viewport",
		Size:  16,
		Usage: wgpu.BufferUsageUniform | wgpu.BufferUsageCopyDst,
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create viewport buffer: %w", err)
	}

	c.vpLayout, err = c.device.CreateBindGroupLayout(&wgpu.BindGroupLayoutDescriptor{
		Label: "nativegpu.vp_layout",
		Entries: []gputypes.BindGroupLayoutEntry{
			{
				Binding:    0,
				Visibility: gputypes.ShaderStageVertex | gputypes.ShaderStageFragment,
				Buffer: &gputypes.BufferBindingLayout{
					Type:           gputypes.BufferBindingTypeUniform,
					MinBindingSize: 16,
				},
			},
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create vp bind group layout: %w", err)
	}

	c.vpGroup, err = c.device.CreateBindGroup(&wgpu.BindGroupDescriptor{
		Label:  "nativegpu.vp_group",
		Layout: c.vpLayout,
		Entries: []wgpu.BindGroupEntry{
			{Binding: 0, Buffer: c.vpBuf, Offset: 0, Size: 16},
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create vp bind group: %w", err)
	}

	c.texLayout, err = c.device.CreateBindGroupLayout(&wgpu.BindGroupLayoutDescriptor{
		Label: "nativegpu.tex_layout",
		Entries: []gputypes.BindGroupLayoutEntry{
			{
				Binding:    0,
				Visibility: gputypes.ShaderStageFragment,
				Texture: &gputypes.TextureBindingLayout{
					SampleType:    gputypes.TextureSampleTypeFloat,
					ViewDimension: gputypes.TextureViewDimension2D,
				},
			},
			{
				Binding:    1,
				Visibility: gputypes.ShaderStageFragment,
				Sampler: &gputypes.SamplerBindingLayout{
					Type: gputypes.SamplerBindingTypeFiltering,
				},
			},
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create tex bind group layout: %w", err)
	}

	c.sampler, err = c.device.CreateSampler(&wgpu.SamplerDescriptor{
		Label:        "nativegpu.linear_sampler",
		AddressModeU: gputypes.AddressModeClampToEdge,
		AddressModeV: gputypes.AddressModeClampToEdge,
		AddressModeW: gputypes.AddressModeClampToEdge,
		MagFilter:    gputypes.FilterModeLinear,
		MinFilter:    gputypes.FilterModeLinear,
		MipmapFilter: gputypes.FilterModeNearest,
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create sampler: %w", err)
	}

	// Glyph atlas R8Unorm GPU texture.
	c.atlasTex, err = c.device.CreateTexture(&wgpu.TextureDescriptor{
		Label:         "nativegpu.glyph_atlas",
		Size:          wgpu.Extent3D{Width: uint32(c.atlas.width), Height: uint32(c.atlas.height), DepthOrArrayLayers: 1},
		MipLevelCount: 1,
		SampleCount:   1,
		Dimension:     wgpu.TextureDimension2D,
		Format:        gputypes.TextureFormatR8Unorm,
		Usage:         wgpu.TextureUsageTextureBinding | wgpu.TextureUsageCopyDst,
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create glyph atlas texture: %w", err)
	}
	c.atlasView, err = c.device.CreateTextureView(c.atlasTex, &wgpu.TextureViewDescriptor{
		Label:           "nativegpu.glyph_atlas_view",
		Format:          gputypes.TextureFormatR8Unorm,
		Dimension:       gputypes.TextureViewDimension2D,
		Aspect:          gputypes.TextureAspectAll,
		MipLevelCount:   1,
		ArrayLayerCount: 1,
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create glyph atlas view: %w", err)
	}
	c.atlasGroup, err = c.device.CreateBindGroup(&wgpu.BindGroupDescriptor{
		Label:  "nativegpu.glyph_atlas_group",
		Layout: c.texLayout,
		Entries: []wgpu.BindGroupEntry{
			{Binding: 0, TextureView: c.atlasView},
			{Binding: 1, Sampler: c.sampler},
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create glyph atlas bind group: %w", err)
	}

	if err := c.createPipelines(c.targetFmt); err != nil {
		return err
	}
	return nil
}

func (c *WGPUCompositor) createPipelines(format gputypes.TextureFormat) error {
	alphaBlend := gputypes.BlendStateAlpha()
	colorTarget := []gputypes.ColorTargetState{{
		Format:    format,
		Blend:     &alphaBlend,
		WriteMask: gputypes.ColorWriteMaskAll,
	}}
	prim := gputypes.PrimitiveState{
		Topology:  gputypes.PrimitiveTopologyTriangleList,
		FrontFace: gputypes.FrontFaceCCW,
		CullMode:  gputypes.CullModeNone,
	}
	ms := gputypes.DefaultMultisampleState()

	// 1. SDF Rounded Rect / Border / Gradient / Shadow / Line Pipeline
	sdfMod, err := c.device.CreateShaderModule(&wgpu.ShaderModuleDescriptor{Label: "nativegpu.sdf", WGSL: sdfWGSL})
	if err != nil {
		return fmt.Errorf("nativegpu: compile sdf shader: %w", err)
	}
	defer sdfMod.Release()

	sdfLayout, err := c.device.CreatePipelineLayout(&wgpu.PipelineLayoutDescriptor{
		Label:            "nativegpu.sdf_layout",
		BindGroupLayouts: []*wgpu.BindGroupLayout{c.vpLayout},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create sdf pipeline layout: %w", err)
	}
	defer sdfLayout.Release()

	c.sdfPipeline, err = c.device.CreateRenderPipeline(&wgpu.RenderPipelineDescriptor{
		Label:  "nativegpu.sdf_pipeline",
		Layout: sdfLayout,
		Vertex: wgpu.VertexState{
			Module:     sdfMod,
			EntryPoint: "vs_main",
			Buffers: []gputypes.VertexBufferLayout{{
				ArrayStride: sdfInstanceFloats * 4,
				StepMode:    gputypes.VertexStepModeInstance,
				Attributes: []gputypes.VertexAttribute{
					{Format: gputypes.VertexFormatFloat32x4, Offset: 0 * 4, ShaderLocation: 0},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 4 * 4, ShaderLocation: 1},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 8 * 4, ShaderLocation: 2},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 12 * 4, ShaderLocation: 3},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 16 * 4, ShaderLocation: 4},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 20 * 4, ShaderLocation: 5},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 24 * 4, ShaderLocation: 6},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 28 * 4, ShaderLocation: 7},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 32 * 4, ShaderLocation: 8},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 36 * 4, ShaderLocation: 9},
				},
			}},
		},
		Primitive:   prim,
		Multisample: ms,
		Fragment: &wgpu.FragmentState{
			Module:     sdfMod,
			EntryPoint: "fs_main",
			Targets:    colorTarget,
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create sdf pipeline: %w", err)
	}

	// Shared layout for textured quad & glyph atlas pipelines
	texPipeLayout, err := c.device.CreatePipelineLayout(&wgpu.PipelineLayoutDescriptor{
		Label:            "nativegpu.tex_pipe_layout",
		BindGroupLayouts: []*wgpu.BindGroupLayout{c.vpLayout, c.texLayout},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create tex pipeline layout: %w", err)
	}
	defer texPipeLayout.Release()

	// 2. Textured Quad Pipeline
	imgMod, err := c.device.CreateShaderModule(&wgpu.ShaderModuleDescriptor{Label: "nativegpu.image", WGSL: imageWGSL})
	if err != nil {
		return fmt.Errorf("nativegpu: compile image shader: %w", err)
	}
	defer imgMod.Release()

	c.imagePipeline, err = c.device.CreateRenderPipeline(&wgpu.RenderPipelineDescriptor{
		Label:  "nativegpu.image_pipeline",
		Layout: texPipeLayout,
		Vertex: wgpu.VertexState{
			Module:     imgMod,
			EntryPoint: "vs_main",
			Buffers: []gputypes.VertexBufferLayout{{
				ArrayStride: imageInstanceFloats * 4,
				StepMode:    gputypes.VertexStepModeInstance,
				Attributes: []gputypes.VertexAttribute{
					{Format: gputypes.VertexFormatFloat32x4, Offset: 0 * 4, ShaderLocation: 0},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 4 * 4, ShaderLocation: 1},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 8 * 4, ShaderLocation: 2},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 12 * 4, ShaderLocation: 3},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 16 * 4, ShaderLocation: 4},
					{Format: gputypes.VertexFormatFloat32, Offset: 20 * 4, ShaderLocation: 5},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 21 * 4, ShaderLocation: 6},
				},
			}},
		},
		Primitive:   prim,
		Multisample: ms,
		Fragment: &wgpu.FragmentState{
			Module:     imgMod,
			EntryPoint: "fs_main",
			Targets:    colorTarget,
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create image pipeline: %w", err)
	}

	// 3. Glyph Atlas Text Pipeline
	txtMod, err := c.device.CreateShaderModule(&wgpu.ShaderModuleDescriptor{Label: "nativegpu.text", WGSL: textWGSL})
	if err != nil {
		return fmt.Errorf("nativegpu: compile text shader: %w", err)
	}
	defer txtMod.Release()

	c.textPipeline, err = c.device.CreateRenderPipeline(&wgpu.RenderPipelineDescriptor{
		Label:  "nativegpu.text_pipeline",
		Layout: texPipeLayout,
		Vertex: wgpu.VertexState{
			Module:     txtMod,
			EntryPoint: "vs_main",
			Buffers: []gputypes.VertexBufferLayout{{
				ArrayStride: textInstanceFloats * 4,
				StepMode:    gputypes.VertexStepModeInstance,
				Attributes: []gputypes.VertexAttribute{
					{Format: gputypes.VertexFormatFloat32x4, Offset: 0 * 4, ShaderLocation: 0},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 4 * 4, ShaderLocation: 1},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 8 * 4, ShaderLocation: 2},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 12 * 4, ShaderLocation: 3},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 16 * 4, ShaderLocation: 4},
					{Format: gputypes.VertexFormatFloat32, Offset: 20 * 4, ShaderLocation: 5},
					{Format: gputypes.VertexFormatFloat32x4, Offset: 21 * 4, ShaderLocation: 6},
				},
			}},
		},
		Primitive:   prim,
		Multisample: ms,
		Fragment: &wgpu.FragmentState{
			Module:     txtMod,
			EntryPoint: "fs_main",
			Targets:    colorTarget,
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create text pipeline: %w", err)
	}

	// 4. Two-Pass Separable Backdrop Blur Pipelines (H overwrite, V alpha composite)
	bdMod, err := c.device.CreateShaderModule(&wgpu.ShaderModuleDescriptor{Label: "nativegpu.backdrop", WGSL: backdropWGSL})
	if err != nil {
		return fmt.Errorf("nativegpu: compile backdrop shader: %w", err)
	}
	defer bdMod.Release()

	bdVertex := wgpu.VertexState{
		Module:     bdMod,
		EntryPoint: "vs_main",
		Buffers: []gputypes.VertexBufferLayout{{
			ArrayStride: backdropInstanceFloats * 4,
			StepMode:    gputypes.VertexStepModeInstance,
			Attributes: []gputypes.VertexAttribute{
				{Format: gputypes.VertexFormatFloat32x4, Offset: 0 * 4, ShaderLocation: 0},
				{Format: gputypes.VertexFormatFloat32x4, Offset: 4 * 4, ShaderLocation: 1},
				{Format: gputypes.VertexFormatFloat32x4, Offset: 8 * 4, ShaderLocation: 2},
				{Format: gputypes.VertexFormatFloat32x4, Offset: 12 * 4, ShaderLocation: 3},
				{Format: gputypes.VertexFormatFloat32x4, Offset: 16 * 4, ShaderLocation: 4},
				{Format: gputypes.VertexFormatFloat32x4, Offset: 20 * 4, ShaderLocation: 5},
			},
		}},
	}
	c.backdropHPipeline, err = c.device.CreateRenderPipeline(&wgpu.RenderPipelineDescriptor{
		Label:       "nativegpu.backdrop_h_pipeline",
		Layout:      texPipeLayout,
		Vertex:      bdVertex,
		Primitive:   prim,
		Multisample: ms,
		Fragment: &wgpu.FragmentState{
			Module:     bdMod,
			EntryPoint: "fs_blur_h",
			Targets: []gputypes.ColorTargetState{{
				Format:    format,
				Blend:     nil,
				WriteMask: gputypes.ColorWriteMaskAll,
			}},
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create backdrop H pipeline: %w", err)
	}
	c.backdropVPipeline, err = c.device.CreateRenderPipeline(&wgpu.RenderPipelineDescriptor{
		Label:       "nativegpu.backdrop_v_pipeline",
		Layout:      texPipeLayout,
		Vertex:      bdVertex,
		Primitive:   prim,
		Multisample: ms,
		Fragment: &wgpu.FragmentState{
			Module:     bdMod,
			EntryPoint: "fs_blur_v",
			Targets:    colorTarget,
		},
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create backdrop V pipeline: %w", err)
	}

	return nil
}

func (c *WGPUCompositor) BackendInfo() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.backendDesc
}

func (c *WGPUCompositor) Resize(w, h int) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return errors.New("nativegpu: compositor closed")
	}
	if w > 0 {
		c.width = w
	}
	if h > 0 {
		c.height = h
	}
	if c.surf != nil {
		_ = c.device.WaitIdle()
		physW, physH, _ := resolveFrameSize(displaylist.Frame{}, c.width, c.height, c.scale)
		if err := c.surf.Configure(c.device, &wgpu.SurfaceConfiguration{
			Width:       uint32(physW),
			Height:      uint32(physH),
			Format:      c.targetFmt,
			Usage:       wgpu.TextureUsageRenderAttachment | wgpu.TextureUsageCopySrc,
			PresentMode: wgpu.PresentModeFifo,
		}); err != nil {
			return fmt.Errorf("nativegpu: reconfigure surface: %w", err)
		}
	}
	return nil
}

func (c *WGPUCompositor) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	if c.device != nil {
		_ = c.device.WaitIdle()
	}
	for _, ci := range c.images {
		if ci.bindGroup != nil {
			ci.bindGroup.Release()
		}
		if ci.view != nil {
			ci.view.Release()
		}
		if ci.texture != nil {
			ci.texture.Release()
		}
	}
	clear(c.images)
	if c.atlasGroup != nil {
		c.atlasGroup.Release()
	}
	if c.atlasView != nil {
		c.atlasView.Release()
	}
	if c.atlasTex != nil {
		c.atlasTex.Release()
	}
	if c.readBuf != nil {
		c.readBuf.Release()
	}
	if c.offView != nil {
		c.offView.Release()
	}
	if c.offTex != nil {
		c.offTex.Release()
	}
	if c.backdropTempGroup != nil {
		c.backdropTempGroup.Release()
	}
	if c.backdropTempView != nil {
		c.backdropTempView.Release()
	}
	if c.backdropTempTex != nil {
		c.backdropTempTex.Release()
	}
	if c.backdropGroup != nil {
		c.backdropGroup.Release()
	}
	if c.backdropView != nil {
		c.backdropView.Release()
	}
	if c.backdropTex != nil {
		c.backdropTex.Release()
	}
	if c.backdropIB != nil {
		c.backdropIB.Release()
	}
	if c.sdfIB != nil {
		c.sdfIB.Release()
	}
	if c.imgIB != nil {
		c.imgIB.Release()
	}
	if c.txtIB != nil {
		c.txtIB.Release()
	}
	if c.backdropVPipeline != nil {
		c.backdropVPipeline.Release()
	}
	if c.backdropHPipeline != nil {
		c.backdropHPipeline.Release()
	}
	if c.textPipeline != nil {
		c.textPipeline.Release()
	}
	if c.imagePipeline != nil {
		c.imagePipeline.Release()
	}
	if c.sdfPipeline != nil {
		c.sdfPipeline.Release()
	}
	if c.sampler != nil {
		c.sampler.Release()
	}
	if c.texLayout != nil {
		c.texLayout.Release()
	}
	if c.vpGroup != nil {
		c.vpGroup.Release()
	}
	if c.vpLayout != nil {
		c.vpLayout.Release()
	}
	if c.vpBuf != nil {
		c.vpBuf.Release()
	}
	if c.device != nil {
		c.device.Release()
	}
	if c.adapter != nil {
		c.adapter.Release()
	}
	if c.surf != nil {
		c.surf.Release()
	}
	if c.instance != nil {
		c.instance.Release()
	}
	return nil
}

func (c *WGPUCompositor) ensureOffscreenTarget(w, h int) error {
	alignedRow := (uint32(w)*4 + 255) &^ 255
	needBufSz := uint64(alignedRow) * uint64(h)

	if c.offTex != nil && c.offW == w && c.offH == h && c.readBuf != nil && c.readBSz == needBufSz {
		return nil
	}
	_ = c.device.WaitIdle()
	if c.offView != nil {
		c.offView.Release()
		c.offView = nil
	}
	if c.offTex != nil {
		c.offTex.Release()
		c.offTex = nil
	}
	if c.readBuf != nil {
		c.readBuf.Release()
		c.readBuf = nil
	}

	tex, err := c.device.CreateTexture(&wgpu.TextureDescriptor{
		Label:         "nativegpu.offscreen",
		Size:          wgpu.Extent3D{Width: uint32(w), Height: uint32(h), DepthOrArrayLayers: 1},
		MipLevelCount: 1,
		SampleCount:   1,
		Dimension:     wgpu.TextureDimension2D,
		Format:        gputypes.TextureFormatRGBA8Unorm,
		Usage:         wgpu.TextureUsageRenderAttachment | wgpu.TextureUsageCopySrc,
	})
	if err != nil {
		return fmt.Errorf("nativegpu: create offscreen texture: %w", err)
	}
	view, err := c.device.CreateTextureView(tex, &wgpu.TextureViewDescriptor{
		Label:           "nativegpu.offscreen_view",
		Format:          gputypes.TextureFormatRGBA8Unorm,
		Dimension:       gputypes.TextureViewDimension2D,
		Aspect:          gputypes.TextureAspectAll,
		MipLevelCount:   1,
		ArrayLayerCount: 1,
	})
	if err != nil {
		tex.Release()
		return fmt.Errorf("nativegpu: create offscreen view: %w", err)
	}
	buf, err := c.device.CreateBuffer(&wgpu.BufferDescriptor{
		Label: "nativegpu.readback",
		Size:  needBufSz,
		Usage: wgpu.BufferUsageCopyDst | wgpu.BufferUsageMapRead,
	})
	if err != nil {
		view.Release()
		tex.Release()
		return fmt.Errorf("nativegpu: create readback buffer: %w", err)
	}

	c.offTex = tex
	c.offView = view
	c.offW = w
	c.offH = h
	c.readBuf = buf
	c.readBSz = needBufSz
	c.readRowB = alignedRow
	return nil
}

func ensureInstanceBuffer(dev *wgpu.Device, label string, cur *wgpu.Buffer, curSz uint64, need uint64) (*wgpu.Buffer, uint64, error) {
	if need == 0 {
		return cur, curSz, nil
	}
	aligned := (need + 255) &^ 255
	if cur != nil && curSz >= aligned {
		return cur, curSz, nil
	}
	if cur != nil {
		cur.Release()
	}
	newSz := aligned
	if curSz*2 > newSz {
		newSz = curSz * 2
	}
	buf, err := dev.CreateBuffer(&wgpu.BufferDescriptor{
		Label: label,
		Size:  newSz,
		Usage: wgpu.BufferUsageVertex | wgpu.BufferUsageCopyDst,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("nativegpu: create instance buffer %s: %w", label, err)
	}
	return buf, newSz, nil
}

func (c *WGPUCompositor) floatsToBytesScratch(fs []float32) []byte {
	need := len(fs) * 4
	if cap(c.uploadScratch) < need {
		c.uploadScratch = make([]byte, need)
	} else {
		c.uploadScratch = c.uploadScratch[:need]
	}
	out := c.uploadScratch
	for i, f := range fs {
		binary.LittleEndian.PutUint32(out[i*4:], math.Float32bits(f))
	}
	return out
}

func hashBytes(b []byte) uint64 {
	h := fnv.New64a()
	_, _ = h.Write(b)
	return h.Sum64()
}

func (c *WGPUCompositor) getOrUploadImage(key string, w, h int, rgba []byte) (string, error) {
	expected := w * h * 4
	if w <= 0 || h <= 0 || len(rgba) < expected {
		return "", errors.New("nativegpu: invalid image buffer")
	}
	rgba = rgba[:expected]
	dataHash := hashBytes(rgba)
	if key == "" {
		key = fmt.Sprintf("__anon_%dx%d_%x", w, h, dataHash)
	}

	if existing, ok := c.images[key]; ok {
		if existing.width == w && existing.height == h {
			if existing.hash != dataHash {
				if err := c.queue.WriteTexture(
					&wgpu.ImageCopyTexture{Texture: existing.texture, Aspect: gputypes.TextureAspectAll},
					rgba,
					&wgpu.ImageDataLayout{BytesPerRow: uint32(w * 4), RowsPerImage: uint32(h)},
					&wgpu.Extent3D{Width: uint32(w), Height: uint32(h), DepthOrArrayLayers: 1},
				); err != nil {
					return "", err
				}
				existing.hash = dataHash
			}
			return key, nil
		}
		existing.bindGroup.Release()
		existing.view.Release()
		existing.texture.Release()
		delete(c.images, key)
	}

	tex, err := c.device.CreateTexture(&wgpu.TextureDescriptor{
		Label:         "nativegpu.img." + key,
		Size:          wgpu.Extent3D{Width: uint32(w), Height: uint32(h), DepthOrArrayLayers: 1},
		MipLevelCount: 1,
		SampleCount:   1,
		Dimension:     wgpu.TextureDimension2D,
		Format:        gputypes.TextureFormatRGBA8Unorm,
		Usage:         wgpu.TextureUsageTextureBinding | wgpu.TextureUsageCopyDst,
	})
	if err != nil {
		return "", fmt.Errorf("nativegpu: create image texture: %w", err)
	}
	view, err := c.device.CreateTextureView(tex, &wgpu.TextureViewDescriptor{
		Label:           "nativegpu.img_view." + key,
		Format:          gputypes.TextureFormatRGBA8Unorm,
		Dimension:       gputypes.TextureViewDimension2D,
		Aspect:          gputypes.TextureAspectAll,
		MipLevelCount:   1,
		ArrayLayerCount: 1,
	})
	if err != nil {
		tex.Release()
		return "", fmt.Errorf("nativegpu: create image view: %w", err)
	}
	bg, err := c.device.CreateBindGroup(&wgpu.BindGroupDescriptor{
		Label:  "nativegpu.img_group." + key,
		Layout: c.texLayout,
		Entries: []wgpu.BindGroupEntry{
			{Binding: 0, TextureView: view},
			{Binding: 1, Sampler: c.sampler},
		},
	})
	if err != nil {
		view.Release()
		tex.Release()
		return "", fmt.Errorf("nativegpu: create image bind group: %w", err)
	}
	if err := c.queue.WriteTexture(
		&wgpu.ImageCopyTexture{Texture: tex, Aspect: gputypes.TextureAspectAll},
		rgba,
		&wgpu.ImageDataLayout{BytesPerRow: uint32(w * 4), RowsPerImage: uint32(h)},
		&wgpu.Extent3D{Width: uint32(w), Height: uint32(h), DepthOrArrayLayers: 1},
	); err != nil {
		bg.Release()
		view.Release()
		tex.Release()
		return "", fmt.Errorf("nativegpu: upload image texture: %w", err)
	}

	c.images[key] = &cachedImage{
		texture:   tex,
		view:      view,
		bindGroup: bg,
		width:     w,
		height:    h,
		hash:      dataHash,
	}
	return key, nil
}

func (c *WGPUCompositor) uploadDirtyAtlas() error {
	y0, y1, ok := c.atlas.consumeDirty()
	if !ok {
		return nil
	}
	rows := y1 - y0
	c.atlas.mu.Lock()
	data := make([]byte, rows*c.atlas.width)
	copy(data, c.atlas.pixels[y0*c.atlas.width:y1*c.atlas.width])
	c.atlas.mu.Unlock()

	return c.queue.WriteTexture(
		&wgpu.ImageCopyTexture{
			Texture: c.atlasTex,
			Origin:  wgpu.Origin3D{X: 0, Y: uint32(y0), Z: 0},
			Aspect:  gputypes.TextureAspectAll,
		},
		data,
		&wgpu.ImageDataLayout{
			Offset:       0,
			BytesPerRow:  uint32(c.atlas.width),
			RowsPerImage: uint32(rows),
		},
		&wgpu.Extent3D{
			Width:              uint32(c.atlas.width),
			Height:             uint32(rows),
			DepthOrArrayLayers: 1,
		},
	)
}

func toScissor(r displaylist.Rect, physW, physH int) (gputypes.ScissorRect, bool) {
	if r.Empty() {
		return gputypes.ScissorRect{}, false
	}
	x0 := int(math.Floor(float64(r.X)))
	y0 := int(math.Floor(float64(r.Y)))
	x1 := int(math.Ceil(float64(r.X + r.W)))
	y1 := int(math.Ceil(float64(r.Y + r.H)))
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > physW {
		x1 = physW
	}
	if y1 > physH {
		y1 = physH
	}
	if x1 <= x0 || y1 <= y0 {
		return gputypes.ScissorRect{}, false
	}
	return gputypes.ScissorRect{
		X:      uint32(x0),
		Y:      uint32(y0),
		Width:  uint32(x1 - x0),
		Height: uint32(y1 - y0),
	}, true
}

func (c *WGPUCompositor) ensureBackdropTargets(w, h int, fmtType gputypes.TextureFormat) error {
	if c.backdropTex != nil && c.backdropTempTex != nil && c.backdropW == w && c.backdropH == h && c.backdropFmt == fmtType {
		return nil
	}
	_ = c.device.WaitIdle()
	if c.backdropTempGroup != nil {
		c.backdropTempGroup.Release()
		c.backdropTempGroup = nil
	}
	if c.backdropTempView != nil {
		c.backdropTempView.Release()
		c.backdropTempView = nil
	}
	if c.backdropTempTex != nil {
		c.backdropTempTex.Release()
		c.backdropTempTex = nil
	}
	if c.backdropGroup != nil {
		c.backdropGroup.Release()
		c.backdropGroup = nil
	}
	if c.backdropView != nil {
		c.backdropView.Release()
		c.backdropView = nil
	}
	if c.backdropTex != nil {
		c.backdropTex.Release()
		c.backdropTex = nil
	}

	makeTarget := func(label string, usage gputypes.TextureUsage) (*wgpu.Texture, *wgpu.TextureView, *wgpu.BindGroup, error) {
		tex, err := c.device.CreateTexture(&wgpu.TextureDescriptor{
			Label:         label,
			Size:          wgpu.Extent3D{Width: uint32(w), Height: uint32(h), DepthOrArrayLayers: 1},
			MipLevelCount: 1,
			SampleCount:   1,
			Dimension:     wgpu.TextureDimension2D,
			Format:        fmtType,
			Usage:         usage,
		})
		if err != nil {
			return nil, nil, nil, err
		}
		view, err := c.device.CreateTextureView(tex, &wgpu.TextureViewDescriptor{
			Label:           label + "_view",
			Format:          fmtType,
			Dimension:       gputypes.TextureViewDimension2D,
			Aspect:          gputypes.TextureAspectAll,
			MipLevelCount:   1,
			ArrayLayerCount: 1,
		})
		if err != nil {
			tex.Release()
			return nil, nil, nil, err
		}
		bg, err := c.device.CreateBindGroup(&wgpu.BindGroupDescriptor{
			Label:  label + "_group",
			Layout: c.texLayout,
			Entries: []wgpu.BindGroupEntry{
				{Binding: 0, TextureView: view},
				{Binding: 1, Sampler: c.sampler},
			},
		})
		if err != nil {
			view.Release()
			tex.Release()
			return nil, nil, nil, err
		}
		return tex, view, bg, nil
	}

	srcTex, srcView, srcGroup, err := makeTarget("nativegpu.backdrop_src", wgpu.TextureUsageCopyDst|wgpu.TextureUsageTextureBinding)
	if err != nil {
		return fmt.Errorf("nativegpu: create backdrop src texture: %w", err)
	}
	tmpTex, tmpView, tmpGroup, err := makeTarget("nativegpu.backdrop_tmp", wgpu.TextureUsageRenderAttachment|wgpu.TextureUsageTextureBinding)
	if err != nil {
		srcGroup.Release()
		srcView.Release()
		srcTex.Release()
		return fmt.Errorf("nativegpu: create backdrop tmp texture: %w", err)
	}
	c.backdropTex = srcTex
	c.backdropView = srcView
	c.backdropGroup = srcGroup
	c.backdropTempTex = tmpTex
	c.backdropTempView = tmpView
	c.backdropTempGroup = tmpGroup
	c.backdropW = w
	c.backdropH = h
	c.backdropFmt = fmtType
	return nil
}

func (c *WGPUCompositor) encodeFrame(frame displaylist.Frame, physW, physH int, scale float32) (
	sdfInst []float32,
	imgInst []float32,
	txtInst []float32,
	bdInst []float32,
	batches []drawBatch,
	err error,
) {
	sdfInst = c.sdfScratch[:0]
	imgInst = c.imgScratch[:0]
	txtInst = c.txtScratch[:0]
	bdInst = c.backdropScratch[:0]
	batches = c.batchScratch[:0]
	defer func() {
		c.sdfScratch = sdfInst
		c.imgScratch = imgInst
		c.txtScratch = txtInst
		c.backdropScratch = bdInst
		c.batchScratch = batches
	}()

	clips := newClipStack(physW, physH)

	appendBatch := func(kind batchKind, scissor gputypes.ScissorRect, first, count uint32, imgKey string) {
		if count == 0 {
			return
		}
		if kind != batchBackdrop {
			if n := len(batches); n > 0 {
				last := &batches[n-1]
				if last.kind == kind && last.scissor == scissor && last.imageKey == imgKey && last.firstInstance+last.instanceCount == first {
					last.instanceCount += count
					return
				}
			}
		}
		batches = append(batches, drawBatch{
			kind:          kind,
			scissor:       scissor,
			firstInstance: first,
			instanceCount: count,
			imageKey:      imgKey,
		})
	}

	emitSDFInstance := func(x0, y0, x1, y1 float32, geom, radii, fillFrom, fillTo, borderCol, params, clipRect, clipRadii, filter [4]float32) {
		sdfInst = append(sdfInst,
			x0, y0, x1, y1,
			geom[0], geom[1], geom[2], geom[3],
			radii[0], radii[1], radii[2], radii[3],
			fillFrom[0], fillFrom[1], fillFrom[2], fillFrom[3],
			fillTo[0], fillTo[1], fillTo[2], fillTo[3],
			borderCol[0], borderCol[1], borderCol[2], borderCol[3],
			params[0], params[1], params[2], params[3],
			clipRect[0], clipRect[1], clipRect[2], clipRect[3],
			clipRadii[0], clipRadii[1], clipRadii[2], clipRadii[3],
			filter[0], filter[1], filter[2], filter[3],
		)
	}

	emitLine := func(x1, y1, x2, y2, width float32, col displaylist.Color, scissor gputypes.ScissorRect, clipRect, clipRadii, filter [4]float32) {
		fblur := filter[0]
		if fblur < 0 {
			fblur = 0
		}
		pad := width*0.5 + fblur*2 + 1.5
		minX, maxX := x1, x2
		if x2 < x1 {
			minX, maxX = x2, x1
		}
		minY, maxY := y1, y2
		if y2 < y1 {
			minY, maxY = y2, y1
		}
		first := uint32(len(sdfInst) / sdfInstanceFloats)
		emitSDFInstance(
			minX-pad, minY-pad, maxX+pad, maxY+pad,
			[4]float32{x1, y1, x2, y2},
			[4]float32{},
			[4]float32{col.R, col.G, col.B, col.A},
			[4]float32{},
			[4]float32{},
			[4]float32{2, width, 0, 0},
			clipRect, clipRadii, filter,
		)
		appendBatch(batchSDF, scissor, first, 1, "")
	}

	for _, cmd := range frame.Commands {
		fblur := cmd.FilterBlur * scale
		if fblur < 0 {
			fblur = 0
		}
		filt := [4]float32{fblur, cmd.FilterBrightness, clamp01f(cmd.FilterGrayscale), 0}

		switch cmd.Kind {
		case displaylist.CmdPushClip:
			r := displaylist.Rect{
				X: cmd.Rect.X * scale,
				Y: cmd.Rect.Y * scale,
				W: cmd.Rect.W * scale,
				H: cmd.Rect.H * scale,
			}
			rad := normalizedRadii(displaylist.Radii{
				TL: cmd.Radii.TL * scale,
				TR: cmd.Radii.TR * scale,
				BR: cmd.Radii.BR * scale,
				BL: cmd.Radii.BL * scale,
			}, r.W, r.H)
			clips.push(r, rad)

		case displaylist.CmdPopClip:
			clips.pop()

		case displaylist.CmdBoxShadow:
			if cmd.Color.IsTransparent() || cmd.Rect.Empty() {
				continue
			}
			scissor, ok := toScissor(clips.effectiveBounds(physW, physH), physW, physH)
			if !ok {
				continue
			}
			spread := cmd.ShadowSpread * scale
			blur := cmd.ShadowBlur * scale
			if blur < 0 {
				blur = 0
			}
			ccx, ccy, chw, chh, crad := clips.activeRoundedClip()
			if cmd.InsetShadow {
				rx, ry := cmd.Rect.X*scale, cmd.Rect.Y*scale
				rw, rh := cmd.Rect.W*scale, cmd.Rect.H*scale
				outerRad := normalizedRadii(displaylist.Radii{
					TL: cmd.Radii.TL * scale,
					TR: cmd.Radii.TR * scale,
					BR: cmd.Radii.BR * scale,
					BL: cmd.Radii.BL * scale,
				}, rw, rh)
				ohw, ohh := rw*0.5, rh*0.5
				ocx, ocy := rx+ohw, ry+ohh
				inX := (cmd.Rect.X+cmd.ShadowOffsetX)*scale + spread
				inY := (cmd.Rect.Y+cmd.ShadowOffsetY)*scale + spread
				inW := cmd.Rect.W*scale - spread*2
				inH := cmd.Rect.H*scale - spread*2
				var innerGeom, innerRad [4]float32
				innerEmpty := float32(0)
				if inW <= 0 || inH <= 0 {
					innerEmpty = 1
				} else {
					ihw, ihh := inW*0.5, inH*0.5
					innerGeom = [4]float32{inX + ihw, inY + ihh, ihw, ihh}
					innerRad = normalizedRadii(displaylist.Radii{
						TL: cmd.Radii.TL*scale - spread,
						TR: cmd.Radii.TR*scale - spread,
						BR: cmd.Radii.BR*scale - spread,
						BL: cmd.Radii.BL*scale - spread,
					}, inW, inH)
				}
				first := uint32(len(sdfInst) / sdfInstanceFloats)
				emitSDFInstance(
					rx-1.5, ry-1.5, rx+rw+1.5, ry+rh+1.5,
					[4]float32{ocx, ocy, ohw, ohh},
					outerRad,
					[4]float32{cmd.Color.R, cmd.Color.G, cmd.Color.B, cmd.Color.A},
					innerGeom,
					innerRad,
					[4]float32{3, blur, innerEmpty, 0},
					[4]float32{ccx, ccy, chw, chh},
					crad,
					filt,
				)
				appendBatch(batchSDF, scissor, first, 1, "")
				continue
			}

			sx := (cmd.Rect.X+cmd.ShadowOffsetX)*scale - spread
			sy := (cmd.Rect.Y+cmd.ShadowOffsetY)*scale - spread
			sw := cmd.Rect.W*scale + spread*2
			sh := cmd.Rect.H*scale + spread*2
			if sw <= 0 || sh <= 0 {
				continue
			}
			rad := normalizedRadii(displaylist.Radii{
				TL: cmd.Radii.TL*scale + spread,
				TR: cmd.Radii.TR*scale + spread,
				BR: cmd.Radii.BR*scale + spread,
				BL: cmd.Radii.BL*scale + spread,
			}, sw, sh)
			hw, hh := sw*0.5, sh*0.5
			cx, cy := sx+hw, sy+hh
			pad := (blur+fblur)*2 + 2
			first := uint32(len(sdfInst) / sdfInstanceFloats)
			emitSDFInstance(
				sx-pad, sy-pad, sx+sw+pad, sy+sh+pad,
				[4]float32{cx, cy, hw, hh},
				rad,
				[4]float32{cmd.Color.R, cmd.Color.G, cmd.Color.B, cmd.Color.A},
				[4]float32{},
				[4]float32{},
				[4]float32{1, blur, 0, 0},
				[4]float32{ccx, ccy, chw, chh},
				crad,
				filt,
			)
			appendBatch(batchSDF, scissor, first, 1, "")

		case displaylist.CmdFillRect:
			if cmd.Rect.Empty() {
				continue
			}
			scissor, ok := toScissor(clips.effectiveBounds(physW, physH), physW, physH)
			if !ok {
				continue
			}
			rx, ry := cmd.Rect.X*scale, cmd.Rect.Y*scale
			rw, rh := cmd.Rect.W*scale, cmd.Rect.H*scale
			rad := normalizedRadii(displaylist.Radii{
				TL: cmd.Radii.TL * scale,
				TR: cmd.Radii.TR * scale,
				BR: cmd.Radii.BR * scale,
				BL: cmd.Radii.BL * scale,
			}, rw, rh)
			hw, hh := rw*0.5, rh*0.5
			cx, cy := rx+hw, ry+hh
			ccx, ccy, chw, chh, crad := clips.activeRoundedClip()

			if cmd.BackdropBlur > 0 {
				sigma, bRad := blurParams(cmd.BackdropBlur * scale)
				padY := float32(bRad) + 2
				// Two consecutive backdrop instances: [0] H pass (expanded vertically), [1] V pass (exact rect).
				hx0, hy0, hx1, hy1 := rx-1.5, ry-padY, rx+rw+1.5, ry+rh+padY
				if hx0 < 0 {
					hx0 = 0
				}
				if hy0 < 0 {
					hy0 = 0
				}
				if hx1 > float32(physW) {
					hx1 = float32(physW)
				}
				if hy1 > float32(physH) {
					hy1 = float32(physH)
				}
				firstBD := uint32(len(bdInst) / backdropInstanceFloats)
				bdInst = append(bdInst,
					hx0, hy0, hx1, hy1,
					cx, cy, hw, hh,
					rad[0], rad[1], rad[2], rad[3],
					ccx, ccy, chw, chh,
					crad[0], crad[1], crad[2], crad[3],
					sigma, float32(bRad), 1, 0,
				)
				bdInst = append(bdInst,
					rx-1.5, ry-1.5, rx+rw+1.5, ry+rh+1.5,
					cx, cy, hw, hh,
					rad[0], rad[1], rad[2], rad[3],
					ccx, ccy, chw, chh,
					crad[0], crad[1], crad[2], crad[3],
					sigma, float32(bRad), 0, 1,
				)
				appendBatch(batchBackdrop, scissor, firstBD, 2, "")
			}

			fillFrom := [4]float32{cmd.Color.R, cmd.Color.G, cmd.Color.B, cmd.Color.A}
			var fillTo [4]float32
			gradEnabled := float32(0)
			gradAng := float32(0)
			if cmd.Gradient.Enabled {
				fillFrom = [4]float32{cmd.Gradient.From.R, cmd.Gradient.From.G, cmd.Gradient.From.B, cmd.Gradient.From.A}
				fillTo = [4]float32{cmd.Gradient.To.R, cmd.Gradient.To.G, cmd.Gradient.To.B, cmd.Gradient.To.A}
				gradEnabled = 1
				gradAng = float32(float64(cmd.Gradient.AngleDeg) * math.Pi / 180.0)
			}
			borderW := cmd.BorderWidth * scale
			if borderW < 0 {
				borderW = 0
			}
			borderCol := [4]float32{cmd.BorderColor.R, cmd.BorderColor.G, cmd.BorderColor.B, cmd.BorderColor.A}
			qpad := fblur*2 + 1.5
			first := uint32(len(sdfInst) / sdfInstanceFloats)
			emitSDFInstance(
				rx-qpad, ry-qpad, rx+rw+qpad, ry+rh+qpad,
				[4]float32{cx, cy, hw, hh},
				rad,
				fillFrom,
				fillTo,
				borderCol,
				[4]float32{0, borderW, gradEnabled, gradAng},
				[4]float32{ccx, ccy, chw, chh},
				crad,
				filt,
			)
			appendBatch(batchSDF, scissor, first, 1, "")

		case displaylist.CmdDrawLine:
			if cmd.Color.IsTransparent() || cmd.LineWidth <= 0 {
				continue
			}
			scissor, ok := toScissor(clips.effectiveBounds(physW, physH), physW, physH)
			if !ok {
				continue
			}
			ccx, ccy, chw, chh, crad := clips.activeRoundedClip()
			emitLine(
				cmd.X1*scale, cmd.Y1*scale,
				cmd.X2*scale, cmd.Y2*scale,
				cmd.LineWidth*scale,
				cmd.Color,
				scissor,
				[4]float32{ccx, ccy, chw, chh},
				crad,
				filt,
			)

		case displaylist.CmdDrawImage:
			if cmd.Rect.Empty() || cmd.Opacity <= 0 || cmd.ImageWidth <= 0 || cmd.ImageHeight <= 0 {
				continue
			}
			scissor, ok := toScissor(clips.effectiveBounds(physW, physH), physW, physH)
			if !ok {
				continue
			}
			key, upErr := c.getOrUploadImage(cmd.ImageKey, cmd.ImageWidth, cmd.ImageHeight, cmd.ImageRGBA)
			if upErr != nil {
				return nil, nil, nil, nil, nil, upErr
			}
			opacity := clamp01f(cmd.Opacity)
			rx, ry := cmd.Rect.X*scale, cmd.Rect.Y*scale
			rw, rh := cmd.Rect.W*scale, cmd.Rect.H*scale
			rad := normalizedRadii(displaylist.Radii{
				TL: cmd.Radii.TL * scale,
				TR: cmd.Radii.TR * scale,
				BR: cmd.Radii.BR * scale,
				BL: cmd.Radii.BL * scale,
			}, rw, rh)
			hw, hh := rw*0.5, rh*0.5
			cx, cy := rx+hw, ry+hh
			ccx, ccy, chw, chh, crad := clips.activeRoundedClip()
			first := uint32(len(imgInst) / imageInstanceFloats)
			imgInst = append(imgInst,
				rx, ry, rx+rw, ry+rh,
				cx, cy, hw, hh,
				rad[0], rad[1], rad[2], rad[3],
				ccx, ccy, chw, chh,
				crad[0], crad[1], crad[2], crad[3],
				opacity,
				filt[0], filt[1], filt[2], filt[3],
			)
			appendBatch(batchImage, scissor, first, 1, key)

		case displaylist.CmdDrawText:
			if cmd.Text == "" || cmd.Color.IsTransparent() {
				continue
			}
			scissor, ok := toScissor(clips.effectiveBounds(physW, physH), physW, physH)
			if !ok {
				continue
			}
			size := cmd.FontSize
			if size <= 0 {
				size = 14
			}
			pxSize := int(math.Round(float64(size * scale)))
			if pxSize < 6 {
				pxSize = 6
			}
			v := c.fonts.resolveVariant(cmd.FontFamily, cmd.FontWeight, cmd.Italic)
			ascent, _ := c.fonts.fontMetricsPx(v, pxSize)
			startX := cmd.Rect.X * scale
			penX := startX
			baselineY := cmd.Rect.Y*scale + ascent
			ccx, ccy, chw, chh, crad := clips.activeRoundedClip()
			col := [4]float32{cmd.Color.R, cmd.Color.G, cmd.Color.B, cmd.Color.A}

			var prev rune
			first := uint32(len(txtInst) / textInstanceFloats)
			emitted := uint32(0)
			for _, r := range cmd.Text {
				if r == '\n' {
					penX = startX
					baselineY += float32(pxSize) * 1.25
					prev = 0
					continue
				}
				penX += c.fonts.kernPx(v, pxSize, prev, r)
				prev = r
				g, synthetic, gok := c.atlas.getOrRasterize(c.fonts, v, pxSize, r)
				if !gok {
					continue
				}
				if !g.empty {
					gx0 := float32(math.Round(float64(penX))) + float32(g.bearingX)
					gy0 := float32(math.Round(float64(baselineY))) + float32(g.bearingY)
					gx1 := gx0 + float32(g.width)
					gy1 := gy0 + float32(g.height)
					topShear := float32(0)
					if synthetic {
						topShear = float32(g.height) * 0.2
					}
					u0, v0 := float32(g.rect.U0), float32(g.rect.V0)
					u1, v1 := float32(g.rect.U1), float32(g.rect.V1)
					txtInst = append(txtInst,
						gx0, gy0, gx1, gy1,
						u0, v0, u1, v1,
						col[0], col[1], col[2], col[3],
						ccx, ccy, chw, chh,
						crad[0], crad[1], crad[2], crad[3],
						topShear,
						filt[0], filt[1], filt[2], filt[3],
					)
					emitted++
				}
				penX += g.advance
			}
			appendBatch(batchText, scissor, first, emitted, "")

			endX := penX
			thickness := float32(pxSize) * 0.075
			if thickness < 1 {
				thickness = 1
			}
			if cmd.Underline && endX > startX {
				uy := baselineY + float32(pxSize)*0.12
				emitLine(startX, uy, endX, uy, thickness, cmd.Color, scissor, [4]float32{ccx, ccy, chw, chh}, crad, filt)
			}
			if cmd.Strike && endX > startX {
				sy := baselineY - ascent*0.33
				emitLine(startX, sy, endX, sy, thickness, cmd.Color, scissor, [4]float32{ccx, ccy, chw, chh}, crad, filt)
			}
		}
	}

	return sdfInst, imgInst, txtInst, bdInst, batches, nil
}

func (c *WGPUCompositor) recordPass(
	targetTex *wgpu.Texture,
	targetView *wgpu.TextureView,
	targetFmt gputypes.TextureFormat,
	frame displaylist.Frame,
	physW, physH int,
	scale float32,
	copyToReadback bool,
) (*wgpu.CommandBuffer, error) {
	// If the atlas resets mid-encoding we simply re-encode once so all glyph UVs match.
	c.atlas.mu.Lock()
	genBefore := c.atlas.resetGen
	c.atlas.mu.Unlock()

	sdfInst, imgInst, txtInst, bdInst, batches, err := c.encodeFrame(frame, physW, physH, scale)
	if err != nil {
		return nil, err
	}

	c.atlas.mu.Lock()
	genAfter := c.atlas.resetGen
	c.atlas.mu.Unlock()
	if genAfter != genBefore {
		sdfInst, imgInst, txtInst, bdInst, batches, err = c.encodeFrame(frame, physW, physH, scale)
		if err != nil {
			return nil, err
		}
	}

	if err := c.uploadDirtyAtlas(); err != nil {
		return nil, fmt.Errorf("nativegpu: upload glyph atlas: %w", err)
	}

	vpBytes := c.floatsToBytesScratch([]float32{float32(physW), float32(physH), 0, 0})
	if err := c.queue.WriteBuffer(c.vpBuf, 0, vpBytes); err != nil {
		return nil, fmt.Errorf("nativegpu: write viewport uniform: %w", err)
	}

	uploadBytes := len(vpBytes)
	if len(sdfInst) > 0 {
		b := c.floatsToBytesScratch(sdfInst)
		c.sdfIB, c.sdfIBSz, err = ensureInstanceBuffer(c.device, "nativegpu.sdf_ib", c.sdfIB, c.sdfIBSz, uint64(len(b)))
		if err != nil {
			return nil, err
		}
		if err := c.queue.WriteBuffer(c.sdfIB, 0, b); err != nil {
			return nil, fmt.Errorf("nativegpu: write sdf instances: %w", err)
		}
		uploadBytes += len(b)
	}
	if len(imgInst) > 0 {
		b := c.floatsToBytesScratch(imgInst)
		c.imgIB, c.imgIBSz, err = ensureInstanceBuffer(c.device, "nativegpu.img_ib", c.imgIB, c.imgIBSz, uint64(len(b)))
		if err != nil {
			return nil, err
		}
		if err := c.queue.WriteBuffer(c.imgIB, 0, b); err != nil {
			return nil, fmt.Errorf("nativegpu: write image instances: %w", err)
		}
		uploadBytes += len(b)
	}
	if len(txtInst) > 0 {
		b := c.floatsToBytesScratch(txtInst)
		c.txtIB, c.txtIBSz, err = ensureInstanceBuffer(c.device, "nativegpu.txt_ib", c.txtIB, c.txtIBSz, uint64(len(b)))
		if err != nil {
			return nil, err
		}
		if err := c.queue.WriteBuffer(c.txtIB, 0, b); err != nil {
			return nil, fmt.Errorf("nativegpu: write text instances: %w", err)
		}
		uploadBytes += len(b)
	}
	if len(bdInst) > 0 {
		if err := c.ensureBackdropTargets(physW, physH, targetFmt); err != nil {
			return nil, err
		}
		b := c.floatsToBytesScratch(bdInst)
		c.backdropIB, c.backdropIBSz, err = ensureInstanceBuffer(c.device, "nativegpu.backdrop_ib", c.backdropIB, c.backdropIBSz, uint64(len(b)))
		if err != nil {
			return nil, err
		}
		if err := c.queue.WriteBuffer(c.backdropIB, 0, b); err != nil {
			return nil, fmt.Errorf("nativegpu: write backdrop instances: %w", err)
		}
		uploadBytes += len(b)
	}

	enc, err := c.device.CreateCommandEncoder(&wgpu.CommandEncoderDescriptor{Label: "nativegpu.frame"})
	if err != nil {
		return nil, fmt.Errorf("nativegpu: create command encoder: %w", err)
	}

	beginMainPass := func(clear bool) (*wgpu.RenderPassEncoder, error) {
		loadOp := gputypes.LoadOpLoad
		if clear {
			loadOp = gputypes.LoadOpClear
		}
		p, err := enc.BeginRenderPass(&wgpu.RenderPassDescriptor{
			Label: "nativegpu.render_pass",
			ColorAttachments: []wgpu.RenderPassColorAttachment{{
				View:    targetView,
				LoadOp:  loadOp,
				StoreOp: gputypes.StoreOpStore,
				ClearValue: gputypes.Color{
					R: float64(clamp01f(frame.Background.R)),
					G: float64(clamp01f(frame.Background.G)),
					B: float64(clamp01f(frame.Background.B)),
					A: float64(clamp01f(frame.Background.A)),
				},
			}},
		})
		if err != nil {
			return nil, err
		}
		p.SetViewport(gputypes.Viewport{
			X: 0, Y: 0,
			Width: float32(physW), Height: float32(physH),
			MinDepth: 0, MaxDepth: 1,
		})
		p.SetBindGroup(0, c.vpGroup, nil)
		return p, nil
	}

	pass, err := beginMainPass(true)
	if err != nil {
		enc.DiscardEncoding()
		return nil, fmt.Errorf("nativegpu: begin render pass: %w", err)
	}

	stats := frameStats{
		sdfInstances:   len(sdfInst) / sdfInstanceFloats,
		imageInstances: len(imgInst) / imageInstanceFloats,
		textInstances:  len(txtInst) / textInstanceFloats,
		uploadBytes:    uploadBytes,
	}

	hasScissor := false
	var lastScissor gputypes.ScissorRect
	hasPipe := false
	var lastPipe batchKind
	lastImgKey := ""

	for _, b := range batches {
		if b.kind == batchBackdrop {
			if err := pass.End(); err != nil {
				enc.DiscardEncoding()
				return nil, fmt.Errorf("nativegpu: end render pass before backdrop: %w", err)
			}

			// Snapshot already-composited target texture into backdropTex.
			enc.CopyTextureToTexture(targetTex, c.backdropTex, []wgpu.TextureCopy{{
				Source:      wgpu.ImageCopyTexture{Texture: targetTex, Aspect: gputypes.TextureAspectAll},
				Destination: wgpu.ImageCopyTexture{Texture: c.backdropTex, Aspect: gputypes.TextureAspectAll},
				Size:        wgpu.Extent3D{Width: uint32(physW), Height: uint32(physH), DepthOrArrayLayers: 1},
			}})

			// Horizontal blur pass -> backdropTempTex (expanded vertically by blur radius).
			hOff := uint64(b.firstInstance) * backdropInstanceFloats * 4
			hInst := bdInst[int(b.firstInstance)*backdropInstanceFloats : int(b.firstInstance+1)*backdropInstanceFloats]
			hScissor, hOk := toScissor(displaylist.Rect{
				X: hInst[0],
				Y: hInst[1],
				W: hInst[2] - hInst[0],
				H: hInst[3] - hInst[1],
			}, physW, physH)
			if hOk {
				hPass, err := enc.BeginRenderPass(&wgpu.RenderPassDescriptor{
					Label: "nativegpu.backdrop_h",
					ColorAttachments: []wgpu.RenderPassColorAttachment{{
						View:       c.backdropTempView,
						LoadOp:     gputypes.LoadOpClear,
						StoreOp:    gputypes.StoreOpStore,
						ClearValue: gputypes.Color{R: 0, G: 0, B: 0, A: 0},
					}},
				})
				if err != nil {
					enc.DiscardEncoding()
					return nil, fmt.Errorf("nativegpu: begin backdrop H pass: %w", err)
				}
				hPass.SetViewport(gputypes.Viewport{X: 0, Y: 0, Width: float32(physW), Height: float32(physH), MinDepth: 0, MaxDepth: 1})
				hPass.SetScissorRect(hScissor)
				hPass.SetBindGroup(0, c.vpGroup, nil)
				hPass.SetBindGroup(1, c.backdropGroup, nil)
				hPass.SetPipeline(c.backdropHPipeline)
				hPass.SetVertexBuffer(0, c.backdropIB, hOff)
				hPass.Draw(gputypes.DrawArgs{VertexCount: 6, InstanceCount: 1})
				if err := hPass.End(); err != nil {
					enc.DiscardEncoding()
					return nil, fmt.Errorf("nativegpu: end backdrop H pass: %w", err)
				}
				stats.drawCalls++
			}

			// Re-open main render pass (LoadOpLoad) and composite vertical blur pass.
			pass, err = beginMainPass(false)
			if err != nil {
				enc.DiscardEncoding()
				return nil, fmt.Errorf("nativegpu: reopen render pass after backdrop: %w", err)
			}
			if hOk {
				vOff := uint64(b.firstInstance+1) * backdropInstanceFloats * 4
				pass.SetScissorRect(b.scissor)
				pass.SetBindGroup(1, c.backdropTempGroup, nil)
				pass.SetPipeline(c.backdropVPipeline)
				pass.SetVertexBuffer(0, c.backdropIB, vOff)
				pass.Draw(gputypes.DrawArgs{VertexCount: 6, InstanceCount: 1})
				stats.drawCalls++
			}
			hasScissor = false
			hasPipe = false
			lastImgKey = ""
			continue
		}

		if !hasScissor || lastScissor != b.scissor {
			pass.SetScissorRect(b.scissor)
			lastScissor = b.scissor
			hasScissor = true
		}
		switch b.kind {
		case batchSDF:
			if !hasPipe || lastPipe != batchSDF {
				pass.SetPipeline(c.sdfPipeline)
				lastPipe = batchSDF
				hasPipe = true
			}
			pass.SetVertexBuffer(0, c.sdfIB, uint64(b.firstInstance)*sdfInstanceFloats*4)
		case batchImage:
			ci, ok := c.images[b.imageKey]
			if !ok {
				continue
			}
			if !hasPipe || lastPipe != batchImage {
				pass.SetPipeline(c.imagePipeline)
				lastPipe = batchImage
				hasPipe = true
				lastImgKey = ""
			}
			if lastImgKey != b.imageKey {
				pass.SetBindGroup(1, ci.bindGroup, nil)
				lastImgKey = b.imageKey
			}
			pass.SetVertexBuffer(0, c.imgIB, uint64(b.firstInstance)*imageInstanceFloats*4)
		case batchText:
			if !hasPipe || lastPipe != batchText {
				pass.SetPipeline(c.textPipeline)
				pass.SetBindGroup(1, c.atlasGroup, nil)
				lastPipe = batchText
				hasPipe = true
			}
			pass.SetVertexBuffer(0, c.txtIB, uint64(b.firstInstance)*textInstanceFloats*4)
		}
		pass.Draw(gputypes.DrawArgs{
			VertexCount:   6,
			InstanceCount: b.instanceCount,
			FirstVertex:   0,
			FirstInstance: 0,
		})
		stats.drawCalls++
	}
	c.lastStats = stats

	if err := pass.End(); err != nil {
		enc.DiscardEncoding()
		return nil, fmt.Errorf("nativegpu: end render pass: %w", err)
	}

	if copyToReadback {
		enc.CopyTextureToBuffer(c.offTex, c.readBuf, []wgpu.BufferTextureCopy{{
			BufferLayout: wgpu.ImageDataLayout{
				Offset:       0,
				BytesPerRow:  c.readRowB,
				RowsPerImage: uint32(physH),
			},
			TextureBase: wgpu.ImageCopyTexture{
				Texture: c.offTex,
				Aspect:  gputypes.TextureAspectAll,
			},
			Size: wgpu.Extent3D{
				Width:              uint32(physW),
				Height:             uint32(physH),
				DepthOrArrayLayers: 1,
			},
		}})
	}

	cmd, err := enc.Finish()
	if err != nil {
		return nil, fmt.Errorf("nativegpu: finish command encoder: %w", err)
	}
	return cmd, nil
}

func (c *WGPUCompositor) RenderToImage(frame displaylist.Frame) (*image.RGBA, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, errors.New("nativegpu: compositor closed")
	}

	physW, physH, scale := resolveFrameSize(frame, c.width, c.height, c.scale)
	if err := c.ensureOffscreenTarget(physW, physH); err != nil {
		return nil, err
	}

	cmd, err := c.recordPass(c.offTex, c.offView, gputypes.TextureFormatRGBA8Unorm, frame, physW, physH, scale, true)
	if err != nil {
		return nil, err
	}

	c.queue.SetSwapchainSuppressed(true)
	_, subErr := c.queue.Submit(cmd)
	c.queue.SetSwapchainSuppressed(false)
	if subErr != nil {
		cmd.Release()
		return nil, fmt.Errorf("nativegpu: submit offscreen frame: %w", subErr)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := c.readBuf.Map(ctx, wgpu.MapModeRead, 0, c.readBSz); err != nil {
		return nil, fmt.Errorf("nativegpu: map readback buffer: %w", err)
	}
	defer func() { _ = c.readBuf.Unmap() }()

	rng, err := c.readBuf.MappedRange(0, c.readBSz)
	if err != nil {
		return nil, fmt.Errorf("nativegpu: mapped range: %w", err)
	}
	src := rng.Bytes()

	img := image.NewRGBA(image.Rect(0, 0, physW, physH))
	rowBytes := physW * 4
	for y := 0; y < physH; y++ {
		srcOff := y * int(c.readRowB)
		dstOff := y * img.Stride
		copy(img.Pix[dstOff:dstOff+rowBytes], src[srcOff:srcOff+rowBytes])
	}
	return img, nil
}

func (c *WGPUCompositor) Present(frame displaylist.Frame) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return errors.New("nativegpu: compositor closed")
	}

	physW, physH, scale := resolveFrameSize(frame, c.width, c.height, c.scale)
	if c.surf == nil {
		if err := c.ensureOffscreenTarget(physW, physH); err != nil {
			return err
		}
		cmd, err := c.recordPass(c.offTex, c.offView, gputypes.TextureFormatRGBA8Unorm, frame, physW, physH, scale, false)
		if err != nil {
			return err
		}
		c.queue.SetSwapchainSuppressed(true)
		_, subErr := c.queue.Submit(cmd)
		c.queue.SetSwapchainSuppressed(false)
		if subErr != nil {
			cmd.Release()
			return fmt.Errorf("nativegpu: submit headless present: %w", subErr)
		}
		c.device.Poll(wgpu.PollWait)
		return nil
	}

	surfTex, _, err := c.surf.GetCurrentTexture()
	if err != nil {
		return fmt.Errorf("nativegpu: acquire swapchain texture: %w", err)
	}
	view, err := surfTex.CreateView(nil)
	if err != nil {
		c.surf.DiscardTexture()
		return fmt.Errorf("nativegpu: create swapchain view: %w", err)
	}
	defer view.Release()

	cmd, err := c.recordPass(surfTex.AsTexture(), view, c.targetFmt, frame, physW, physH, scale, false)
	if err != nil {
		c.surf.DiscardTexture()
		return err
	}
	if _, err := c.queue.Submit(cmd); err != nil {
		cmd.Release()
		c.surf.DiscardTexture()
		return fmt.Errorf("nativegpu: submit swapchain frame: %w", err)
	}
	if err := c.surf.Present(surfTex); err != nil {
		return fmt.Errorf("nativegpu: present swapchain frame: %w", err)
	}
	return nil
}
