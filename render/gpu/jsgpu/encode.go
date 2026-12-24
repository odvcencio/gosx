// encode.go translates render/gpu descriptor structs into the WebGPU
// dictionary literals expected by the JS API. Keeping the mapping here
// isolates the WebGPU-specific strings from the rest of the backend.
//
// Nothing in this file touches syscall/js. It carries no build tag for that
// reason: the mapping tables are the part of the backend most likely to hold a
// silent typo, and a wrong format string breaks the whole desktop WebGPU
// binding at run time with no compiler complaint. Without the tag the tables
// compile and test on every platform. encode_js.go keeps the one function that
// does reach into a js.Value.
package jsgpu

import "m31labs.dev/gosx/render/gpu"

func encodeFilterMode(f gpu.FilterMode) string {
	if f == gpu.FilterLinear {
		return "linear"
	}
	return "nearest"
}

func encodeAddressMode(a gpu.AddressMode) string {
	switch a {
	case gpu.AddressRepeat:
		return "repeat"
	case gpu.AddressMirrorRepeat:
		return "mirror-repeat"
	}
	return "clamp-to-edge"
}

func encodeTextureUsage(u gpu.TextureUsage) int {
	// WebGPU GPUTextureUsage numeric values (stable, part of the spec).
	const (
		usageCopySrc          = 0x01
		usageCopyDst          = 0x02
		usageTextureBinding   = 0x04
		usageStorageBinding   = 0x08
		usageRenderAttachment = 0x10
	)
	var out int
	if u.Has(gpu.TextureUsageCopySrc) {
		out |= usageCopySrc
	}
	if u.Has(gpu.TextureUsageCopyDst) {
		out |= usageCopyDst
	}
	if u.Has(gpu.TextureUsageTextureBinding) {
		out |= usageTextureBinding
	}
	if u.Has(gpu.TextureUsageStorageBinding) {
		out |= usageStorageBinding
	}
	if u.Has(gpu.TextureUsageRenderAttachment) {
		out |= usageRenderAttachment
	}
	return out
}

func encodeBufferUsage(u gpu.BufferUsage) int {
	// WebGPU GPUBufferUsage numeric values (stable, part of the spec).
	const (
		usageMapRead      = 0x0001
		usageMapWrite     = 0x0002
		usageCopySrc      = 0x0004
		usageCopyDst      = 0x0008
		usageIndex        = 0x0010
		usageVertex       = 0x0020
		usageUniform      = 0x0040
		usageStorage      = 0x0080
		usageIndirect     = 0x0100
		usageQueryResolve = 0x0200
	)
	var out int
	if u.Has(gpu.BufferUsageVertex) {
		out |= usageVertex
	}
	if u.Has(gpu.BufferUsageIndex) {
		out |= usageIndex
	}
	if u.Has(gpu.BufferUsageUniform) {
		out |= usageUniform
	}
	if u.Has(gpu.BufferUsageStorage) {
		out |= usageStorage
	}
	if u.Has(gpu.BufferUsageCopyDst) {
		out |= usageCopyDst
	}
	if u.Has(gpu.BufferUsageCopySrc) {
		out |= usageCopySrc
	}
	if u.Has(gpu.BufferUsageIndirect) {
		out |= usageIndirect
	}
	if u.Has(gpu.BufferUsageMapRead) {
		out |= usageMapRead
	}
	if u.Has(gpu.BufferUsageMapWrite) {
		out |= usageMapWrite
	}
	return out
}

func encodeVertexFormat(f gpu.VertexFormat) string {
	switch f {
	case gpu.VertexFormatFloat32:
		return "float32"
	case gpu.VertexFormatFloat32x2:
		return "float32x2"
	case gpu.VertexFormatFloat32x3:
		return "float32x3"
	case gpu.VertexFormatFloat32x4:
		return "float32x4"
	case gpu.VertexFormatUint32:
		return "uint32"
	case gpu.VertexFormatUint32x2:
		return "uint32x2"
	case gpu.VertexFormatUint32x3:
		return "uint32x3"
	case gpu.VertexFormatUint32x4:
		return "uint32x4"
	case gpu.VertexFormatUint8x4Unorm:
		return "unorm8x4"
	}
	return ""
}

func encodeStepMode(m gpu.VertexStepMode) string {
	if m == gpu.StepInstance {
		return "instance"
	}
	return "vertex"
}

func encodeVertexBuffers(layouts []gpu.VertexBufferLayout) []any {
	out := make([]any, 0, len(layouts))
	for _, l := range layouts {
		attrs := make([]any, 0, len(l.Attributes))
		for _, a := range l.Attributes {
			attrs = append(attrs, map[string]any{
				"shaderLocation": a.ShaderLocation,
				"offset":         a.Offset,
				"format":         encodeVertexFormat(a.Format),
			})
		}
		out = append(out, map[string]any{
			"arrayStride": l.ArrayStride,
			"stepMode":    encodeStepMode(l.StepMode),
			"attributes":  attrs,
		})
	}
	return out
}

func encodePrimitive(p gpu.PrimitiveState) map[string]any {
	return map[string]any{
		"topology":  encodeTopology(p.Topology),
		"cullMode":  encodeCullMode(p.CullMode),
		"frontFace": encodeFrontFace(p.FrontFace),
	}
}

func encodeTopology(t gpu.PrimitiveTopology) string {
	switch t {
	case gpu.TopologyTriangleStrip:
		return "triangle-strip"
	case gpu.TopologyLineList:
		return "line-list"
	case gpu.TopologyLineStrip:
		return "line-strip"
	case gpu.TopologyPointList:
		return "point-list"
	}
	return "triangle-list"
}

func encodeCullMode(c gpu.CullMode) string {
	switch c {
	case gpu.CullFront:
		return "front"
	case gpu.CullBack:
		return "back"
	}
	return "none"
}

func encodeFrontFace(f gpu.FrontFace) string {
	if f == gpu.FrontFaceCW {
		return "cw"
	}
	return "ccw"
}

func encodeIndexFormat(f gpu.IndexFormat) string {
	if f == gpu.IndexFormatUint32 {
		return "uint32"
	}
	return "uint16"
}

func encodeColorTargets(targets []gpu.ColorTargetState) []any {
	out := make([]any, 0, len(targets))
	for _, t := range targets {
		target := map[string]any{
			"format": encodeTextureFormat(t.Format),
		}
		if t.Blend != nil {
			target["blend"] = map[string]any{
				"color": encodeBlendComponent(t.Blend.Color),
				"alpha": encodeBlendComponent(t.Blend.Alpha),
			}
		}
		if t.WriteMask != 0 {
			target["writeMask"] = encodeWriteMask(t.WriteMask)
		}
		out = append(out, target)
	}
	return out
}

func encodeBlendComponent(c gpu.BlendComponent) map[string]any {
	return map[string]any{
		"srcFactor": encodeBlendFactor(c.SrcFactor),
		"dstFactor": encodeBlendFactor(c.DstFactor),
		"operation": encodeBlendOp(c.Operation),
	}
}

func encodeBlendFactor(f gpu.BlendFactor) string {
	switch f {
	case gpu.BlendOne:
		return "one"
	case gpu.BlendSrcAlpha:
		return "src-alpha"
	case gpu.BlendOneMinusSrcAlpha:
		return "one-minus-src-alpha"
	case gpu.BlendDstAlpha:
		return "dst-alpha"
	case gpu.BlendOneMinusDstAlpha:
		return "one-minus-dst-alpha"
	case gpu.BlendDst:
		return "dst"
	}
	return "zero"
}

func encodeBlendOp(o gpu.BlendOp) string {
	switch o {
	case gpu.BlendOpSubtract:
		return "subtract"
	case gpu.BlendOpReverseSubtract:
		return "reverse-subtract"
	case gpu.BlendOpMin:
		return "min"
	case gpu.BlendOpMax:
		return "max"
	}
	return "add"
}

func encodeWriteMask(m gpu.ColorWriteMask) int {
	// WebGPU GPUColorWrite bit values are stable.
	const (
		wRed   = 0x1
		wGreen = 0x2
		wBlue  = 0x4
		wAlpha = 0x8
	)
	var out int
	if m&gpu.ColorWriteRed != 0 {
		out |= wRed
	}
	if m&gpu.ColorWriteGreen != 0 {
		out |= wGreen
	}
	if m&gpu.ColorWriteBlue != 0 {
		out |= wBlue
	}
	if m&gpu.ColorWriteAlpha != 0 {
		out |= wAlpha
	}
	return out
}

func encodeDepthStencil(ds gpu.DepthStencilState) map[string]any {
	out := map[string]any{
		"format":            encodeTextureFormat(ds.Format),
		"depthWriteEnabled": ds.DepthWriteEnabled,
		"depthCompare":      encodeCompare(ds.DepthCompare),
	}
	if ds.DepthBias != 0 || ds.DepthBiasSlopeScale != 0 {
		out["depthBias"], out["depthBiasSlopeScale"] = ds.DepthBias, ds.DepthBiasSlopeScale
	}
	return out
}

func encodeCompare(c gpu.CompareFunc) string {
	switch c {
	case gpu.CompareNever:
		return "never"
	case gpu.CompareLess:
		return "less"
	case gpu.CompareLessEqual:
		return "less-equal"
	case gpu.CompareEqual:
		return "equal"
	case gpu.CompareGreater:
		return "greater"
	case gpu.CompareGreaterEqual:
		return "greater-equal"
	case gpu.CompareNotEqual:
		return "not-equal"
	}
	return "always"
}

func encodeTextureFormat(f gpu.TextureFormat) string {
	switch f {
	case gpu.FormatRGBA8Unorm:
		return "rgba8unorm"
	case gpu.FormatR8Unorm:
		return "r8unorm"
	case gpu.FormatRG8Unorm:
		return "rg8unorm"
	case gpu.FormatRGBA8UnormSRGB:
		return "rgba8unorm-srgb"
	case gpu.FormatBGRA8Unorm:
		return "bgra8unorm"
	case gpu.FormatBGRA8UnormSRGB:
		return "bgra8unorm-srgb"
	case gpu.FormatRGBA16Float:
		return "rgba16float"
	case gpu.FormatRGBA32Float:
		return "rgba32float"
	case gpu.FormatRGB9E5Ufloat:
		return "rgb9e5ufloat"
	case gpu.FormatRGB10A2Unorm:
		return "rgb10a2unorm"
	// The BC family below shipped in gpu.TextureFormat and in the KTX2 loader
	// before it shipped here, so encodeTextureFormat returned the empty string
	// for a BC1, BC3, BC4 or BC5 texture. createTexture then received
	// "format": "" and the browser threw. Every name follows the WebGPU
	// GPUTextureFormat enumeration.
	case gpu.FormatBC1RGBAUnorm:
		return "bc1-rgba-unorm"
	case gpu.FormatBC1RGBAUnormSRGB:
		return "bc1-rgba-unorm-srgb"
	case gpu.FormatBC3RGBAUnorm:
		return "bc3-rgba-unorm"
	case gpu.FormatBC3RGBAUnormSRGB:
		return "bc3-rgba-unorm-srgb"
	// BC4 and BC5 have no sRGB form. They store data and not colour, so an sRGB
	// transfer function would bend the numbers.
	case gpu.FormatBC4RUnorm:
		return "bc4-r-unorm"
	case gpu.FormatBC5RGUnorm:
		return "bc5-rg-unorm"
	case gpu.FormatBC7RGBAUnorm:
		return "bc7-rgba-unorm"
	case gpu.FormatBC7RGBAUnormSRGB:
		return "bc7-rgba-unorm-srgb"
	case gpu.FormatASTC4x4Unorm:
		return "astc-4x4-unorm"
	case gpu.FormatASTC4x4UnormSRGB:
		return "astc-4x4-unorm-srgb"
	case gpu.FormatASTC6x6Unorm:
		return "astc-6x6-unorm"
	case gpu.FormatASTC6x6UnormSRGB:
		return "astc-6x6-unorm-srgb"
	case gpu.FormatASTC8x8Unorm:
		return "astc-8x8-unorm"
	case gpu.FormatASTC8x8UnormSRGB:
		return "astc-8x8-unorm-srgb"
	case gpu.FormatETC2RGB8Unorm:
		return "etc2-rgb8unorm"
	case gpu.FormatETC2RGB8UnormSRGB:
		return "etc2-rgb8unorm-srgb"
	case gpu.FormatETC2RGBA8Unorm:
		return "etc2-rgba8unorm"
	case gpu.FormatETC2RGBA8UnormSRGB:
		return "etc2-rgba8unorm-srgb"
	case gpu.FormatDepth16Unorm:
		return "depth16unorm"
	case gpu.FormatDepth24Plus:
		return "depth24plus"
	case gpu.FormatDepth24PlusStencil8:
		return "depth24plus-stencil8"
	case gpu.FormatDepth32Float:
		return "depth32float"
	case gpu.FormatR32Uint:
		return "r32uint"
	}
	return ""
}

// textureCompressionFeature names the optional WebGPU device feature one block
// format needs, and the empty string for a format that needs none.
//
// The function lives in this file, without the js build tag, because it is a
// table and a table is where a silent typo hides. Untagged it compiles and
// tests on every platform.
//
// Every BC entry must be present. The table listed BC7 only, so CreateTexture
// skipped its own guard for a BC1, BC3, BC4 or BC5 texture and let the browser
// raise the error instead of returning gpu.ErrUnsupported.
func textureCompressionFeature(format gpu.TextureFormat) string {
	switch format {
	case gpu.FormatBC1RGBAUnorm, gpu.FormatBC1RGBAUnormSRGB,
		gpu.FormatBC3RGBAUnorm, gpu.FormatBC3RGBAUnormSRGB,
		gpu.FormatBC4RUnorm, gpu.FormatBC5RGUnorm,
		gpu.FormatBC7RGBAUnorm, gpu.FormatBC7RGBAUnormSRGB:
		return "texture-compression-bc"
	case gpu.FormatASTC4x4Unorm, gpu.FormatASTC4x4UnormSRGB,
		gpu.FormatASTC6x6Unorm, gpu.FormatASTC6x6UnormSRGB,
		gpu.FormatASTC8x8Unorm, gpu.FormatASTC8x8UnormSRGB:
		return "texture-compression-astc"
	case gpu.FormatETC2RGB8Unorm, gpu.FormatETC2RGB8UnormSRGB,
		gpu.FormatETC2RGBA8Unorm, gpu.FormatETC2RGBA8UnormSRGB:
		return "texture-compression-etc2"
	}
	return ""
}

// blockTextureFeatures names every optional texture-compression feature the
// renderer asks for at device creation.
//
// WebGPU permits a format only when the DEVICE was created with the feature
// that unlocks it, and a device cannot gain a feature after requestDevice. An
// unused feature costs nothing, so the request always names every family the
// adapter reports.
func blockTextureFeatures() []string {
	return []string{
		"texture-compression-bc",
		"texture-compression-astc",
		"texture-compression-etc2",
	}
}

func encodeTextureDimension(d gpu.TextureDimension) string {
	if d == gpu.TextureDimension3D {
		return "3d"
	}
	return "2d"
}

func encodeTextureViewDimension(d gpu.TextureViewDimension) string {
	switch d {
	case gpu.TextureViewDimension2D:
		return "2d"
	case gpu.TextureViewDimension2DArray:
		return "2d-array"
	case gpu.TextureViewDimensionCube:
		return "cube"
	case gpu.TextureViewDimensionCubeArray:
		return "cube-array"
	case gpu.TextureViewDimension3D:
		return "3d"
	}
	return ""
}

func encodeTextureViewDesc(desc gpu.TextureViewDesc) map[string]any {
	out := map[string]any{}
	if desc.Format != gpu.FormatUndefined {
		out["format"] = encodeTextureFormat(desc.Format)
	}
	if dim := encodeTextureViewDimension(desc.Dimension); dim != "" {
		out["dimension"] = dim
	}
	if desc.BaseMipLevel > 0 {
		out["baseMipLevel"] = desc.BaseMipLevel
	}
	if desc.MipLevelCount > 0 {
		out["mipLevelCount"] = desc.MipLevelCount
	}
	if desc.BaseArrayLayer > 0 {
		out["baseArrayLayer"] = desc.BaseArrayLayer
	}
	if desc.ArrayLayerCount > 0 {
		out["arrayLayerCount"] = desc.ArrayLayerCount
	}
	if desc.Label != "" {
		out["label"] = desc.Label
	}
	return out
}

// parseCanvasFormat is the reverse of encodeTextureFormat for the limited set
// of formats navigator.gpu.getPreferredCanvasFormat() actually returns.
func parseCanvasFormat(s string) gpu.TextureFormat {
	switch s {
	case "rgba8unorm":
		return gpu.FormatRGBA8Unorm
	case "bgra8unorm":
		return gpu.FormatBGRA8Unorm
	case "rgb10a2unorm":
		return gpu.FormatRGB10A2Unorm
	}
	return gpu.FormatBGRA8Unorm // sensible default
}

// encodeCanvasFormat is a tiny wrapper for swap-chain configuration so the
// call site reads symmetrically with parseCanvasFormat.
func encodeCanvasFormat(f gpu.TextureFormat) string { return encodeTextureFormat(f) }

func encodeLoadOp(op gpu.LoadOp) string {
	if op == gpu.LoadOpClear {
		return "clear"
	}
	return "load"
}

func encodeStoreOp(op gpu.StoreOp) string {
	if op == gpu.StoreOpDiscard {
		return "discard"
	}
	return "store"
}
