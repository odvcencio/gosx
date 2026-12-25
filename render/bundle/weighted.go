package bundle

import (
	"fmt"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// weightedLayer draws the see-through meshes without sorting them (WBOIT, McGuire
// and Bavoil 2013). One pass adds up their weighted colors and multiplies what each
// lets through. A second lays the average over the scene. Surfaces that cross each
// other then blend, where sorting would put one mesh in front of the other.
type weightedLayer struct {
	weighted         litVariant
	weightedActive   bool
	weightedTargets  [2]gpu.Texture // the sums, then what the surfaces let through
	weightedViews    [2]gpu.TextureView
	weightedSize     [2]int
	weightedColors   [3]gpu.RenderPassColorAttachment
	weightedDepth    gpu.RenderPassDepthStencilAttachment
	weightedOver     [1]gpu.RenderPassColorAttachment
	weightedPipeline gpu.RenderPipeline
	weightedGroup    gpu.BindGroup
	weightedUniform  gpu.Buffer
	weightedOpacity  float32 // the one that the buffer holds
}

// weightedWGSL is a further entry point for the lit shaders. The weights are those of
// the browser: near and solid surfaces count more. scene.staticParams.zw holds the
// exponent and the scale of the distance.
const weightedWGSL = `
struct WeightedOut {
  @location(0) sum : vec4<f32>,
  @location(1) pickId : u32,
  @location(2) through : vec4<f32>,
};

@fragment
fn fs_weighted(in : VSOut, @builtin(front_facing) frontFacing : bool) -> WeightedOut {
  let shaded = shadeSurface(in, frontFacing); // premultiplied
  let a = shaded.color.a;
  let far = clamp(length(in.worldPos - scene.cameraPos.xyz) * scene.staticParams.w * 0.01, 0.0, 1.0);
  let solid = min(1.0, a * 10.0) + 0.01;
  // A bright surface gets a smaller weight, so that the sum of four fits a half float.
  let brightest = max(shaded.color.r, max(shaded.color.g, shaded.color.b));
  let most = min(3000.0, 16000.0 / max(brightest, 1.0));
  let weight = clamp(a * solid * solid * solid * 10000.0 * pow(max(0.05, 1.0 - far * 0.9), scene.staticParams.z), 0.01, most);
  var out : WeightedOut;
  out.sum = vec4<f32>(shaded.color.rgb * weight, a * weight);
  out.pickId = shaded.pickId;
  out.through = vec4<f32>(a);
  return out;
}
`

const weightedOverWGSL = `
@group(0) @binding(0) var sums : texture_2d<f32>;
@group(0) @binding(1) var through : texture_2d<f32>;
@group(0) @binding(2) var<uniform> opacity : vec4<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(f32((vid << 1u) & 2u) * 2.0 - 1.0, f32(vid & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let sum = clamp(textureLoad(sums, px, 0), vec4<f32>(0.0), vec4<f32>(65000.0));
  let passed = textureLoad(through, px, 0).r;
  if (passed >= 0.9999 || sum.a <= 1e-5) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(sum.rgb / sum.a, (1.0 - passed) * opacity.x);
}
`

func weightedEffect(effects []engine.RenderPostEffect) int {
	for i := range effects {
		if isPostEffect(effects[i], "wboit") {
			return i
		}
	}
	return -1
}

// weightedSettings are the exponent of the weights and the scale of the distance.
func weightedSettings(effects []engine.RenderPostEffect) (power, scale float32) {
	i := weightedEffect(effects)
	if i < 0 {
		return 0, 0
	}
	return postSetting(effects[i], "weightPower", 3, 0.5, 8), postSetting(effects[i], "depthScale", 1, 0.001, 1e6)
}

// prepareWeighted builds the passes when a scene asks for them and has a see-through
// mesh. Additive meshes need no order and stay in the main pass.
func (r *Renderer) prepareWeighted(b engine.RenderBundle, width, height int) error {
	i := weightedEffect(b.PostEffects)
	r.weightedActive = i >= 0 && r.collectBlended(b, mat4{}, false) > 0
	if i < 0 {
		if r.weightedTargets[0] != nil {
			r.dropWeightedTargets()
		}
		return nil
	}
	if !r.weightedActive {
		return nil
	}
	describe := func(d *gpu.RenderPipelineDesc) {
		add := gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOne, Operation: gpu.BlendOpAdd}
		pass := gpu.BlendComponent{SrcFactor: gpu.BlendZero, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd}
		d.Fragment.EntryPoint = "fs_weighted"
		d.Fragment.Targets = []gpu.ColorTargetState{
			{Format: gpu.FormatRGBA16Float, Blend: &gpu.BlendState{Color: add, Alpha: add}, WriteMask: gpu.ColorWriteAll},
			{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
			{Format: gpu.FormatRGBA8Unorm, Blend: &gpu.BlendState{Color: pass, Alpha: pass}, WriteMask: gpu.ColorWriteAll},
		}
		d.DepthStencil.DepthWriteEnabled = false
		d.DepthStencil.DepthCompare = gpu.CompareLessEqual
	}
	if !r.litVariantReady(&r.weighted, "weighted", describe) {
		r.weightedActive = false // the main pass sorts the meshes meanwhile
		return nil
	}
	if err := r.ensureLitVariant(&r.weighted, "weighted", describe); err != nil {
		return err
	}
	if err := r.bindLitVariant(&r.weighted, "weighted", b.Environment, b.EnvironmentProbes); err != nil {
		return err
	}
	if err := r.ensureWeightedOver(); err != nil {
		return err
	}
	if opacity := postSetting(b.PostEffects[i], "opacity", 1, 0, 1); opacity != r.weightedOpacity {
		var data [16]byte
		putFloat32s(data[:], []float32{opacity})
		r.device.Queue().WriteBuffer(r.weightedUniform, 0, data[:])
		r.weightedOpacity = opacity
	}
	return r.ensureWeightedTargets(width, height)
}

func (r *Renderer) ensureWeightedOver() error {
	if r.weightedPipeline == nil {
		const label = "bundle.weighted.over"
		shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: weightedOverWGSL, Label: label})
		if err != nil {
			return fmt.Errorf("bundle.weighted: %w", err)
		}
		over := &gpu.BlendState{
			Color: gpu.BlendComponent{SrcFactor: gpu.BlendSrcAlpha, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd},
			Alpha: gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd},
		}
		if r.weightedPipeline, err = r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
			Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
			Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main",
				Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, Blend: over, WriteMask: gpu.ColorWriteAll}}},
			Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
			AutoLayout: true,
			Label:      label,
		}); err != nil {
			return fmt.Errorf("bundle.weighted: %w", err)
		}
	}
	if r.weightedUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: 16, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.weighted.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.weighted: %w", err)
		}
		r.weightedUniform, r.weightedOpacity = buffer, 0 // as in a new buffer
	}
	return nil
}

func (r *Renderer) ensureWeightedTargets(width, height int) error {
	if r.weightedGroup != nil && r.weightedSize == [2]int{width, height} {
		return nil
	}
	r.dropWeightedTargets()
	for i, format := range [...]gpu.TextureFormat{gpu.FormatRGBA16Float, gpu.FormatRGBA8Unorm} {
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: width, Height: height, Format: format,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.weighted.target"})
		if err != nil {
			return fmt.Errorf("bundle.weighted: %w", err)
		}
		r.weightedTargets[i], r.weightedViews[i] = texture, texture.CreateView()
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.weightedPipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
		{Binding: 0, TextureView: r.weightedViews[0]}, {Binding: 1, TextureView: r.weightedViews[1]},
		{Binding: 2, Buffer: r.weightedUniform, Size: 16},
	}, Label: "bundle.weighted.bg"})
	if err != nil {
		return fmt.Errorf("bundle.weighted: %w", err)
	}
	r.weightedGroup, r.weightedSize = group, [2]int{width, height}
	return nil
}

// recordWeighted draws the see-through meshes over the finished main pass. They still
// go from far to near, so that the nearest one gives the pick ID.
func (r *Renderer) recordWeighted(enc gpu.CommandEncoder, b engine.RenderBundle, viewProj mat4, depthView gpu.TextureView) error {
	if !r.weightedActive || r.collectBlended(b, viewProj, false) == 0 {
		return nil
	}
	clear := gpu.Color{R: 1, G: 1, B: 1, A: 1}
	r.weightedColors = [3]gpu.RenderPassColorAttachment{
		{View: r.weightedViews[0], LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore},
		{View: r.idBufferView, LoadOp: gpu.LoadOpLoad, StoreOp: gpu.StoreOpStore},
		{View: r.weightedViews[1], LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore, ClearValue: clear},
	}
	r.weightedDepth = gpu.RenderPassDepthStencilAttachment{View: depthView, DepthLoadOp: gpu.LoadOpLoad, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.weightedColors[:], DepthStencilAttachment: &r.weightedDepth, Label: "bundle.weighted"})
	err := r.drawBlended(pass, b, r.blendedDraws, &r.weighted)
	pass.End()
	if err != nil {
		return err
	}
	r.weightedOver[0] = gpu.RenderPassColorAttachment{View: r.hdrView, LoadOp: gpu.LoadOpLoad, StoreOp: gpu.StoreOpStore}
	pass = enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.weightedOver[:], Label: "bundle.weighted.over"})
	pass.SetPipeline(r.weightedPipeline)
	pass.SetBindGroup(0, r.weightedGroup)
	pass.Draw(3, 1, 0, 0)
	pass.End()
	return nil
}

func (r *Renderer) dropWeightedTargets() {
	if r.weightedGroup != nil {
		r.weightedGroup.Destroy()
		r.weightedGroup = nil
	}
	for i, texture := range r.weightedTargets {
		if texture != nil {
			texture.Destroy()
		}
		r.weightedTargets[i], r.weightedViews[i] = nil, nil
	}
}

func (r *Renderer) destroyWeighted() {
	r.dropWeightedTargets()
	r.weighted.destroy()
	if r.weightedPipeline != nil {
		r.weightedPipeline.Destroy()
	}
	if r.weightedUniform != nil {
		r.weightedUniform.Destroy()
	}
	r.weightedLayer = weightedLayer{}
}
