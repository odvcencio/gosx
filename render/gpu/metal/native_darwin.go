//go:build darwin && !ios && (amd64 || arm64)

package metal

import (
	"fmt"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"m31labs.dev/gosx/render/gpu"
)

const metalFrameworkPath = "/System/Library/Frameworks/Metal.framework/Metal"

const (
	metalFamilyApple7 = 1007
	metalFamilyApple8 = 1008
	metalFamilyApple9 = 1009
	metalFamilyMac2   = 2002
)

// NewDarwinNativeHost returns the built-in desktop Metal host. Metal.framework
// is opened lazily, so an absent framework or adapter is a normal unavailable
// result rather than a process launch failure.
func NewDarwinNativeHost() NativeHost { return darwinNativeHost{} }

type darwinNativeHost struct{}

func (darwinNativeHost) Probe() (Capabilities, error) {
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)

	handle, device, err := openMetalDevice()
	if err != nil {
		return Capabilities{}, err
	}
	caps, capErr := readMetalCapabilities(device)
	metalRelease(device)
	metalCloseLibrary(handle)
	return caps, capErr
}

func (darwinNativeHost) Open() (gpu.Device, Capabilities, error) {
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)

	handle, device, err := openMetalDevice()
	if err != nil {
		return nil, Capabilities{}, err
	}
	caps, err := readMetalCapabilities(device)
	if err != nil {
		metalRelease(device)
		metalCloseLibrary(handle)
		return nil, Capabilities{}, err
	}
	queue := metalSend0(device, metalSelector("newCommandQueue"))
	if queue == 0 {
		metalRelease(device)
		metalCloseLibrary(handle)
		return nil, Capabilities{}, metalUnavailable("Metal returned no command queue")
	}
	nativeQueue := &nativeQueue{commandQueue: queue}
	native := &nativeDevice{
		device: device, queue: nativeQueue, library: handle,
		maxBufferLength: caps.Limits["maxBufferLength"],
	}
	nativeQueue.device = native
	return native, caps, nil
}

func openMetalDevice() (uintptr, uintptr, error) {
	handle := metalOpenLibrary(metalFrameworkPath)
	if handle == 0 {
		return 0, 0, metalUnavailable("Metal.framework could not be loaded")
	}
	createDevice := metalLookupSymbol(handle, "MTLCreateSystemDefaultDevice")
	if createDevice == 0 {
		metalCloseLibrary(handle)
		return 0, 0, metalUnavailable("Metal has no system-device factory")
	}
	rawDevice, _, _ := syscall_syscall(createDevice, 0, 0, 0)
	if rawDevice == 0 {
		metalCloseLibrary(handle)
		return 0, 0, metalUnavailable("no system Metal device is available")
	}
	device := metalRetain(rawDevice)
	if device == 0 {
		metalCloseLibrary(handle)
		return 0, 0, metalUnavailable("the system Metal device could not be retained")
	}
	return handle, device, nil
}

func metalUnavailable(reason string) error {
	return fmt.Errorf("%w: %s", ErrUnavailable, reason)
}

// readMetalCapabilities reads device properties and probes texture formats by
// asking Metal to create a minimal native texture for each portable format.
func readMetalCapabilities(device uintptr) (Capabilities, error) {
	if device == 0 {
		return Capabilities{}, metalUnavailable("nil Metal device")
	}
	for _, requiredSelector := range []string{"hasUnifiedMemory", "maxBufferLength", "recommendedMaxWorkingSetSize"} {
		selector := metalSelector(requiredSelector)
		if metalSend1(device, metalSelector("respondsToSelector:"), selector)&0xff == 0 {
			return Capabilities{}, metalUnavailable("Metal device does not expose " + requiredSelector)
		}
	}
	nameObject := metalSend0(device, metalSelector("name"))
	name := metalObjectString(nameObject)
	if name == "" {
		return Capabilities{}, metalUnavailable("Metal device did not report a name")
	}
	maxBufferLength := uint64(metalSend0(device, metalSelector("maxBufferLength")))
	workingSet := uint64(metalSend0(device, metalSelector("recommendedMaxWorkingSetSize")))
	if maxBufferLength == 0 {
		return Capabilities{}, metalUnavailable("Metal device reported no buffer capacity")
	}
	unified := metalSend0(device, metalSelector("hasUnifiedMemory"))&0xff != 0

	familySelector := metalSelector("supportsFamily:")
	if metalSend1(device, metalSelector("respondsToSelector:"), familySelector)&0xff == 0 {
		return Capabilities{}, metalUnavailable("Metal device does not expose supportsFamily:")
	}
	families := map[uint64]bool{
		metalFamilyApple7: metalSend1(device, familySelector, metalFamilyApple7)&0xff != 0,
		metalFamilyApple8: metalSend1(device, familySelector, metalFamilyApple8)&0xff != 0,
		metalFamilyApple9: metalSend1(device, familySelector, metalFamilyApple9)&0xff != 0,
		metalFamilyMac2:   metalSend1(device, familySelector, metalFamilyMac2)&0xff != 0,
	}
	formats, err := probeMetalFormats(device)
	if err != nil {
		return Capabilities{}, err
	}
	if len(formats) == 0 {
		return Capabilities{}, metalUnavailable("Metal device reported no supported portable texture formats")
	}
	preferred := "bgra8unorm"
	if !containsString(formats, preferred) {
		preferred = formats[0]
	}
	caps := Capabilities{
		OS:                     "darwin",
		GraphicsBackend:        "metal",
		AdapterName:            name,
		PreferredSurfaceFormat: preferred,
		Limits: map[string]uint64{
			"maxBufferLength":              maxBufferLength,
			"recommendedMaxWorkingSetSize": workingSet,
			"hasUnifiedMemory":             boolUint64(unified),
			"supportsFamilyApple7":         boolUint64(families[metalFamilyApple7]),
			"supportsFamilyApple8":         boolUint64(families[metalFamilyApple8]),
			"supportsFamilyApple9":         boolUint64(families[metalFamilyApple9]),
			"supportsFamilyMac2":           boolUint64(families[metalFamilyMac2]),
		},
		Features: featuresForMetalFamilies(families),
		Formats:  formats,
	}
	return caps, nil
}

func probeMetalFormats(device uintptr) ([]string, error) {
	classLookup := metalRuntimeSymbol("objc_getClass")
	if classLookup == 0 {
		return nil, metalUnavailable("Objective-C runtime cannot find MTLTextureDescriptor")
	}
	className := metalCString("MTLTextureDescriptor")
	class, _, _ := syscall_syscall(classLookup, uintptr(unsafe.Pointer(&className[0])), 0, 0)
	runtimeKeepAlive(className)
	if class == 0 {
		return nil, metalUnavailable("MTLTextureDescriptor is unavailable")
	}
	defer runtimeKeepAlive(className)

	makeDescriptor := metalSelector("texture2DDescriptorWithPixelFormat:width:height:mipmapped:")
	newTexture := metalSelector("newTextureWithDescriptor:")
	formats := []gpu.TextureFormat{
		gpu.FormatR8Unorm, gpu.FormatRG8Unorm, gpu.FormatR32Uint,
		gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB,
		gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB,
		gpu.FormatRGB10A2Unorm, gpu.FormatRGB9E5Ufloat,
		gpu.FormatRGBA16Float, gpu.FormatRGBA32Float,
		gpu.FormatDepth16Unorm, gpu.FormatDepth32Float,
		gpu.FormatDepth24PlusStencil8,
	}
	result := make([]string, 0, len(formats))
	for _, format := range formats {
		metalFormat, ok := ToMetalPixelFormat(format)
		if !ok {
			continue
		}
		descriptor := metalSend4(class, makeDescriptor, uintptr(metalFormat), 1, 1, 0)
		if descriptor == 0 {
			continue
		}
		texture := metalSend1(device, newTexture, descriptor)
		if texture == 0 {
			continue
		}
		metalRelease(texture)
		if name := textureFormatName(format); name != "" {
			result = append(result, name)
		}
	}
	return result, nil
}

func metalObjectString(object uintptr) string {
	if object == 0 {
		return ""
	}
	utf8 := metalSend0(object, metalSelector("UTF8String"))
	if utf8 == 0 {
		return ""
	}
	data := unsafe.Slice((*byte)(unsafe.Pointer(utf8)), 4096)
	for i, b := range data {
		if b == 0 {
			return string(data[:i])
		}
	}
	return ""
}

func featuresForMetalFamilies(families map[uint64]bool) []string {
	features := make([]MetalFeature, 0, 3)
	if families[metalFamilyApple7] || families[metalFamilyApple8] || families[metalFamilyApple9] || families[metalFamilyMac2] {
		features = append(features, FeatureShaderF16)
	}
	if families[metalFamilyApple7] || families[metalFamilyApple8] || families[metalFamilyApple9] {
		features = append(features, FeatureTextureASTC)
	}
	if families[metalFamilyMac2] {
		features = append(features, FeatureTextureBC)
	}
	return TranslateMetalFeatures(features)
}

func boolUint64(value bool) uint64 {
	if value {
		return 1
	}
	return 0
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

// nativeDevice owns the framework reference, a real MTLDevice, and its queue.
type nativeDevice struct {
	mu              sync.Mutex
	device          uintptr
	queue           *nativeQueue
	library         uintptr
	maxBufferLength uint64
}

var _ gpu.Device = (*nativeDevice)(nil)

func (d *nativeDevice) Queue() gpu.Queue {
	if d == nil {
		return nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.queue
}

func (*nativeDevice) PreferredSurfaceFormat() gpu.TextureFormat { return gpu.FormatBGRA8Unorm }

func (d *nativeDevice) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	if desc.Size <= 0 {
		return nil, fmt.Errorf("metal: %w: buffer size must be positive", gpu.ErrInvalidDesc)
	}
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	if uint64(desc.Size) > d.maxBufferLength {
		return nil, fmt.Errorf("metal: %w: buffer exceeds maxBufferLength", gpu.ErrInvalidDesc)
	}
	framework := metalOpenLibrary(metalFrameworkPath)
	if framework == 0 {
		return nil, metalUnavailable("Metal.framework could not be retained for the buffer")
	}
	buffer := metalSend2(d.device, metalSelector("newBufferWithLength:options:"), uintptr(desc.Size), 0)
	if buffer == 0 {
		metalCloseLibrary(framework)
		return nil, fmt.Errorf("metal: native buffer allocation failed")
	}
	return &nativeBuffer{object: buffer, framework: framework, size: desc.Size, usage: desc.Usage, queue: d.queue}, nil
}

func (*nativeDevice) CreateTexture(gpu.TextureDesc) (gpu.Texture, error) {
	return nil, metalUnavailable("native texture resource API is not implemented")
}
func (*nativeDevice) CreateSampler(gpu.SamplerDesc) (gpu.Sampler, error) {
	return nil, metalUnavailable("native sampler API is not implemented")
}

func (d *nativeDevice) CreateShaderModule(desc gpu.ShaderDesc) (gpu.ShaderModule, error) {
	source, err := metalShaderSource(desc.SourceWGSL)
	if err != nil {
		return nil, err
	}
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	sourceString := metalNSString(source)
	if sourceString == 0 {
		return nil, metalUnavailable("Objective-C runtime could not create a shader source string")
	}
	framework := metalOpenLibrary(metalFrameworkPath)
	if framework == 0 {
		return nil, metalUnavailable("Metal.framework could not be retained for the shader library")
	}
	var nativeError uintptr
	library := metalSend3(d.device, metalSelector("newLibraryWithSource:options:error:"), sourceString, 0, uintptr(unsafe.Pointer(&nativeError)))
	runtimeKeepAlive(&nativeError)
	if library == 0 {
		metalCloseLibrary(framework)
		message := metalObjectString(metalSend0(nativeError, metalSelector("localizedDescription")))
		if message == "" {
			message = "unknown Metal compiler error"
		}
		return nil, fmt.Errorf("metal: compile Selena MSL: %s", message)
	}
	return &nativeShaderModule{library: library, framework: framework}, nil
}

func (d *nativeDevice) CreateComputePipeline(desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	module, ok := desc.Module.(*nativeShaderModule)
	if !ok || module == nil {
		return nil, fmt.Errorf("metal: %w: compute pipeline requires a native shader module", gpu.ErrInvalidDesc)
	}
	if d == nil {
		return nil, metalUnavailable("nil Metal device")
	}
	module.mu.Lock()
	defer module.mu.Unlock()
	library := module.library
	if library == 0 {
		return nil, metalUnavailable("shader module has been destroyed")
	}
	entryPoint := desc.EntryPoint
	if entryPoint == "" {
		entryPoint = "main0"
	}
	pool := metalAutoreleasePoolPush()
	defer metalAutoreleasePoolPop(pool)
	functionName := metalNSString(entryPoint)
	if functionName == 0 {
		return nil, metalUnavailable("Objective-C runtime could not create a function name")
	}
	function := metalSend1(library, metalSelector("newFunctionWithName:"), functionName)
	if function == 0 {
		return nil, fmt.Errorf("metal: shader library has no function %q", entryPoint)
	}
	defer metalRelease(function)

	d.mu.Lock()
	defer d.mu.Unlock()
	if d.device == 0 {
		return nil, metalUnavailable("Metal device has been destroyed")
	}
	var nativeError uintptr
	pipeline := metalSend2(d.device, metalSelector("newComputePipelineStateWithFunction:error:"), function, uintptr(unsafe.Pointer(&nativeError)))
	runtimeKeepAlive(&nativeError)
	if pipeline == 0 {
		message := metalObjectString(metalSend0(nativeError, metalSelector("localizedDescription")))
		if message == "" {
			message = "unknown Metal pipeline error"
		}
		return nil, fmt.Errorf("metal: create compute pipeline: %s", message)
	}
	framework := metalOpenLibrary(metalFrameworkPath)
	if framework == 0 {
		metalRelease(pipeline)
		return nil, metalUnavailable("Metal.framework could not be retained for the compute pipeline")
	}
	return &nativeComputePipeline{pipeline: pipeline, framework: framework}, nil
}

func (*nativeDevice) CreateRenderPipeline(gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	return nil, metalUnavailable("native render pipeline API is not implemented")
}
func (*nativeDevice) CreateBindGroup(gpu.BindGroupDesc) (gpu.BindGroup, error) {
	return nil, metalUnavailable("native bind-group API is not implemented")
}
func (*nativeDevice) CreateCommandEncoder() gpu.CommandEncoder { return nil }
func (*nativeDevice) AcquireSurfaceView(gpu.Surface) (gpu.TextureView, error) {
	return nil, metalUnavailable("native render surface API is not implemented")
}
func (*nativeDevice) OnLost(callback func(reason, message string)) {
	if callback != nil {
		callback("unavailable", "Metal device-loss notifications are not implemented")
	}
}
func (d *nativeDevice) Destroy() {
	if d == nil {
		return
	}
	d.mu.Lock()
	device, handle, queue := d.device, d.library, d.queue
	d.device, d.library, d.queue = 0, 0, nil
	d.mu.Unlock()
	if queue != nil {
		queue.destroy()
	}
	metalRelease(device)
	metalCloseLibrary(handle)
}

// metalShaderSource passes Selena's Metal Shading Language text through to
// MTLLibrary. ShaderDesc names its shared source slot SourceWGSL, but this
// native-only implementation requires MSL because WGSL translation is separate.
func metalShaderSource(source string) (string, error) {
	source = strings.TrimSpace(source)
	if source == "" {
		return "", fmt.Errorf("metal: %w: empty MSL shader source", gpu.ErrInvalidDesc)
	}
	return source, nil
}

func metalNSString(value string) uintptr {
	getClass := metalRuntimeSymbol("objc_getClass")
	if getClass == 0 {
		return 0
	}
	className := metalCString("NSString")
	class, _, _ := syscall_syscall(getClass, uintptr(unsafe.Pointer(&className[0])), 0, 0)
	runtimeKeepAlive(className)
	if class == 0 {
		return 0
	}
	bytes := metalCString(value)
	result := metalSend1(class, metalSelector("stringWithUTF8String:"), uintptr(unsafe.Pointer(&bytes[0])))
	runtimeKeepAlive(bytes)
	return result
}

func runtimeKeepAlive(value any) { runtime.KeepAlive(value) }

type nativeBuffer struct {
	mu        sync.Mutex
	object    uintptr
	framework uintptr
	size      int
	usage     gpu.BufferUsage
	queue     *nativeQueue
}

func (b *nativeBuffer) Size() int {
	if b == nil {
		return 0
	}
	return b.size
}
func (b *nativeBuffer) Usage() gpu.BufferUsage {
	if b == nil {
		return 0
	}
	return b.usage
}
func (b *nativeBuffer) Destroy() {
	if b == nil {
		return
	}
	b.mu.Lock()
	object, framework := b.object, b.framework
	b.object, b.framework = 0, 0
	b.mu.Unlock()
	metalRelease(object)
	metalCloseLibrary(framework)
}
func (b *nativeBuffer) ReadAsync(size int) ([]byte, error) {
	if b == nil {
		return nil, metalUnavailable("nil Metal buffer")
	}
	if b.usage&gpu.BufferUsageMapRead == 0 {
		return nil, fmt.Errorf("metal: %w: buffer was not created for map-read", gpu.ErrInvalidDesc)
	}
	if size < 0 || size > b.size {
		return nil, fmt.Errorf("metal: %w: read size is outside the buffer", gpu.ErrInvalidDesc)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.object == 0 {
		return nil, metalUnavailable("Metal buffer has been destroyed")
	}
	if b.queue != nil {
		pool := metalAutoreleasePoolPush()
		defer metalAutoreleasePoolPop(pool)
		b.queue.mu.Lock()
		queue := b.queue.commandQueue
		if queue == 0 {
			b.queue.mu.Unlock()
			return nil, metalUnavailable("Metal command queue has been destroyed")
		}
		commandBuffer := metalSend0(queue, metalSelector("commandBuffer"))
		if commandBuffer == 0 {
			b.queue.mu.Unlock()
			return nil, metalUnavailable("Metal could not create a readback synchronization command buffer")
		}
		metalSend0(commandBuffer, metalSelector("commit"))
		metalSend0(commandBuffer, metalSelector("waitUntilCompleted"))
		b.queue.mu.Unlock()
	}
	contents := metalSend0(b.object, metalSelector("contents"))
	if contents == 0 && size != 0 {
		return nil, metalUnavailable("Metal buffer contents are not CPU accessible")
	}
	result := make([]byte, size)
	if size != 0 {
		copy(result, unsafe.Slice((*byte)(unsafe.Pointer(contents)), size))
	}
	return result, nil
}

type nativeShaderModule struct {
	mu        sync.Mutex
	library   uintptr
	framework uintptr
}

func (m *nativeShaderModule) Destroy() {
	if m == nil {
		return
	}
	m.mu.Lock()
	library, framework := m.library, m.framework
	m.library, m.framework = 0, 0
	m.mu.Unlock()
	metalRelease(library)
	metalCloseLibrary(framework)
}

type nativeComputePipeline struct {
	mu        sync.Mutex
	pipeline  uintptr
	framework uintptr
}

func (p *nativeComputePipeline) GetBindGroupLayout(int) gpu.BindGroupLayout { return nil }
func (p *nativeComputePipeline) Destroy() {
	if p == nil {
		return
	}
	p.mu.Lock()
	pipeline, framework := p.pipeline, p.framework
	p.pipeline, p.framework = 0, 0
	p.mu.Unlock()
	metalRelease(pipeline)
	metalCloseLibrary(framework)
}

type nativeQueue struct {
	mu           sync.Mutex
	commandQueue uintptr
	device       *nativeDevice
}

var _ gpu.Queue = (*nativeQueue)(nil)

func (q *nativeQueue) destroy() {
	if q == nil {
		return
	}
	q.mu.Lock()
	queue := q.commandQueue
	q.commandQueue = 0
	q.device = nil
	q.mu.Unlock()
	metalRelease(queue)
}

func (q *nativeQueue) WriteBuffer(buffer gpu.Buffer, offset int, data []byte) {
	native, ok := buffer.(*nativeBuffer)
	if !ok || native == nil || offset < 0 {
		return
	}
	native.mu.Lock()
	defer native.mu.Unlock()
	if native.object == 0 || offset > native.size || len(data) > native.size-offset {
		return
	}
	if len(data) == 0 {
		return
	}
	contents := metalSend0(native.object, metalSelector("contents"))
	if contents == 0 {
		return
	}
	destination := unsafe.Slice((*byte)(unsafe.Pointer(contents)), native.size)
	copy(destination[offset:offset+len(data)], data)
}
func (*nativeQueue) WriteTexture(gpu.Texture, []byte, int, int, int)                          {}
func (*nativeQueue) WriteTextureLevel(gpu.Texture, int, []byte, int, int, int)                {}
func (*nativeQueue) WriteTextureLevelLayer(gpu.Texture, int, int, []byte, int, int, int, int) {}
func (*nativeQueue) Submit(...gpu.CommandBuffer)                                              {}
