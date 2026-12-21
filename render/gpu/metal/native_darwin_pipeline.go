//go:build darwin && !ios && (amd64 || arm64)

package metal

import (
	"fmt"
	"runtime"
	"sync"
	"unsafe"

	"m31labs.dev/gosx/render/gpu"
)

// Small C-compatible value types used by Metal's APIs. NSInvocation below
// marshals them according to the runtime method signature on both Darwin ABIs.
type metalOrigin struct{ X, Y, Z uintptr }
type metalSize struct{ Width, Height, Depth uintptr }
type metalRegion struct {
	Origin metalOrigin
	Size   metalSize
}
type metalRange struct{ Location, Length uintptr }
type metalColor struct{ Red, Green, Blue, Alpha float64 }

type metalArgument struct{ data unsafe.Pointer }

func metalValue[T any](v *T) metalArgument { return metalArgument{data: unsafe.Pointer(v)} }

// metalInvoke is the slow path for Objective-C calls which carry aggregate
// values or more than four explicit arguments. The selector's runtime method
// signature lets NSInvocation perform the platform ABI details (notably MTLSize
// and MTLRegion) without cgo or generated Objective-C stubs.
func metalInvoke(object, selector uintptr, args ...metalArgument) uintptr {
	if object == 0 || selector == 0 {
		return 0
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	foundation := metalOpenLibrary("/System/Library/Frameworks/Foundation.framework/Foundation")
	if foundation == 0 {
		return 0
	}
	defer metalCloseLibrary(foundation)
	getClass := metalRuntimeSymbol("objc_getClass")
	if getClass == 0 {
		return 0
	}
	className := metalCString("NSInvocation")
	class, _, _ := syscall_syscall(getClass, uintptr(unsafe.Pointer(&className[0])), 0, 0)
	runtime.KeepAlive(className)
	if class == 0 {
		return 0
	}
	signature := metalSend1(object, metalSelector("methodSignatureForSelector:"), selector)
	if signature == 0 {
		return 0
	}
	invocation := metalSend1(class, metalSelector("invocationWithMethodSignature:"), signature)
	if invocation == 0 {
		return 0
	}
	metalSend1(invocation, metalSelector("setTarget:"), object)
	metalSend1(invocation, metalSelector("setSelector:"), selector)
	for i := range args {
		if args[i].data == nil {
			return 0
		}
		metalSend2(invocation, metalSelector("setArgument:atIndex:"), uintptr(args[i].data), uintptr(i+2))
	}
	metalSend0(invocation, metalSelector("invoke"))
	var result uintptr
	metalSend1(invocation, metalSelector("getReturnValue:"), uintptr(unsafe.Pointer(&result)))
	runtime.KeepAlive(args)
	runtime.KeepAlive(&result)
	return result
}

func metalValueArg(v uintptr) metalArgument { return metalValue(&v) }
func metalCallObject(object uintptr, selector string, args ...uintptr) uintptr {
	sel := metalSelector(selector)
	switch len(args) {
	case 0:
		return metalSend0(object, sel)
	case 1:
		return metalSend1(object, sel, args[0])
	case 2:
		return metalSend2(object, sel, args[0], args[1])
	case 3:
		return metalSend3(object, sel, args[0], args[1], args[2])
	case 4:
		return metalSend4(object, sel, args[0], args[1], args[2], args[3])
	default:
		values := make([]uintptr, len(args))
		callArgs := make([]metalArgument, len(args))
		for i, arg := range args {
			values[i] = arg
			callArgs[i] = metalValue(&values[i])
		}
		result := metalInvoke(object, sel, callArgs...)
		runtime.KeepAlive(values)
		return result
	}
}

func metalClass(name string) uintptr {
	getClass := metalRuntimeSymbol("objc_getClass")
	if getClass == 0 {
		return 0
	}
	bytes := metalCString(name)
	class, _, _ := syscall_syscall(getClass, uintptr(unsafe.Pointer(&bytes[0])), 0, 0)
	runtime.KeepAlive(bytes)
	return class
}

func metalNewObject(className string) uintptr {
	class := metalClass(className)
	if class == 0 {
		return 0
	}
	object := metalSend0(class, metalSelector("alloc"))
	if object == 0 {
		return 0
	}
	return metalSend0(object, metalSelector("init"))
}

func metalSet(object uintptr, setter string, value uintptr) {
	metalSend1(object, metalSelector(setter), value)
}
func metalSetString(object uintptr, setter, value string) {
	if value == "" {
		return
	}
	str := metalNSString(value)
	if str != 0 {
		metalSet(object, setter, str)
	}
}

func openMetalResource(what string) (uintptr, error) {
	handle := metalOpenLibrary(metalFrameworkPath)
	if handle == 0 {
		return 0, metalUnavailable("Metal.framework could not be retained for the " + what)
	}
	return handle, nil
}

// Texture resources and lightweight views.
type nativeTexture struct {
	mu        sync.Mutex
	object    uintptr
	framework uintptr
	width     int
	height    int
	depth     int
	mips      int
	format    gpu.TextureFormat
	usage     gpu.TextureUsage
	metalType uint64
}

type nativeTextureView struct {
	mu        sync.Mutex
	object    uintptr
	framework uintptr
	drawable  uintptr
	width     int
	height    int
	format    gpu.TextureFormat
}

func (t *nativeTexture) Width() int {
	if t == nil {
		return 0
	}
	return t.width
}
func (t *nativeTexture) Height() int {
	if t == nil {
		return 0
	}
	return t.height
}
func (t *nativeTexture) Format() gpu.TextureFormat {
	if t == nil {
		return gpu.FormatUndefined
	}
	return t.format
}
func (t *nativeTexture) CreateView() gpu.TextureView { return t.CreateViewDesc(gpu.TextureViewDesc{}) }
func (t *nativeTexture) CreateLayerView(layer int) gpu.TextureView {
	if t == nil {
		return nil
	}
	if t.depth == 1 {
		return t.CreateViewDesc(gpu.TextureViewDesc{})
	}
	return t.CreateViewDesc(gpu.TextureViewDesc{BaseArrayLayer: layer, ArrayLayerCount: 1})
}
func (t *nativeTexture) CreateViewDesc(desc gpu.TextureViewDesc) gpu.TextureView {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.object == 0 {
		return nil
	}
	format := desc.Format
	if format == gpu.FormatUndefined {
		format = t.format
	}
	pixel, ok := ToMetalPixelFormat(format)
	if !ok || desc.BaseMipLevel < 0 || desc.BaseArrayLayer < 0 {
		return nil
	}
	mipCount := desc.MipLevelCount
	if mipCount == 0 {
		mipCount = t.mips - desc.BaseMipLevel
	}
	layerCount := desc.ArrayLayerCount
	if layerCount == 0 {
		layerCount = t.depth - desc.BaseArrayLayer
	}
	if mipCount <= 0 || layerCount <= 0 || desc.BaseMipLevel+mipCount > t.mips || desc.BaseArrayLayer+layerCount > t.depth {
		return nil
	}
	typ := t.metalType
	switch desc.Dimension {
	case gpu.TextureViewDimensionUndefined:
	case gpu.TextureViewDimension2D:
		typ = 2
	case gpu.TextureViewDimension2DArray:
		typ = 3
	case gpu.TextureViewDimensionCube:
		typ = 5
	case gpu.TextureViewDimensionCubeArray:
		typ = 6
	case gpu.TextureViewDimension3D:
		typ = 7
	default:
		return nil
	}
	levels := metalRange{Location: uintptr(desc.BaseMipLevel), Length: uintptr(mipCount)}
	slices := metalRange{Location: uintptr(desc.BaseArrayLayer), Length: uintptr(layerCount)}
	view := metalInvoke(t.object, metalSelector("newTextureViewWithPixelFormat:textureType:levels:slices:"), metalValueArg(uintptr(pixel)), metalValueArg(uintptr(typ)), metalValue(&levels), metalValue(&slices))
	if view == 0 {
		return nil
	}
	framework, err := openMetalResource("texture view")
	if err != nil {
		metalRelease(view)
		return nil
	}
	viewWrapper := &nativeTextureView{object: view, framework: framework, width: t.width, height: t.height, format: format}
	runtime.SetFinalizer(viewWrapper, (*nativeTextureView).Destroy)
	return viewWrapper
}
func (t *nativeTexture) Destroy() {
	if t == nil {
		return
	}
	t.mu.Lock()
	object, framework := t.object, t.framework
	t.object, t.framework = 0, 0
	t.mu.Unlock()
	metalRelease(object)
	metalCloseLibrary(framework)
}
func (v *nativeTextureView) Destroy() {
	if v == nil {
		return
	}
	runtime.SetFinalizer(v, nil)
	v.mu.Lock()
	object, drawable, framework := v.object, v.drawable, v.framework
	v.object, v.drawable, v.framework = 0, 0, 0
	v.mu.Unlock()
	metalRelease(object)
	metalRelease(drawable)
	metalCloseLibrary(framework)
}

func (d *nativeDevice) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	converted, err := ToMetalTextureDescriptor(desc)
	if err != nil {
		return nil, err
	}
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	framework, err := openMetalResource("texture")
	if err != nil {
		return nil, err
	}
	descObject := metalNewObject("MTLTextureDescriptor")
	if descObject == 0 {
		metalCloseLibrary(framework)
		return nil, metalUnavailable("could not allocate MTLTextureDescriptor")
	}
	metalSet(descObject, "setTextureType:", uintptr(converted.TextureType))
	metalSet(descObject, "setPixelFormat:", uintptr(converted.PixelFormat))
	metalSet(descObject, "setWidth:", uintptr(converted.Width))
	metalSet(descObject, "setHeight:", uintptr(converted.Height))
	metalSet(descObject, "setDepth:", uintptr(converted.DepthOrArrayLayers))
	metalSet(descObject, "setMipmapLevelCount:", uintptr(converted.MipLevels))
	metalSet(descObject, "setSampleCount:", uintptr(converted.SampleCount))
	metalSet(descObject, "setUsage:", uintptr(converted.Usage))
	// Multisample textures are private-only; ordinary textures use shared
	// storage so explicit host texture uploads remain supported.
	storageMode := uintptr(0)
	if converted.SampleCount > 1 {
		storageMode = 2
	}
	metalSet(descObject, "setStorageMode:", storageMode)
	metalSetString(descObject, "setLabel:", converted.Label)
	texture := metalSend1(d.device, metalSelector("newTextureWithDescriptor:"), descObject)
	metalRelease(descObject)
	if texture == 0 {
		metalCloseLibrary(framework)
		return nil, fmt.Errorf("metal: native texture allocation failed")
	}
	return &nativeTexture{object: texture, framework: framework, width: converted.Width, height: converted.Height, depth: converted.DepthOrArrayLayers, mips: converted.MipLevels, format: desc.Format, usage: desc.Usage, metalType: converted.TextureType}, nil
}

func metalTextureReplace(t *nativeTexture, mip, slice int, layer bool, data []byte, bytesPerRow, rowsPerImage, width, height int) {
	if t == nil || width <= 0 || height <= 0 || bytesPerRow <= 0 || len(data) == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.object == 0 || mip < 0 || mip >= t.mips || slice < 0 || slice >= t.depth {
		return
	}
	needed := bytesPerRow * height
	bytesPerImage := needed
	if rowsPerImage > 0 {
		needed = bytesPerRow * rowsPerImage
		bytesPerImage = needed
	}
	if needed > len(data) {
		return
	}
	region := metalRegion{Size: metalSize{Width: uintptr(width), Height: uintptr(height), Depth: 1}}
	if layer && t.metalType != MetalTextureType2D && t.metalType != MetalTextureType3D {
		args := []metalArgument{metalValue(&region), metalValueArg(uintptr(mip)), metalValueArg(uintptr(slice)), metalValueArg(uintptr(unsafe.Pointer(&data[0]))), metalValueArg(uintptr(bytesPerRow)), metalValueArg(uintptr(bytesPerImage))}
		metalInvoke(t.object, metalSelector("replaceRegion:mipmapLevel:slice:withBytes:bytesPerRow:bytesPerImage:"), args...)
	} else {
		if layer && t.metalType == MetalTextureType3D {
			region.Origin.Z = uintptr(slice)
		}
		metalInvoke(t.object, metalSelector("replaceRegion:mipmapLevel:withBytes:bytesPerRow:"), metalValue(&region), metalValueArg(uintptr(mip)), metalValueArg(uintptr(unsafe.Pointer(&data[0]))), metalValueArg(uintptr(bytesPerRow)))
	}
	runtime.KeepAlive(data)
}

// Sampler objects.
type nativeSampler struct {
	mu                sync.Mutex
	object, framework uintptr
}

func (s *nativeSampler) Destroy() {
	if s == nil {
		return
	}
	s.mu.Lock()
	object, framework := s.object, s.framework
	s.object, s.framework = 0, 0
	s.mu.Unlock()
	metalRelease(object)
	metalCloseLibrary(framework)
}
func metalSamplerFilter(f gpu.FilterMode) (uintptr, bool) {
	switch f {
	case gpu.FilterNearest:
		return 0, true
	case gpu.FilterLinear:
		return 1, true
	default:
		return 0, false
	}
}
func metalSamplerAddress(a gpu.AddressMode) (uintptr, bool) {
	switch a {
	case gpu.AddressClampToEdge:
		return 0, true
	case gpu.AddressMirrorRepeat:
		return 1, true
	case gpu.AddressRepeat:
		return 2, true
	default:
		return 0, false
	}
}
func metalCompare(c gpu.CompareFunc) (uintptr, bool) {
	switch c {
	case gpu.CompareAlways:
		return 7, true
	case gpu.CompareNever:
		return 0, true
	case gpu.CompareLess:
		return 1, true
	case gpu.CompareLessEqual:
		return 3, true
	case gpu.CompareEqual:
		return 2, true
	case gpu.CompareGreaterEqual:
		return 6, true
	case gpu.CompareGreater:
		return 4, true
	case gpu.CompareNotEqual:
		return 5, true
	default:
		return 0, false
	}
}
func (d *nativeDevice) CreateSampler(desc gpu.SamplerDesc) (gpu.Sampler, error) {
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	mag, ok := metalSamplerFilter(desc.MagFilter)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown magnification filter", gpu.ErrInvalidDesc)
	}
	min, ok := metalSamplerFilter(desc.MinFilter)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown minification filter", gpu.ErrInvalidDesc)
	}
	mip, ok := metalSamplerFilter(desc.MipmapFilter)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown mipmap filter", gpu.ErrInvalidDesc)
	}
	u, ok := metalSamplerAddress(desc.AddressU)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown U address mode", gpu.ErrInvalidDesc)
	}
	v, ok := metalSamplerAddress(desc.AddressV)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown V address mode", gpu.ErrInvalidDesc)
	}
	w, ok := metalSamplerAddress(desc.AddressW)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown W address mode", gpu.ErrInvalidDesc)
	}
	compare, ok := metalCompare(desc.Compare)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown compare function", gpu.ErrInvalidDesc)
	}
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	framework, err := openMetalResource("sampler")
	if err != nil {
		return nil, err
	}
	object := metalNewObject("MTLSamplerDescriptor")
	if object == 0 {
		metalCloseLibrary(framework)
		return nil, metalUnavailable("could not allocate MTLSamplerDescriptor")
	}
	metalSet(object, "setMinFilter:", min)
	metalSet(object, "setMagFilter:", mag)
	metalSet(object, "setMipFilter:", mip)
	metalSet(object, "setSAddressMode:", u)
	metalSet(object, "setTAddressMode:", v)
	metalSet(object, "setRAddressMode:", w)
	if desc.Compare != gpu.CompareAlways {
		metalSet(object, "setCompareFunction:", compare)
	}
	metalSetString(object, "setLabel:", desc.Label)
	sampler := metalSend1(d.device, metalSelector("newSamplerStateWithDescriptor:"), object)
	metalRelease(object)
	if sampler == 0 {
		metalCloseLibrary(framework)
		return nil, fmt.Errorf("metal: native sampler allocation failed")
	}
	return &nativeSampler{object: sampler, framework: framework}, nil
}

// Pipeline enum conversion follows the MTL enum values (the compare and blend
// operations intentionally mirror Metal's contiguous values).
func metalTopology(top gpu.PrimitiveTopology) (uintptr, bool) {
	switch top {
	case gpu.TopologyPointList:
		return 0, true
	case gpu.TopologyLineList:
		return 1, true
	case gpu.TopologyLineStrip:
		return 2, true
	case gpu.TopologyTriangleList:
		return 3, true
	case gpu.TopologyTriangleStrip:
		return 4, true
	default:
		return 0, false
	}
}
func metalInputTopology(top gpu.PrimitiveTopology) (uintptr, bool) {
	switch top {
	case gpu.TopologyPointList:
		return 1, true
	case gpu.TopologyLineList, gpu.TopologyLineStrip:
		return 2, true
	case gpu.TopologyTriangleList, gpu.TopologyTriangleStrip:
		return 3, true
	default:
		return 0, false
	}
}
func metalVertexFormat(f gpu.VertexFormat) (uintptr, bool) {
	switch f {
	case gpu.VertexFormatFloat32:
		return 29, true
	case gpu.VertexFormatFloat32x2:
		return 30, true
	case gpu.VertexFormatFloat32x3:
		return 31, true
	case gpu.VertexFormatFloat32x4:
		return 32, true
	case gpu.VertexFormatUint32:
		return 37, true
	case gpu.VertexFormatUint32x2:
		return 38, true
	case gpu.VertexFormatUint32x3:
		return 39, true
	case gpu.VertexFormatUint32x4:
		return 40, true
	case gpu.VertexFormatUint8x4Unorm:
		return 9, true
	default:
		return 0, false
	}
}
func metalBlendFactor(f gpu.BlendFactor) (uintptr, bool) {
	switch f {
	case gpu.BlendZero:
		return 0, true
	case gpu.BlendOne:
		return 1, true
	case gpu.BlendSrcAlpha:
		return 4, true
	case gpu.BlendOneMinusSrcAlpha:
		return 5, true
	case gpu.BlendDstAlpha:
		return 8, true
	case gpu.BlendOneMinusDstAlpha:
		return 9, true
	default:
		return 0, false
	}
}
func metalBlendOperation(op gpu.BlendOp) (uintptr, bool) {
	if op < gpu.BlendOpAdd || op > gpu.BlendOpMax {
		return 0, false
	}
	return uintptr(op), true
}
func metalCullMode(mode gpu.CullMode) (uintptr, bool) {
	if mode < gpu.CullNone || mode > gpu.CullBack {
		return 0, false
	}
	return uintptr(mode), true
}
func metalCompareFunction(compare gpu.CompareFunc) (uintptr, bool) { return metalCompare(compare) }
func metalLoadAction(op gpu.LoadOp) (uintptr, bool) {
	switch op {
	case gpu.LoadOpLoad:
		return 1, true
	case gpu.LoadOpClear:
		return 2, true
	default:
		return 0, false
	}
}
func metalStoreAction(op gpu.StoreOp) (uintptr, bool) {
	switch op {
	case gpu.StoreOpStore:
		return 1, true
	case gpu.StoreOpDiscard:
		return 0, true
	default:
		return 0, false
	}
}

type nativeRenderPipeline struct {
	mu         sync.Mutex
	pipeline   uintptr
	depthState uintptr
	framework  uintptr
	primitive  gpu.PrimitiveTopology
	cull       gpu.CullMode
	front      gpu.FrontFace
}

func (p *nativeRenderPipeline) GetBindGroupLayout(int) gpu.BindGroupLayout { return nil }
func (p *nativeRenderPipeline) Destroy() {
	if p == nil {
		return
	}
	p.mu.Lock()
	pipeline, depth, framework := p.pipeline, p.depthState, p.framework
	p.pipeline, p.depthState, p.framework = 0, 0, 0
	p.mu.Unlock()
	metalRelease(pipeline)
	metalRelease(depth)
	metalCloseLibrary(framework)
}
func metalShaderFunction(module gpu.ShaderModule, entry string) (uintptr, error) {
	native, ok := module.(*nativeShaderModule)
	if !ok || native == nil {
		return 0, fmt.Errorf("metal: %w: pipeline requires a native shader module", gpu.ErrInvalidDesc)
	}
	if entry == "" {
		entry = "main0"
	}
	native.mu.Lock()
	defer native.mu.Unlock()
	if native.library == 0 {
		return 0, metalUnavailable("shader module has been destroyed")
	}
	name := metalNSString(entry)
	if name == 0 {
		return 0, metalUnavailable("Objective-C runtime could not create a function name")
	}
	function := metalSend1(native.library, metalSelector("newFunctionWithName:"), name)
	if function == 0 {
		return 0, fmt.Errorf("metal: shader library has no function %q", entry)
	}
	return function, nil
}
func metalConfigureVertexDescriptor(desc gpu.RenderPipelineDesc) (uintptr, error) {
	if len(desc.Vertex.Buffers) == 0 {
		return 0, nil
	}
	vertex := metalNewObject("MTLVertexDescriptor")
	if vertex == 0 {
		return 0, metalUnavailable("could not allocate MTLVertexDescriptor")
	}
	attributes := metalSend0(vertex, metalSelector("attributes"))
	layouts := metalSend0(vertex, metalSelector("layouts"))
	for slot, layout := range desc.Vertex.Buffers {
		if slot >= 31 || layout.ArrayStride < 0 {
			metalRelease(vertex)
			return 0, fmt.Errorf("metal: %w: invalid vertex buffer layout", gpu.ErrInvalidDesc)
		}
		layoutObject := metalSend1(layouts, metalSelector("objectAtIndexedSubscript:"), uintptr(slot))
		if layoutObject == 0 {
			metalRelease(vertex)
			return 0, metalUnavailable("could not configure vertex layout")
		}
		metalSet(layoutObject, "setStride:", uintptr(layout.ArrayStride))
		step := uintptr(1)
		if layout.StepMode == gpu.StepInstance {
			step = 2
		} else if layout.StepMode != gpu.StepVertex {
			metalRelease(vertex)
			return 0, fmt.Errorf("metal: %w: unknown vertex step mode", gpu.ErrInvalidDesc)
		}
		metalSet(layoutObject, "setStepFunction:", step)
		metalSet(layoutObject, "setStepRate:", 1)
		for _, attribute := range layout.Attributes {
			if attribute.ShaderLocation < 0 || attribute.ShaderLocation >= 31 || attribute.Offset < 0 {
				metalRelease(vertex)
				return 0, fmt.Errorf("metal: %w: invalid vertex attribute", gpu.ErrInvalidDesc)
			}
			format, ok := metalVertexFormat(attribute.Format)
			if !ok {
				metalRelease(vertex)
				return 0, fmt.Errorf("metal: %w: unsupported vertex format %d", gpu.ErrInvalidDesc, attribute.Format)
			}
			attr := metalSend1(attributes, metalSelector("objectAtIndexedSubscript:"), uintptr(attribute.ShaderLocation))
			if attr == 0 {
				metalRelease(vertex)
				return 0, metalUnavailable("could not configure vertex attribute")
			}
			metalSet(attr, "setFormat:", format)
			metalSet(attr, "setOffset:", uintptr(attribute.Offset))
			metalSet(attr, "setBufferIndex:", uintptr(slot))
		}
	}
	return vertex, nil
}
func metalConfigureBlend(target uintptr, blend *gpu.BlendState) error {
	if blend == nil {
		metalSet(target, "setBlendingEnabled:", 0)
		return nil
	}
	values := []struct {
		setter string
		value  uintptr
		valid  bool
	}{}
	for _, pair := range []struct {
		setter string
		factor gpu.BlendFactor
	}{{"setSourceRGBBlendFactor:", blend.Color.SrcFactor}, {"setDestinationRGBBlendFactor:", blend.Color.DstFactor}, {"setSourceAlphaBlendFactor:", blend.Alpha.SrcFactor}, {"setDestinationAlphaBlendFactor:", blend.Alpha.DstFactor}} {
		v, ok := metalBlendFactor(pair.factor)
		values = append(values, struct {
			setter string
			value  uintptr
			valid  bool
		}{pair.setter, v, ok})
	}
	for _, pair := range []struct {
		setter string
		op     gpu.BlendOp
	}{{"setRgbBlendOperation:", blend.Color.Operation}, {"setAlphaBlendOperation:", blend.Alpha.Operation}} {
		v, ok := metalBlendOperation(pair.op)
		values = append(values, struct {
			setter string
			value  uintptr
			valid  bool
		}{pair.setter, v, ok})
	}
	for _, pair := range values {
		if !pair.valid {
			return fmt.Errorf("metal: %w: invalid blend state", gpu.ErrInvalidDesc)
		}
		metalSet(target, pair.setter, pair.value)
	}
	metalSet(target, "setBlendingEnabled:", 1)
	return nil
}
func (d *nativeDevice) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	primitive, ok := metalTopology(desc.Primitive.Topology)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown primitive topology", gpu.ErrInvalidDesc)
	}
	inputTopology, _ := metalInputTopology(desc.Primitive.Topology)
	cull, ok := metalCullMode(desc.Primitive.CullMode)
	if !ok {
		return nil, fmt.Errorf("metal: %w: unknown cull mode", gpu.ErrInvalidDesc)
	}
	if desc.Primitive.FrontFace != gpu.FrontFaceCCW && desc.Primitive.FrontFace != gpu.FrontFaceCW {
		return nil, fmt.Errorf("metal: %w: unknown front face", gpu.ErrInvalidDesc)
	}
	vertexFunction, err := metalShaderFunction(desc.Vertex.Module, desc.Vertex.EntryPoint)
	if err != nil {
		return nil, err
	}
	defer metalRelease(vertexFunction)
	var fragmentFunction uintptr
	if desc.Fragment.Module != nil {
		fragmentFunction, err = metalShaderFunction(desc.Fragment.Module, desc.Fragment.EntryPoint)
		if err != nil {
			return nil, err
		}
		defer metalRelease(fragmentFunction)
	}
	vertexDescriptor, err := metalConfigureVertexDescriptor(desc)
	if err != nil {
		return nil, err
	}
	if vertexDescriptor != 0 {
		defer metalRelease(vertexDescriptor)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	framework, err := openMetalResource("render pipeline")
	if err != nil {
		return nil, err
	}
	pipelineDescriptor := metalNewObject("MTLRenderPipelineDescriptor")
	if pipelineDescriptor == 0 {
		metalCloseLibrary(framework)
		return nil, metalUnavailable("could not allocate MTLRenderPipelineDescriptor")
	}
	defer metalRelease(pipelineDescriptor)
	metalSet(pipelineDescriptor, "setVertexFunction:", vertexFunction)
	if fragmentFunction != 0 {
		metalSet(pipelineDescriptor, "setFragmentFunction:", fragmentFunction)
	}
	metalSet(pipelineDescriptor, "setInputPrimitiveTopology:", inputTopology)
	if vertexDescriptor != 0 {
		metalSet(pipelineDescriptor, "setVertexDescriptor:", vertexDescriptor)
	}
	metalSetString(pipelineDescriptor, "setLabel:", desc.Label)
	colors := metalSend0(pipelineDescriptor, metalSelector("colorAttachments"))
	for index, targetDesc := range desc.Fragment.Targets {
		if index >= 8 {
			metalCloseLibrary(framework)
			return nil, fmt.Errorf("metal: %w: too many color targets", gpu.ErrInvalidDesc)
		}
		pixel, supported := ToMetalPixelFormat(targetDesc.Format)
		if !supported {
			metalCloseLibrary(framework)
			return nil, fmt.Errorf("metal: %w: unsupported color target format", gpu.ErrInvalidDesc)
		}
		target := metalSend1(colors, metalSelector("objectAtIndexedSubscript:"), uintptr(index))
		if target == 0 {
			metalCloseLibrary(framework)
			return nil, metalUnavailable("could not configure color target")
		}
		metalSet(target, "setPixelFormat:", uintptr(pixel))
		metalSet(target, "setWriteMask:", uintptr(targetDesc.WriteMask))
		if err := metalConfigureBlend(target, targetDesc.Blend); err != nil {
			metalCloseLibrary(framework)
			return nil, err
		}
	}
	var depthState uintptr
	if desc.DepthStencil != nil {
		pixel, supported := ToMetalPixelFormat(desc.DepthStencil.Format)
		if !supported {
			metalCloseLibrary(framework)
			return nil, fmt.Errorf("metal: %w: unsupported depth format", gpu.ErrInvalidDesc)
		}
		compare, valid := metalCompareFunction(desc.DepthStencil.DepthCompare)
		if !valid {
			metalCloseLibrary(framework)
			return nil, fmt.Errorf("metal: %w: invalid depth compare", gpu.ErrInvalidDesc)
		}
		metalSet(pipelineDescriptor, "setDepthAttachmentPixelFormat:", uintptr(pixel))
		depthDesc := metalNewObject("MTLDepthStencilDescriptor")
		if depthDesc == 0 {
			metalCloseLibrary(framework)
			return nil, metalUnavailable("could not allocate MTLDepthStencilDescriptor")
		}
		metalSet(depthDesc, "setDepthCompareFunction:", compare)
		write := uintptr(0)
		if desc.DepthStencil.DepthWriteEnabled {
			write = 1
		}
		metalSet(depthDesc, "setDepthWriteEnabled:", write)
		depthState = metalSend1(d.device, metalSelector("newDepthStencilStateWithDescriptor:"), depthDesc)
		metalRelease(depthDesc)
		if depthState == 0 {
			metalCloseLibrary(framework)
			return nil, fmt.Errorf("metal: create depth-stencil state failed")
		}
	}
	var nativeError uintptr
	pipeline := metalSend2(d.device, metalSelector("newRenderPipelineStateWithDescriptor:error:"), pipelineDescriptor, uintptr(unsafe.Pointer(&nativeError)))
	runtime.KeepAlive(&nativeError)
	if pipeline == 0 {
		metalRelease(depthState)
		metalCloseLibrary(framework)
		message := metalObjectString(metalSend0(nativeError, metalSelector("localizedDescription")))
		if message == "" {
			message = "unknown Metal pipeline error"
		}
		return nil, fmt.Errorf("metal: create render pipeline: %s", message)
	}
	return &nativeRenderPipeline{pipeline: pipeline, depthState: depthState, framework: framework, primitive: desc.Primitive.Topology, cull: desc.Primitive.CullMode, front: desc.Primitive.FrontFace}, nil
}

// Bind groups own references to their Metal resources so their lifetime is
// independent of the source Go wrappers.
type nativeBindEntry struct {
	binding int
	kind    uint8
	object  uintptr
	offset  int
}
type nativeBindGroup struct {
	mu        sync.Mutex
	entries   []nativeBindEntry
	framework uintptr
}

func (b *nativeBindGroup) Destroy() {
	if b == nil {
		return
	}
	b.mu.Lock()
	entries, framework := b.entries, b.framework
	b.entries, b.framework = nil, 0
	b.mu.Unlock()
	for _, entry := range entries {
		metalRelease(entry.object)
	}
	metalCloseLibrary(framework)
}
func (d *nativeDevice) CreateBindGroup(desc gpu.BindGroupDesc) (gpu.BindGroup, error) {
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	framework, err := openMetalResource("bind group")
	if err != nil {
		return nil, err
	}
	entries := make([]nativeBindEntry, 0, len(desc.Entries))
	fail := func(err error) (gpu.BindGroup, error) {
		for _, e := range entries {
			metalRelease(e.object)
		}
		metalCloseLibrary(framework)
		return nil, err
	}
	seen := make(map[int]bool)
	for _, entry := range desc.Entries {
		if entry.Binding < 0 || seen[entry.Binding] {
			return fail(fmt.Errorf("metal: %w: invalid or duplicate binding", gpu.ErrInvalidDesc))
		}
		seen[entry.Binding] = true
		count := 0
		if entry.Buffer != nil {
			count++
		}
		if entry.TextureView != nil {
			count++
		}
		if entry.Sampler != nil {
			count++
		}
		if count != 1 {
			return fail(fmt.Errorf("metal: %w: each bind entry must contain one resource", gpu.ErrInvalidDesc))
		}
		var object uintptr
		var kind uint8
		offset := entry.Offset
		switch {
		case entry.Buffer != nil:
			native, ok := entry.Buffer.(*nativeBuffer)
			if !ok || native == nil {
				return fail(fmt.Errorf("metal: %w: buffer is not a native Metal buffer", gpu.ErrInvalidDesc))
			}
			native.mu.Lock()
			object = native.object
			if offset < 0 || offset > native.size || entry.Size < 0 || entry.Size > native.size-offset {
				object = 0
			}
			if object != 0 {
				metalRetain(object)
			}
			native.mu.Unlock()
			kind = 0
		case entry.TextureView != nil:
			view, ok := entry.TextureView.(*nativeTextureView)
			if !ok || view == nil {
				return fail(fmt.Errorf("metal: %w: texture view is not native", gpu.ErrInvalidDesc))
			}
			view.mu.Lock()
			object = view.object
			if object != 0 {
				metalRetain(object)
			}
			view.mu.Unlock()
			kind = 1
		case entry.Sampler != nil:
			sampler, ok := entry.Sampler.(*nativeSampler)
			if !ok || sampler == nil {
				return fail(fmt.Errorf("metal: %w: sampler is not native", gpu.ErrInvalidDesc))
			}
			sampler.mu.Lock()
			object = sampler.object
			if object != 0 {
				metalRetain(object)
			}
			sampler.mu.Unlock()
			kind = 2
		}
		if object == 0 {
			return fail(metalUnavailable("a bound Metal resource has been destroyed"))
		}
		entries = append(entries, nativeBindEntry{binding: entry.Binding, kind: kind, object: object, offset: offset})
	}
	return &nativeBindGroup{entries: entries, framework: framework}, nil
}

// CAMetalLayerSurface wraps a CAMetalLayer owned by a host/windowing layer.
// The caller retains responsibility for configuring its device and size.
type CAMetalLayerSurface struct {
	mu    sync.Mutex
	layer uintptr
}

func NewCAMetalLayerSurface(layer uintptr) gpu.Surface {
	if layer == 0 {
		return (*CAMetalLayerSurface)(nil)
	}
	return &CAMetalLayerSurface{layer: metalRetain(layer)}
}
func (s *CAMetalLayerSurface) Destroy() {
	if s == nil {
		return
	}
	s.mu.Lock()
	layer := s.layer
	s.layer = 0
	s.mu.Unlock()
	metalRelease(layer)
}
func surfaceLayer(surface gpu.Surface) uintptr {
	switch value := surface.(type) {
	case *CAMetalLayerSurface:
		if value == nil {
			return 0
		}
		value.mu.Lock()
		defer value.mu.Unlock()
		return value.layer
	case interface{ MetalLayer() uintptr }:
		return value.MetalLayer()
	case uintptr:
		return value
	default:
		return 0
	}
}
func (d *nativeDevice) AcquireSurfaceView(surface gpu.Surface) (gpu.TextureView, error) {
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	d.mu.Lock()
	live := d.device != 0
	d.mu.Unlock()
	if !live {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	layer := surfaceLayer(surface)
	if layer == 0 {
		return nil, fmt.Errorf("metal: %w: surface must provide a CAMetalLayer", gpu.ErrInvalidDesc)
	}
	drawable := metalSend0(layer, metalSelector("nextDrawable"))
	if drawable == 0 {
		return nil, metalUnavailable("CAMetalLayer has no drawable available")
	}
	texture := metalSend0(drawable, metalSelector("texture"))
	if texture == 0 {
		return nil, metalUnavailable("CAMetalDrawable has no texture")
	}
	framework, err := openMetalResource("surface drawable")
	if err != nil {
		return nil, err
	}
	metalRetain(drawable)
	metalRetain(texture)
	width := int(metalSend0(texture, metalSelector("width")))
	height := int(metalSend0(texture, metalSelector("height")))
	view := &nativeTextureView{object: texture, drawable: drawable, framework: framework, width: width, height: height, format: gpu.FormatBGRA8Unorm}
	runtime.SetFinalizer(view, (*nativeTextureView).Destroy)
	return view, nil
}

// Command recording wrappers.
type nativeCommandEncoder struct {
	mu            sync.Mutex
	device        *nativeDevice
	commandBuffer uintptr
	framework     uintptr
	active        []interface{ End() }
	finished      bool
	drawables     []uintptr
}
type nativeCommandBuffer struct {
	mu        sync.Mutex
	object    uintptr
	framework uintptr
	drawables []uintptr
}
type nativeRenderPass struct {
	mu          sync.Mutex
	encoder     uintptr
	command     *nativeCommandEncoder
	drawables   []uintptr
	ended       bool
	pipeline    *nativeRenderPipeline
	indexBuffer uintptr
	indexFormat uintptr
}
type nativeComputePass struct {
	mu      sync.Mutex
	encoder uintptr
	ended   bool
}

func (d *nativeDevice) CreateCommandEncoder() gpu.CommandEncoder {
	if d == nil {
		return nil
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 || d.queue == nil {
		return nil
	}
	d.queue.mu.Lock()
	queue := d.queue.commandQueue
	d.queue.mu.Unlock()
	if queue == 0 {
		return nil
	}
	command := metalSend0(queue, metalSelector("commandBuffer"))
	if command == 0 {
		return nil
	}
	metalRetain(command)
	framework, err := openMetalResource("command buffer")
	if err != nil {
		metalRelease(command)
		return nil
	}
	return &nativeCommandEncoder{device: d, commandBuffer: command, framework: framework}
}
func (c *nativeCommandEncoder) BeginRenderPass(desc gpu.RenderPassDesc) gpu.RenderPassEncoder {
	if c == nil || len(desc.ColorAttachments) == 0 && desc.DepthStencilAttachment == nil {
		return nil
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished || c.commandBuffer == 0 {
		return nil
	}
	passDesc := metalNewObject("MTLRenderPassDescriptor")
	if passDesc == 0 {
		return nil
	}
	defer metalRelease(passDesc)
	colors := metalSend0(passDesc, metalSelector("colorAttachments"))
	drawables := make([]uintptr, 0, len(desc.ColorAttachments))
	for i, attachment := range desc.ColorAttachments {
		view, ok := attachment.View.(*nativeTextureView)
		if !ok || view == nil {
			return nil
		}
		view.mu.Lock()
		texture, drawable := view.object, view.drawable
		if texture != 0 {
			metalRetain(texture)
		}
		if drawable != 0 {
			metalRetain(drawable)
		}
		view.mu.Unlock()
		if texture == 0 {
			return nil
		}
		detail := metalSend1(colors, metalSelector("objectAtIndexedSubscript:"), uintptr(i))
		if detail == 0 {
			metalRelease(texture)
			metalRelease(drawable)
			return nil
		}
		metalSet(detail, "setTexture:", texture)
		metalRelease(texture)
		load, ok := metalLoadAction(attachment.LoadOp)
		if !ok {
			metalRelease(drawable)
			return nil
		}
		store, ok := metalStoreAction(attachment.StoreOp)
		if !ok {
			metalRelease(drawable)
			return nil
		}
		metalSet(detail, "setLoadAction:", load)
		metalSet(detail, "setStoreAction:", store)
		if attachment.LoadOp == gpu.LoadOpClear {
			clear := metalColor{Red: attachment.ClearValue.R, Green: attachment.ClearValue.G, Blue: attachment.ClearValue.B, Alpha: attachment.ClearValue.A}
			metalInvoke(detail, metalSelector("setClearColor:"), metalValue(&clear))
		}
		if drawable != 0 {
			drawables = append(drawables, drawable)
		}
	}
	if depth := desc.DepthStencilAttachment; depth != nil {
		view, ok := depth.View.(*nativeTextureView)
		if !ok || view == nil {
			for _, d := range drawables {
				metalRelease(d)
			}
			return nil
		}
		view.mu.Lock()
		texture := view.object
		if texture != 0 {
			metalRetain(texture)
		}
		view.mu.Unlock()
		if texture == 0 {
			for _, d := range drawables {
				metalRelease(d)
			}
			return nil
		}
		attachment := metalSend0(passDesc, metalSelector("depthAttachment"))
		metalSet(attachment, "setTexture:", texture)
		metalRelease(texture)
		load, ok := metalLoadAction(depth.DepthLoadOp)
		if !ok {
			for _, d := range drawables {
				metalRelease(d)
			}
			return nil
		}
		store, ok := metalStoreAction(depth.DepthStoreOp)
		if !ok {
			for _, d := range drawables {
				metalRelease(d)
			}
			return nil
		}
		metalSet(attachment, "setLoadAction:", load)
		metalSet(attachment, "setStoreAction:", store)
		clearDepth := depth.DepthClearValue
		metalInvoke(attachment, metalSelector("setClearDepth:"), metalValue(&clearDepth))
	}
	metalSetString(passDesc, "setLabel:", desc.Label)
	encoder := metalSend1(c.commandBuffer, metalSelector("renderCommandEncoderWithDescriptor:"), passDesc)
	if encoder == 0 {
		for _, d := range drawables {
			metalRelease(d)
		}
		return nil
	}
	pass := &nativeRenderPass{encoder: encoder, command: c, drawables: drawables}
	c.active = append(c.active, pass)
	return pass
}
func (c *nativeCommandEncoder) BeginComputePass() gpu.ComputePassEncoder {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished || c.commandBuffer == 0 {
		return nil
	}
	encoder := metalSend0(c.commandBuffer, metalSelector("computeCommandEncoder"))
	if encoder == 0 {
		return nil
	}
	pass := &nativeComputePass{encoder: encoder}
	c.active = append(c.active, pass)
	return pass
}
func (c *nativeCommandEncoder) CopyTextureToBuffer(src gpu.TextureCopyInfo, dst gpu.BufferCopyInfo, width, height, depth int) {
	if c == nil || width <= 0 || height <= 0 || depth <= 0 || dst.Offset < 0 || dst.BytesPerRow <= 0 {
		return
	}
	source, ok := src.Texture.(*nativeTexture)
	if !ok || source == nil {
		return
	}
	buffer, ok := dst.Buffer.(*nativeBuffer)
	if !ok || buffer == nil {
		return
	}
	source.mu.Lock()
	texture := source.object
	if texture != 0 {
		metalRetain(texture)
	}
	source.mu.Unlock()
	if texture == 0 {
		return
	}
	defer metalRelease(texture)
	buffer.mu.Lock()
	nativeBufferObject := buffer.object
	if nativeBufferObject != 0 {
		metalRetain(nativeBufferObject)
	}
	buffer.mu.Unlock()
	if nativeBufferObject == 0 {
		return
	}
	defer metalRelease(nativeBufferObject)
	origin := metalOrigin{X: uintptr(src.Origin[0]), Y: uintptr(src.Origin[1]), Z: uintptr(src.Origin[2])}
	size := metalSize{Width: uintptr(width), Height: uintptr(height), Depth: uintptr(depth)}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished || c.commandBuffer == 0 {
		return
	}
	blit := metalSend0(c.commandBuffer, metalSelector("blitCommandEncoder"))
	if blit == 0 {
		return
	}
	metalInvoke(blit, metalSelector("copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toBuffer:destinationOffset:destinationBytesPerRow:destinationBytesPerImage:"), metalValueArg(texture), metalValueArg(uintptr(src.Origin[2])), metalValueArg(uintptr(src.MipLevel)), metalValue(&origin), metalValue(&size), metalValueArg(nativeBufferObject), metalValueArg(uintptr(dst.Offset)), metalValueArg(uintptr(dst.BytesPerRow)), metalValueArg(uintptr(dst.BytesPerRow*height)))
	metalSend0(blit, metalSelector("endEncoding"))
	metalRelease(blit)
}
func (c *nativeCommandEncoder) Finish() gpu.CommandBuffer {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	if c.finished || c.commandBuffer == 0 {
		c.mu.Unlock()
		return nil
	}
	passes := append([]interface{ End() }(nil), c.active...)
	c.active = nil
	c.mu.Unlock()
	for _, pass := range passes {
		pass.End()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished || c.commandBuffer == 0 {
		return nil
	}
	c.finished = true
	command := c.commandBuffer
	c.commandBuffer = 0
	framework := c.framework
	c.framework = 0
	result := &nativeCommandBuffer{object: command, framework: framework, drawables: c.drawables}
	runtime.SetFinalizer(result, (*nativeCommandBuffer).Destroy)
	return result
}
func (p *nativeRenderPass) End() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.ended {
		p.mu.Unlock()
		return
	}
	p.ended = true
	encoder, command, drawables, indexBuffer := p.encoder, p.command, p.drawables, p.indexBuffer
	p.encoder, p.drawables, p.indexBuffer = 0, nil, 0
	p.mu.Unlock()
	if encoder != 0 {
		metalSend0(encoder, metalSelector("endEncoding"))
		metalRelease(encoder)
	}
	metalRelease(indexBuffer)
	if command != nil {
		command.mu.Lock()
		if !command.finished {
			command.drawables = append(command.drawables, drawables...)
		} else {
			for _, d := range drawables {
				metalRelease(d)
			}
		}
		command.mu.Unlock()
	}
}
func (p *nativeComputePass) End() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.ended {
		p.mu.Unlock()
		return
	}
	p.ended = true
	encoder := p.encoder
	p.encoder = 0
	p.mu.Unlock()
	if encoder != 0 {
		metalSend0(encoder, metalSelector("endEncoding"))
		metalRelease(encoder)
	}
}
func (b *nativeCommandBuffer) Destroy() {
	if b == nil {
		return
	}
	runtime.SetFinalizer(b, nil)
	b.mu.Lock()
	object, framework, drawables := b.object, b.framework, b.drawables
	b.object, b.framework, b.drawables = 0, 0, nil
	b.mu.Unlock()
	metalRelease(object)
	for _, drawable := range drawables {
		metalRelease(drawable)
	}
	metalCloseLibrary(framework)
}
func (q *nativeQueue) Submit(buffers ...gpu.CommandBuffer) {
	if q == nil {
		return
	}
	q.mu.Lock()
	queue := q.commandQueue
	q.mu.Unlock()
	if queue == 0 {
		return
	}
	for _, value := range buffers {
		command, ok := value.(*nativeCommandBuffer)
		if !ok || command == nil {
			continue
		}
		command.mu.Lock()
		object, drawables, framework := command.object, command.drawables, command.framework
		if object == 0 {
			command.mu.Unlock()
			continue
		}
		command.object, command.drawables, command.framework = 0, nil, 0
		command.mu.Unlock()
		runtime.SetFinalizer(command, nil)
		for _, drawable := range drawables {
			metalSend1(object, metalSelector("presentDrawable:"), drawable)
			metalRelease(drawable)
		}
		metalSend0(object, metalSelector("commit"))
		metalRelease(object)
		metalCloseLibrary(framework)
	}
}
func (q *nativeQueue) WriteTexture(texture gpu.Texture, data []byte, bytesPerRow, width, height int) {
	if native, ok := texture.(*nativeTexture); ok {
		metalTextureReplace(native, 0, 0, false, data, bytesPerRow, height, width, height)
	}
}
func (q *nativeQueue) WriteTextureLevel(texture gpu.Texture, mipLevel int, data []byte, bytesPerRow, width, height int) {
	if native, ok := texture.(*nativeTexture); ok {
		metalTextureReplace(native, mipLevel, 0, false, data, bytesPerRow, height, width, height)
	}
}
func (q *nativeQueue) WriteTextureLevelLayer(texture gpu.Texture, mipLevel, layer int, data []byte, bytesPerRow, rowsPerImage, width, height int) {
	if native, ok := texture.(*nativeTexture); ok {
		metalTextureReplace(native, mipLevel, layer, true, data, bytesPerRow, rowsPerImage, width, height)
	}
}
func metalSetBuffer(encoder uintptr, selector string, value gpu.Buffer, offset, index int) {
	buffer, ok := value.(*nativeBuffer)
	if !ok || buffer == nil || offset < 0 {
		return
	}
	buffer.mu.Lock()
	object := buffer.object
	if object != 0 {
		metalRetain(object)
	}
	buffer.mu.Unlock()
	if object == 0 {
		return
	}
	metalCallObject(encoder, selector, object, uintptr(offset), uintptr(index))
	metalRelease(object)
}
func metalApplyBindGroup(encoder uintptr, group gpu.BindGroup, stages []string) {
	bind, ok := group.(*nativeBindGroup)
	if !ok || bind == nil {
		return
	}
	bind.mu.Lock()
	defer bind.mu.Unlock()
	for _, entry := range bind.entries {
		for _, stage := range stages {
			switch entry.kind {
			case 0:
				metalCallObject(encoder, "set"+stage+"Buffer:offset:atIndex:", entry.object, uintptr(entry.offset), uintptr(entry.binding))
			case 1:
				metalCallObject(encoder, "set"+stage+"Texture:atIndex:", entry.object, uintptr(entry.binding))
			case 2:
				metalCallObject(encoder, "set"+stage+"SamplerState:atIndex:", entry.object, uintptr(entry.binding))
			}
		}
	}
}
func (p *nativeRenderPass) SetPipeline(value gpu.RenderPipeline) {
	if p == nil {
		return
	}
	pipeline, ok := value.(*nativeRenderPipeline)
	if !ok || pipeline == nil {
		return
	}
	pipeline.mu.Lock()
	object, depth, cull, front := pipeline.pipeline, pipeline.depthState, pipeline.cull, pipeline.front
	if object != 0 {
		metalRetain(object)
	}
	if depth != 0 {
		metalRetain(depth)
	}
	pipeline.mu.Unlock()
	if object == 0 {
		return
	}
	p.mu.Lock()
	encoder := p.encoder
	p.pipeline = pipeline
	if encoder != 0 {
		metalSend1(encoder, metalSelector("setRenderPipelineState:"), object)
		metalSet(encoder, "setCullMode:", uintptr(cull))
		winding := uintptr(1)
		if front == gpu.FrontFaceCW {
			winding = 0
		}
		metalSet(encoder, "setFrontFacingWinding:", winding)
		if depth != 0 {
			metalSend1(encoder, metalSelector("setDepthStencilState:"), depth)
		}
	}
	p.mu.Unlock()
	metalRelease(object)
	metalRelease(depth)
}
func (p *nativeRenderPass) SetBindGroup(_ int, group gpu.BindGroup) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	metalApplyBindGroup(p.encoder, group, []string{"Vertex", "Fragment"})
}
func (p *nativeRenderPass) SetVertexBuffer(slot int, buffer gpu.Buffer) {
	if p == nil || slot < 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	metalSetBuffer(p.encoder, "setVertexBuffer:offset:atIndex:", buffer, 0, slot)
}
func (p *nativeRenderPass) SetIndexBuffer(buffer gpu.Buffer, format gpu.IndexFormat) {
	if p == nil {
		return
	}
	indexType := uintptr(0)
	if format == gpu.IndexFormatUint32 {
		indexType = 1
	} else if format != gpu.IndexFormatUint16 {
		return
	}
	if native, ok := buffer.(*nativeBuffer); ok && native != nil {
		native.mu.Lock()
		object := native.object
		if object != 0 {
			metalRetain(object)
		}
		native.mu.Unlock()
		if object == 0 {
			return
		}
		p.mu.Lock()
		old := p.indexBuffer
		p.indexBuffer, p.indexFormat = object, indexType
		p.mu.Unlock()
		metalRelease(old)
	}
}
func metalDrawPrimitive(top gpu.PrimitiveTopology) uintptr {
	value, _ := metalTopology(top)
	return value
}
func (p *nativeRenderPass) Draw(vertexCount, instanceCount, firstVertex, firstInstance int) {
	if p == nil || vertexCount < 0 || instanceCount < 0 || firstVertex < 0 || firstInstance < 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.encoder == 0 {
		return
	}
	topology := gpu.TopologyTriangleList
	if p.pipeline != nil {
		topology = p.pipeline.primitive
	}
	metalInvoke(p.encoder, metalSelector("drawPrimitives:vertexStart:vertexCount:instanceCount:baseInstance:"), metalValueArg(metalDrawPrimitive(topology)), metalValueArg(uintptr(firstVertex)), metalValueArg(uintptr(vertexCount)), metalValueArg(uintptr(instanceCount)), metalValueArg(uintptr(firstInstance)))
}
func (p *nativeRenderPass) DrawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance int) {
	if p == nil || indexCount < 0 || instanceCount < 0 || firstIndex < 0 || firstInstance < 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.encoder == 0 || p.indexBuffer == 0 {
		return
	}
	topology := gpu.TopologyTriangleList
	if p.pipeline != nil {
		topology = p.pipeline.primitive
	}
	metalInvoke(p.encoder, metalSelector("drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:baseVertex:baseInstance:"), metalValueArg(metalDrawPrimitive(topology)), metalValueArg(uintptr(indexCount)), metalValueArg(p.indexFormat), metalValueArg(p.indexBuffer), metalValueArg(uintptr(firstIndex)*func() uintptr {
		if p.indexFormat == 1 {
			return 4
		}
		return 2
	}()), metalValueArg(uintptr(instanceCount)), metalValueArg(uintptr(int64(baseVertex))), metalValueArg(uintptr(firstInstance)))
}
func (p *nativeRenderPass) DrawIndirect(buffer gpu.Buffer, offset int) {
	if p == nil || offset < 0 {
		return
	}
	native, ok := buffer.(*nativeBuffer)
	if !ok || native == nil {
		return
	}
	native.mu.Lock()
	object := native.object
	if object != 0 {
		metalRetain(object)
	}
	native.mu.Unlock()
	if object == 0 {
		return
	}
	p.mu.Lock()
	topology := gpu.TopologyTriangleList
	if p.pipeline != nil {
		topology = p.pipeline.primitive
	}
	metalCallObject(p.encoder, "drawPrimitives:indirectBuffer:indirectBufferOffset:", metalDrawPrimitive(topology), object, uintptr(offset))
	p.mu.Unlock()
	metalRelease(object)
}

// Index buffer fields live on the encoder because Metal's render encoder uses
// setVertexBuffer for the index resource as well as for vertex data.
func (p *nativeComputePass) SetPipeline(value gpu.ComputePipeline) {
	if p == nil {
		return
	}
	pipeline, ok := value.(*nativeComputePipeline)
	if !ok || pipeline == nil {
		return
	}
	pipeline.mu.Lock()
	object := pipeline.pipeline
	if object != 0 {
		metalRetain(object)
	}
	pipeline.mu.Unlock()
	p.mu.Lock()
	if p.encoder != 0 && object != 0 {
		metalSend1(p.encoder, metalSelector("setComputePipelineState:"), object)
	}
	p.mu.Unlock()
	metalRelease(object)
}
func (p *nativeComputePass) SetBindGroup(_ int, group gpu.BindGroup) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	metalApplyBindGroup(p.encoder, group, []string{"Compute"})
}
func (p *nativeComputePass) DispatchWorkgroups(x, y, z int) {
	if p == nil || x < 0 || y < 0 || z < 0 {
		return
	}
	size := metalSize{Width: uintptr(x), Height: uintptr(y), Depth: uintptr(z)}
	threads := metalSize{Width: 1, Height: 1, Depth: 1}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.encoder != 0 {
		metalInvoke(p.encoder, metalSelector("dispatchThreadgroups:threadsPerThreadgroup:"), metalValue(&size), metalValue(&threads))
	}
}
func (p *nativeComputePass) DispatchWorkgroupsIndirect(buffer gpu.Buffer, offset int) {
	if p == nil || offset < 0 {
		return
	}
	native, ok := buffer.(*nativeBuffer)
	if !ok || native == nil {
		return
	}
	native.mu.Lock()
	object := native.object
	if object != 0 {
		metalRetain(object)
	}
	native.mu.Unlock()
	if object == 0 {
		return
	}
	p.mu.Lock()
	if p.encoder != 0 {
		metalInvoke(p.encoder, metalSelector("dispatchThreadgroupsWithIndirectBuffer:indirectBufferOffset:threadsPerThreadgroup:"), metalValueArg(object), metalValueArg(uintptr(offset)), metalValue(&metalSize{Width: 1, Height: 1, Depth: 1}))
	}
	p.mu.Unlock()
	metalRelease(object)
}
func (p *nativeComputePass) End() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.ended {
		p.mu.Unlock()
		return
	}
	p.ended = true
	encoder := p.encoder
	p.encoder = 0
	p.mu.Unlock()
	if encoder != 0 {
		metalSend0(encoder, metalSelector("endEncoding"))
		metalRelease(encoder)
	}
}

var _ gpu.Texture = (*nativeTexture)(nil)
var _ gpu.Sampler = (*nativeSampler)(nil)
var _ gpu.RenderPipeline = (*nativeRenderPipeline)(nil)
var _ gpu.BindGroup = (*nativeBindGroup)(nil)
var _ gpu.CommandEncoder = (*nativeCommandEncoder)(nil)
var _ gpu.RenderPassEncoder = (*nativeRenderPass)(nil)
var _ gpu.ComputePassEncoder = (*nativeComputePass)(nil)
var _ gpu.CommandBuffer = (*nativeCommandBuffer)(nil)
