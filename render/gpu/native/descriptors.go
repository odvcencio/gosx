package native

import (
	"github.com/gogpu/gputypes"
	"m31labs.dev/gosx/render/gpu"
)

func textureFormat(format gpu.TextureFormat) gputypes.TextureFormat {
	return textureFormats[format]
}

var textureFormats = map[gpu.TextureFormat]gputypes.TextureFormat{
	gpu.FormatRGBA8Unorm:          gputypes.TextureFormatRGBA8Unorm,
	gpu.FormatRGBA8UnormSRGB:      gputypes.TextureFormatRGBA8UnormSrgb,
	gpu.FormatBGRA8Unorm:          gputypes.TextureFormatBGRA8Unorm,
	gpu.FormatBGRA8UnormSRGB:      gputypes.TextureFormatBGRA8UnormSrgb,
	gpu.FormatR8Unorm:             gputypes.TextureFormatR8Unorm,
	gpu.FormatRG8Unorm:            gputypes.TextureFormatRG8Unorm,
	gpu.FormatRGBA16Float:         gputypes.TextureFormatRGBA16Float,
	gpu.FormatRGBA32Float:         gputypes.TextureFormatRGBA32Float,
	gpu.FormatRGB9E5Ufloat:        gputypes.TextureFormatRGB9E5Ufloat,
	gpu.FormatRGB10A2Unorm:        gputypes.TextureFormatRGB10A2Unorm,
	gpu.FormatDepth16Unorm:        gputypes.TextureFormatDepth16Unorm,
	gpu.FormatDepth24Plus:         gputypes.TextureFormatDepth24Plus,
	gpu.FormatDepth24PlusStencil8: gputypes.TextureFormatDepth24PlusStencil8,
	gpu.FormatDepth32Float:        gputypes.TextureFormatDepth32Float,
	gpu.FormatR32Uint:             gputypes.TextureFormatR32Uint,
}

func bufferUsage(usage gpu.BufferUsage) gputypes.BufferUsage {
	var flags gputypes.BufferUsage
	for _, pair := range [...]struct {
		gosx   gpu.BufferUsage
		native gputypes.BufferUsage
	}{
		{gpu.BufferUsageVertex, gputypes.BufferUsageVertex},
		{gpu.BufferUsageIndex, gputypes.BufferUsageIndex},
		{gpu.BufferUsageUniform, gputypes.BufferUsageUniform},
		{gpu.BufferUsageStorage, gputypes.BufferUsageStorage},
		{gpu.BufferUsageCopyDst, gputypes.BufferUsageCopyDst},
		{gpu.BufferUsageCopySrc, gputypes.BufferUsageCopySrc},
		{gpu.BufferUsageIndirect, gputypes.BufferUsageIndirect},
		{gpu.BufferUsageMapRead, gputypes.BufferUsageMapRead},
		{gpu.BufferUsageMapWrite, gputypes.BufferUsageMapWrite},
	} {
		if usage.Has(pair.gosx) {
			flags |= pair.native
		}
	}
	return flags
}

func textureUsage(usage gpu.TextureUsage) gputypes.TextureUsage {
	// The types independently mirror these exact WebGPU GPUTextureUsage bits.
	return gputypes.TextureUsage(usage)
}

var addressModes = map[gpu.AddressMode]gputypes.AddressMode{
	gpu.AddressClampToEdge:  gputypes.AddressModeClampToEdge,
	gpu.AddressRepeat:       gputypes.AddressModeRepeat,
	gpu.AddressMirrorRepeat: gputypes.AddressModeMirrorRepeat,
}

var filterModes = map[gpu.FilterMode]gputypes.FilterMode{
	gpu.FilterNearest: gputypes.FilterModeNearest,
	gpu.FilterLinear:  gputypes.FilterModeLinear,
}

var viewDimensions = map[gpu.TextureViewDimension]gputypes.TextureViewDimension{
	gpu.TextureViewDimension2D:        gputypes.TextureViewDimension2D,
	gpu.TextureViewDimension2DArray:   gputypes.TextureViewDimension2DArray,
	gpu.TextureViewDimensionCube:      gputypes.TextureViewDimensionCube,
	gpu.TextureViewDimensionCubeArray: gputypes.TextureViewDimensionCubeArray,
	gpu.TextureViewDimension3D:        gputypes.TextureViewDimension3D,
}

var compareFunctions = map[gpu.CompareFunc]gputypes.CompareFunction{
	gpu.CompareAlways:       gputypes.CompareFunctionAlways,
	gpu.CompareNever:        gputypes.CompareFunctionNever,
	gpu.CompareLess:         gputypes.CompareFunctionLess,
	gpu.CompareLessEqual:    gputypes.CompareFunctionLessEqual,
	gpu.CompareEqual:        gputypes.CompareFunctionEqual,
	gpu.CompareGreater:      gputypes.CompareFunctionGreater,
	gpu.CompareGreaterEqual: gputypes.CompareFunctionGreaterEqual,
	gpu.CompareNotEqual:     gputypes.CompareFunctionNotEqual,
}

var topologies = map[gpu.PrimitiveTopology]gputypes.PrimitiveTopology{
	gpu.TopologyTriangleList:  gputypes.PrimitiveTopologyTriangleList,
	gpu.TopologyTriangleStrip: gputypes.PrimitiveTopologyTriangleStrip,
	gpu.TopologyLineList:      gputypes.PrimitiveTopologyLineList,
	gpu.TopologyLineStrip:     gputypes.PrimitiveTopologyLineStrip,
	gpu.TopologyPointList:     gputypes.PrimitiveTopologyPointList,
}

var cullModes = map[gpu.CullMode]gputypes.CullMode{
	gpu.CullNone:  gputypes.CullModeNone,
	gpu.CullFront: gputypes.CullModeFront,
	gpu.CullBack:  gputypes.CullModeBack,
}

var frontFaces = map[gpu.FrontFace]gputypes.FrontFace{
	gpu.FrontFaceCCW: gputypes.FrontFaceCCW,
	gpu.FrontFaceCW:  gputypes.FrontFaceCW,
}

var indexFormats = map[gpu.IndexFormat]gputypes.IndexFormat{
	gpu.IndexFormatUint16: gputypes.IndexFormatUint16,
	gpu.IndexFormatUint32: gputypes.IndexFormatUint32,
}

var vertexFormats = map[gpu.VertexFormat]gputypes.VertexFormat{
	gpu.VertexFormatFloat32:      gputypes.VertexFormatFloat32,
	gpu.VertexFormatFloat32x2:    gputypes.VertexFormatFloat32x2,
	gpu.VertexFormatFloat32x3:    gputypes.VertexFormatFloat32x3,
	gpu.VertexFormatFloat32x4:    gputypes.VertexFormatFloat32x4,
	gpu.VertexFormatUint32:       gputypes.VertexFormatUint32,
	gpu.VertexFormatUint32x2:     gputypes.VertexFormatUint32x2,
	gpu.VertexFormatUint32x3:     gputypes.VertexFormatUint32x3,
	gpu.VertexFormatUint32x4:     gputypes.VertexFormatUint32x4,
	gpu.VertexFormatUint8x4Unorm: gputypes.VertexFormatUnorm8x4,
}

func vertexBuffers(buffers []gpu.VertexBufferLayout) []gputypes.VertexBufferLayout {
	result := make([]gputypes.VertexBufferLayout, len(buffers))
	for i, buf := range buffers {
		stepMode := gputypes.VertexStepModeVertex
		if buf.StepMode == gpu.StepInstance {
			stepMode = gputypes.VertexStepModeInstance
		}
		slot := gputypes.VertexBufferLayout{ArrayStride: uint64(buf.ArrayStride), StepMode: stepMode,
			Attributes: make([]gputypes.VertexAttribute, len(buf.Attributes))}
		for n, attr := range buf.Attributes {
			slot.Attributes[n] = gputypes.VertexAttribute{Format: vertexFormats[attr.Format],
				Offset: uint64(attr.Offset), ShaderLocation: uint32(attr.ShaderLocation)}
		}
		result[i] = slot
	}
	return result
}

var blendFactors = map[gpu.BlendFactor]gputypes.BlendFactor{
	gpu.BlendZero:             gputypes.BlendFactorZero,
	gpu.BlendOne:              gputypes.BlendFactorOne,
	gpu.BlendSrcAlpha:         gputypes.BlendFactorSrcAlpha,
	gpu.BlendOneMinusSrcAlpha: gputypes.BlendFactorOneMinusSrcAlpha,
	gpu.BlendDstAlpha:         gputypes.BlendFactorDstAlpha,
	gpu.BlendOneMinusDstAlpha: gputypes.BlendFactorOneMinusDstAlpha,
	gpu.BlendDst:              gputypes.BlendFactorDst,
}

var blendOps = map[gpu.BlendOp]gputypes.BlendOperation{
	gpu.BlendOpAdd:             gputypes.BlendOperationAdd,
	gpu.BlendOpSubtract:        gputypes.BlendOperationSubtract,
	gpu.BlendOpReverseSubtract: gputypes.BlendOperationReverseSubtract,
	gpu.BlendOpMin:             gputypes.BlendOperationMin,
	gpu.BlendOpMax:             gputypes.BlendOperationMax,
}

func blendComponent(c gpu.BlendComponent) gputypes.BlendComponent {
	return gputypes.BlendComponent{SrcFactor: blendFactors[c.SrcFactor], DstFactor: blendFactors[c.DstFactor],
		Operation: blendOps[c.Operation]}
}

func colorTargets(targets []gpu.ColorTargetState) []gputypes.ColorTargetState {
	result := make([]gputypes.ColorTargetState, len(targets))
	for i, target := range targets {
		mask := gputypes.ColorWriteMask(target.WriteMask)
		if mask == 0 {
			mask = gputypes.ColorWriteMaskAll
		}
		result[i] = gputypes.ColorTargetState{Format: textureFormat(target.Format), WriteMask: mask}
		if target.Blend != nil {
			result[i].Blend = &gputypes.BlendState{Color: blendComponent(target.Blend.Color),
				Alpha: blendComponent(target.Blend.Alpha)}
		}
	}
	return result
}

var loadOps = map[gpu.LoadOp]gputypes.LoadOp{
	gpu.LoadOpLoad:  gputypes.LoadOpLoad,
	gpu.LoadOpClear: gputypes.LoadOpClear,
}

var storeOps = map[gpu.StoreOp]gputypes.StoreOp{
	gpu.StoreOpStore:   gputypes.StoreOpStore,
	gpu.StoreOpDiscard: gputypes.StoreOpDiscard,
}
