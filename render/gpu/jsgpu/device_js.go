//go:build js && wasm

package jsgpu

import (
	"errors"
	"fmt"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/render/gpu"
)

// Device is the WebGPU-backed gpu.Device. Construct via Open.
type Device struct {
	gpuNS    js.Value // navigator.gpu
	dev      js.Value // GPUDevice
	queue    *queue
	format   gpu.TextureFormat
	features map[string]bool
}

// Open finds the canvas by ID, acquires an adapter + device, and returns a
// ready-to-use gpu.Device plus the Surface for that canvas. The same
// canvasID can be used across multiple Open calls (each produces a fresh
// device) but typical apps keep one Device for the lifetime of the canvas.
func Open(canvasID string) (*Device, gpu.Surface, error) {
	canvas := js.Global().Get("document").Call("getElementById", canvasID)
	if canvas.IsNull() || canvas.IsUndefined() {
		return nil, nil, fmt.Errorf("jsgpu: canvas #%s not found", canvasID)
	}
	gpuNS := js.Global().Get("navigator").Get("gpu")
	if gpuNS.IsUndefined() {
		return nil, nil, errors.New("jsgpu: navigator.gpu unavailable")
	}

	adapter, err := jsutil.AwaitPromise(gpuNS.Call("requestAdapter"))
	if err != nil {
		return nil, nil, fmt.Errorf("jsgpu: requestAdapter: %w", err)
	}
	if adapter.IsNull() || adapter.IsUndefined() {
		return nil, nil, errors.New("jsgpu: no adapter available")
	}

	// Ask for every compression family the adapter reports. A device cannot
	// gain a feature after requestDevice, so a family left out here is lost for
	// the life of the device.
	adapterFeatures := compressionFeatureSet(adapter)
	request := map[string]any{}
	if len(adapterFeatures) > 0 {
		required := make([]any, 0, len(adapterFeatures))
		for _, name := range blockTextureFeatures() {
			if adapterFeatures[name] {
				required = append(required, name)
			}
		}
		request["requiredFeatures"] = required
	}
	devVal, err := jsutil.AwaitPromise(adapter.Call("requestDevice", request))
	if err != nil {
		return nil, nil, fmt.Errorf("jsgpu: requestDevice: %w", err)
	}

	// Read the granted features from the DEVICE, not from the adapter. The
	// adapter list says what the hardware could do; only the device list says
	// what this device was created with. A browser may grant fewer than asked,
	// and a format outside the granted set throws at createTexture. Trusting
	// the adapter would turn that into a browser error the Go caller never saw
	// coming.
	features := compressionFeatureSet(devVal)

	format := parseCanvasFormat(gpuNS.Call("getPreferredCanvasFormat").String())

	ctx := canvas.Call("getContext", "webgpu")
	if ctx.IsNull() || ctx.IsUndefined() {
		return nil, nil, errors.New("jsgpu: canvas.getContext('webgpu') returned null")
	}
	ctx.Call("configure", map[string]any{
		"device":    devVal,
		"format":    encodeCanvasFormat(format),
		"alphaMode": "premultiplied",
	})

	d := &Device{
		gpuNS:    gpuNS,
		dev:      devVal,
		format:   format,
		features: features,
	}
	d.queue = &queue{js: devVal.Get("queue")}

	return d, &surface{canvas: canvas, ctx: ctx}, nil
}

// Queue returns the default submission queue.
func (d *Device) Queue() gpu.Queue { return d.queue }

// PreferredSurfaceFormat returns the format the swap chain was configured with.
func (d *Device) PreferredSurfaceFormat() gpu.TextureFormat { return d.format }

// NativeDevice returns the underlying WebGPU GPUDevice as a syscall/js value, so
// an external system (an Eos inference runtime or an Elio compute pass) can
// record onto the same device this renderer draws on. One half of the
// device-sharing seam for the Eos↔Elio↔Selena triad.
func (d *Device) NativeDevice() js.Value { return d.dev }

// WrapDevice adopts an externally-created GPUDevice — one already shared with an
// inference runtime, or supplied by the host — as a gpu.Device, instead of
// requesting a fresh adapter+device via Open. The returned Device has no
// Surface; pair it with a surface separately, or use it for compute only. The
// other half of the triad device-sharing seam.
func WrapDevice(dev js.Value) (*Device, error) {
	if dev.IsNull() || dev.IsUndefined() {
		return nil, errors.New("jsgpu: WrapDevice: nil device")
	}
	gpuNS := js.Global().Get("navigator").Get("gpu")
	format := gpu.FormatBGRA8Unorm
	if !gpuNS.IsUndefined() {
		format = parseCanvasFormat(gpuNS.Call("getPreferredCanvasFormat").String())
	}
	d := &Device{
		gpuNS:    gpuNS,
		dev:      dev,
		format:   format,
		features: compressionFeatureSet(dev),
	}
	d.queue = &queue{js: dev.Get("queue")}
	return d, nil
}

func (d *Device) SupportsTextureFormat(format gpu.TextureFormat) bool {
	switch format {
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB,
		gpu.FormatR8Unorm, gpu.FormatRG8Unorm,
		gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB,
		gpu.FormatRGBA16Float, gpu.FormatRGBA32Float,
		gpu.FormatRGB9E5Ufloat, gpu.FormatRGB10A2Unorm,
		gpu.FormatDepth16Unorm, gpu.FormatDepth24Plus,
		gpu.FormatDepth24PlusStencil8, gpu.FormatDepth32Float,
		gpu.FormatR32Uint:
		return true
	default:
		if feature := textureCompressionFeature(format); feature != "" {
			return d.features[feature]
		}
		return false
	}
}

// CreateBuffer allocates a GPU buffer.
func (d *Device) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	if desc.Size <= 0 {
		return nil, fmt.Errorf("jsgpu: %w: buffer size must be > 0", gpu.ErrInvalidDesc)
	}
	dict := map[string]any{
		"size":  desc.Size,
		"usage": encodeBufferUsage(desc.Usage),
	}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}
	js := d.dev.Call("createBuffer", dict)
	return &buffer{js: js, size: desc.Size, usage: desc.Usage}, nil
}

// CreateTexture allocates a GPU texture.
func (d *Device) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	if desc.Width <= 0 || desc.Height <= 0 {
		return nil, fmt.Errorf("jsgpu: %w: texture dimensions must be > 0", gpu.ErrInvalidDesc)
	}
	if feature := textureCompressionFeature(desc.Format); feature != "" && !d.features[feature] {
		return nil, fmt.Errorf("jsgpu: %w: texture format %s requires %s",
			gpu.ErrUnsupported, encodeTextureFormat(desc.Format), feature)
	}
	layers := desc.DepthOrArrayLayers
	if layers == 0 {
		layers = 1
	}
	sampleCount := desc.SampleCount
	if sampleCount == 0 {
		sampleCount = 1
	}
	dict := map[string]any{
		"size": map[string]any{
			"width":              desc.Width,
			"height":             desc.Height,
			"depthOrArrayLayers": layers,
		},
		"format":      encodeTextureFormat(desc.Format),
		"usage":       encodeTextureUsage(desc.Usage),
		"sampleCount": sampleCount,
	}
	if desc.Dimension != gpu.TextureDimensionUndefined {
		dict["dimension"] = encodeTextureDimension(desc.Dimension)
	}
	if desc.MipLevelCount > 1 {
		dict["mipLevelCount"] = desc.MipLevelCount
	}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}
	js := d.dev.Call("createTexture", dict)
	return &texture{
		js:     js,
		width:  desc.Width,
		height: desc.Height,
		format: desc.Format,
	}, nil
}

// compressionFeatureSet reads the texture-compression features one
// GPUAdapter or GPUDevice reports. Both expose a setlike features member, so
// one reader serves both.
func compressionFeatureSet(source js.Value) map[string]bool {
	features := map[string]bool{}
	reported := source.Get("features")
	if reported.IsUndefined() || reported.IsNull() {
		return features
	}
	for _, name := range blockTextureFeatures() {
		if reported.Call("has", name).Bool() {
			features[name] = true
		}
	}
	return features
}

// CreateSampler allocates a GPU sampler.
func (d *Device) CreateSampler(desc gpu.SamplerDesc) (gpu.Sampler, error) {
	dict := map[string]any{
		"magFilter":    encodeFilterMode(desc.MagFilter),
		"minFilter":    encodeFilterMode(desc.MinFilter),
		"mipmapFilter": encodeFilterMode(desc.MipmapFilter),
		"addressModeU": encodeAddressMode(desc.AddressU),
		"addressModeV": encodeAddressMode(desc.AddressV),
		"addressModeW": encodeAddressMode(desc.AddressW),
	}
	// WebGPU treats a sampler with a .compare property as a comparison
	// sampler and expects the bind-group entry to be `comparison`. Only
	// set the key when the caller actually wants one.
	if desc.Compare != gpu.CompareAlways {
		dict["compare"] = encodeCompare(desc.Compare)
	}
	if desc.MaxAnisotropy > 1 {
		dict["maxAnisotropy"] = desc.MaxAnisotropy
	}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}
	js := d.dev.Call("createSampler", dict)
	return &sampler{js: js}, nil
}

// CreateShaderModule compiles a WGSL source module.
func (d *Device) CreateShaderModule(desc gpu.ShaderDesc) (gpu.ShaderModule, error) {
	if desc.SourceWGSL == "" {
		return nil, fmt.Errorf("jsgpu: %w: empty shader source", gpu.ErrInvalidDesc)
	}
	dict := map[string]any{"code": desc.SourceWGSL}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}
	js := d.dev.Call("createShaderModule", dict)
	return &shaderModule{js: js}, nil
}

// CreateRenderPipeline compiles a render pipeline. Only AutoLayout is
// supported in R1; explicit pipeline layouts land in R2 alongside textures.
func (d *Device) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	if desc.Vertex.Module == nil {
		return nil, fmt.Errorf("jsgpu: %w: nil vertex shader module", gpu.ErrInvalidDesc)
	}
	if desc.Fragment.Module == nil {
		return nil, fmt.Errorf("jsgpu: %w: nil fragment shader module", gpu.ErrInvalidDesc)
	}
	if !desc.AutoLayout {
		return nil, fmt.Errorf("jsgpu: %w: only AutoLayout pipelines are supported in R1", gpu.ErrUnsupported)
	}

	dict := map[string]any{
		"layout": "auto",
		"vertex": map[string]any{
			"module":     desc.Vertex.Module.(*shaderModule).js,
			"entryPoint": desc.Vertex.EntryPoint,
			"buffers":    encodeVertexBuffers(desc.Vertex.Buffers),
		},
		"fragment": map[string]any{
			"module":     desc.Fragment.Module.(*shaderModule).js,
			"entryPoint": desc.Fragment.EntryPoint,
			"targets":    encodeColorTargets(desc.Fragment.Targets),
		},
		"primitive": encodePrimitive(desc.Primitive),
	}
	if desc.DepthStencil != nil {
		dict["depthStencil"] = encodeDepthStencil(*desc.DepthStencil)
	}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}

	js := d.dev.Call("createRenderPipeline", dict)
	return &renderPipeline{js: js}, nil
}

// CreateComputePipeline compiles a compute pipeline.
func (d *Device) CreateComputePipeline(desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	if desc.Module == nil {
		return nil, fmt.Errorf("jsgpu: %w: nil compute shader module", gpu.ErrInvalidDesc)
	}
	if !desc.AutoLayout {
		return nil, fmt.Errorf("jsgpu: %w: only AutoLayout compute pipelines in R3", gpu.ErrUnsupported)
	}
	dict := map[string]any{
		"layout": "auto",
		"compute": map[string]any{
			"module":     desc.Module.(*shaderModule).js,
			"entryPoint": desc.EntryPoint,
		},
	}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}
	js := d.dev.Call("createComputePipeline", dict)
	return &computePipeline{js: js}, nil
}

// CreateBindGroup creates a bind group. Layout must come from a pipeline's
// GetBindGroupLayout for AutoLayout pipelines.
func (d *Device) CreateBindGroup(desc gpu.BindGroupDesc) (gpu.BindGroup, error) {
	layout, ok := desc.Layout.(*bindGroupLayout)
	if !ok || layout == nil {
		return nil, fmt.Errorf("jsgpu: %w: nil bind-group layout", gpu.ErrInvalidDesc)
	}
	entries := make([]any, 0, len(desc.Entries))
	for _, e := range desc.Entries {
		var res any
		switch {
		case e.Buffer != nil:
			b := e.Buffer.(*buffer)
			r := map[string]any{"buffer": b.js}
			if e.Offset > 0 {
				r["offset"] = e.Offset
			}
			if e.Size > 0 {
				r["size"] = e.Size
			}
			res = r
		case e.TextureView != nil:
			tv := e.TextureView.(*textureView)
			res = tv.js
		case e.Sampler != nil:
			s := e.Sampler.(*sampler)
			res = s.js
		default:
			return nil, fmt.Errorf("jsgpu: %w: bind-group entry %d has no resource",
				gpu.ErrInvalidDesc, e.Binding)
		}
		entries = append(entries, map[string]any{
			"binding":  e.Binding,
			"resource": res,
		})
	}
	dict := map[string]any{
		"layout":  layout.js,
		"entries": entries,
	}
	if desc.Label != "" {
		dict["label"] = desc.Label
	}
	js := d.dev.Call("createBindGroup", dict)
	return &bindGroup{js: js}, nil
}

// CreateCommandEncoder returns a fresh command encoder.
func (d *Device) CreateCommandEncoder() gpu.CommandEncoder {
	return &commandEncoder{js: d.dev.Call("createCommandEncoder")}
}

// AcquireSurfaceView returns a texture view for the current swap-chain image.
func (d *Device) AcquireSurfaceView(s gpu.Surface) (gpu.TextureView, error) {
	sf, ok := s.(*surface)
	if !ok || sf == nil {
		return nil, fmt.Errorf("jsgpu: %w: expected *surface", gpu.ErrInvalidDesc)
	}
	tex := sf.ctx.Call("getCurrentTexture")
	if tex.IsNull() || tex.IsUndefined() {
		return nil, errors.New("jsgpu: getCurrentTexture returned null")
	}
	return &textureView{js: tex.Call("createView")}, nil
}

// OnLost subscribes to the WebGPU GPUDevice.lost promise. The callback is
// invoked exactly once per device, in a goroutine, with the reason
// ("destroyed" / "unknown") and the human-readable message reported by the
// browser. Register BEFORE doing heavy work; a device can be lost at any
// time on some platforms (Safari under memory pressure, driver resets).
func (d *Device) OnLost(cb func(reason, message string)) {
	if d.dev.IsUndefined() || cb == nil {
		return
	}
	lostPromise := d.dev.Get("lost")
	if lostPromise.IsUndefined() {
		return
	}
	go func() {
		v, err := jsutil.AwaitPromise(lostPromise)
		if err != nil {
			cb("", err.Error())
			return
		}
		reason := ""
		message := ""
		if r := v.Get("reason"); r.Type() == js.TypeString {
			reason = r.String()
		}
		if m := v.Get("message"); m.Type() == js.TypeString {
			message = m.String()
		}
		cb(reason, message)
	}()
}

// Destroy releases the device. Resources created through it become invalid.
func (d *Device) Destroy() {
	if !d.dev.IsUndefined() {
		d.dev.Call("destroy")
	}
}
