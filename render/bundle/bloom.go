package bundle

import (
	_ "embed"
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const (
	defaultBloomThreshold = 0.8
	defaultBloomIntensity = 0.5
	defaultBloomRadius    = 5.0
	defaultBloomScale     = 0.5
)

// Generated from the same Selena post sources as the browser shaders.
//
//go:embed bloom-bright.wgsl
var brightPassWGSL string

// blurWGSL is a 1D Gaussian used for both the horizontal and vertical blur
// passes. The uniform holds what bloomBlur returns and which axis to read along.
const blurWGSL = `
struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

struct BlurUniforms {
  params : vec4<f32>, // .xy = one step in normalized UV space, .z = spread in steps, .w = scale of the weights
};

@group(0) @binding(0) var srcTexture : texture_2d<f32>;
@group(0) @binding(1) var srcSampler : sampler;
@group(0) @binding(2) var<uniform> blur : BlurUniforms;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> VSOut {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  var uv = array<vec2<f32>, 3>(
    vec2<f32>(0.0, 1.0),
    vec2<f32>(2.0, 1.0),
    vec2<f32>(0.0, -1.0),
  );
  var out : VSOut;
  out.pos = vec4<f32>(p[vid], 0.0, 1.0);
  out.uv  = uv[vid];
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  // Each turn reads two neighbouring texels on each side with one filtered
  // read, so no texel is left out.
  let sigma = blur.params.z;
  let scale = blur.params.w;
  var sum = textureSampleLevel(srcTexture, srcSampler, in.uv, 0.0).rgb * scale;
  let pairs = i32(ceil(sigma * 1.25));
  for (var i = 0; i < pairs; i = i + 1) {
    let at = f32(2 * i) + vec2<f32>(1.0, 2.0);
    let weights = exp(at * at / (-2.0 * sigma * sigma));
    let weight = weights.x + weights.y;
    let off = blur.params.xy * (at.x + weights.y / weight);
    sum = sum + (textureSampleLevel(srcTexture, srcSampler, in.uv + off, 0.0).rgb + textureSampleLevel(srcTexture, srcSampler, in.uv - off, 0.0).rgb) * (weight * scale);
  }
  return vec4<f32>(sum, 1.0);
}
`

//go:embed compose-present.wgsl
var composePresentWGSL string

// bloomResources holds the state for the bloom chain — two ping-pong
// half-res render targets, their views, per-pass bind groups, and the tiny
// blur uniforms.
type bloomResources struct {
	width, height               int
	surfaceWidth, surfaceHeight int
	texA, texB                  gpu.Texture
	viewA, viewB                gpu.TextureView

	brightBindGrp gpu.BindGroup // reads HDR → writes texA
	blurHBindGrp  gpu.BindGroup // reads texA → writes texB
	blurVBindGrp  gpu.BindGroup // reads texB → writes texA

	paramsUniform  gpu.Buffer // threshold/intensity/scale shared by bloom + present
	presentUniform gpu.Buffer // tone-map mode/exposure used by the compose pass
	blurHUniform   gpu.Buffer // horizontal texel-offset uniform
	blurVUniform   gpu.Buffer // vertical texel-offset uniform

	// Last value written to each uniform above. The caches live here so a
	// rebuilt bloom chain starts with them invalid.
	paramsCache  vec4Cache
	presentCache [12]float32
	presentValid bool
	blurHCache   vec4Cache
	blurVCache   vec4Cache
}

type bloomConfig struct {
	enabled   bool
	threshold float64
	intensity float64
	radius    float64
	scale     float64
}

type toneMapConfig struct {
	mode     string
	exposure float64
	contrast float64
}

// buildBloomPipelines constructs the three bloom pipelines (bright pass +
// two Gaussian blurs). Bind group layouts are captured for later bind group
// creation.
func (r *Renderer) buildBloomPipelines() error {
	if err := r.buildBrightPassPipeline(); err != nil {
		return err
	}
	if err := r.buildBlurPipeline(); err != nil {
		return err
	}
	return nil
}

func (r *Renderer) buildBrightPassPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: brightPassWGSL,
		Label:      "bundle.bloom.bright",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildBrightPassPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vertexMain"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fragmentMain",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll},
			}},
		Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone},
		AutoLayout: true,
		Label:      "bundle.bloom.bright",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildBrightPassPipeline: %w", err)
	}
	r.brightPipeline = pipeline
	r.brightBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

func (r *Renderer) buildBlurPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: blurWGSL,
		Label:      "bundle.bloom.blur",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildBlurPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll},
			}},
		Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone},
		AutoLayout: true,
		Label:      "bundle.bloom.blur",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildBlurPipeline: %w", err)
	}
	r.blurPipeline = pipeline
	r.blurBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

// ensureBloom (re)allocates the bloom chain when the surface resizes. Two
// half-res HDR textures + three bind groups + two tiny uniform buffers are
// rebuilt; the old set is destroyed cleanly.
func (r *Renderer) ensureBloom(surfaceWidth, surfaceHeight int, cfg bloomConfig) error {
	w := max(1, int(float64(surfaceWidth)*cfg.scale))
	h := max(1, int(float64(surfaceHeight)*cfg.scale))

	if r.bloom != nil && r.bloom.width == w && r.bloom.height == h && r.bloom.surfaceWidth == surfaceWidth && r.bloom.surfaceHeight == surfaceHeight {
		return nil
	}

	texA, err := r.device.CreateTexture(gpu.TextureDesc{
		Width: w, Height: h, Format: r.hdrFormat,
		Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
		Label: "bundle.bloom.A",
	})
	if err != nil {
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	texB, err := r.device.CreateTexture(gpu.TextureDesc{
		Width: w, Height: h, Format: r.hdrFormat,
		Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
		Label: "bundle.bloom.B",
	})
	if err != nil {
		texA.Destroy()
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	paramsUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size: 16, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.bloom.params.uniform",
	})
	if err != nil {
		texA.Destroy()
		texB.Destroy()
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	presentUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size: 48, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.present.tonemap.uniform",
	})
	if err != nil {
		texA.Destroy()
		texB.Destroy()
		paramsUniform.Destroy()
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	blurHUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size: 16, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.bloom.blurH.uniform",
	})
	if err != nil {
		texA.Destroy()
		texB.Destroy()
		paramsUniform.Destroy()
		presentUniform.Destroy()
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	blurVUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size: 16, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.bloom.blurV.uniform",
	})
	if err != nil {
		texA.Destroy()
		texB.Destroy()
		paramsUniform.Destroy()
		presentUniform.Destroy()
		blurHUniform.Destroy()
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}

	viewA := texA.CreateView()
	viewB := texB.CreateView()
	next := &bloomResources{
		width: w, height: h,
		surfaceWidth: surfaceWidth, surfaceHeight: surfaceHeight,
		texA:           texA,
		texB:           texB,
		viewA:          viewA,
		viewB:          viewB,
		paramsUniform:  paramsUniform,
		presentUniform: presentUniform,
		blurHUniform:   blurHUniform,
		blurVUniform:   blurVUniform,
	}

	brightBG, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.brightBGLayout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: r.hdrView},
			{Binding: 1, Sampler: r.presentSampler},
			{Binding: 4, Buffer: paramsUniform, Size: 16},
		},
		Label: "bundle.bloom.bright.bg",
	})
	if err != nil {
		destroyBloomResources(next)
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	next.brightBindGrp = brightBG
	blurHBG, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.blurBGLayout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: viewA},
			{Binding: 1, Sampler: r.presentSampler},
			{Binding: 2, Buffer: blurHUniform, Size: 16},
		},
		Label: "bundle.bloom.blurH.bg",
	})
	if err != nil {
		destroyBloomResources(next)
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	next.blurHBindGrp = blurHBG
	blurVBG, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.blurBGLayout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: viewB},
			{Binding: 1, Sampler: r.presentSampler},
			{Binding: 2, Buffer: blurVUniform, Size: 16},
		},
		Label: "bundle.bloom.blurV.bg",
	})
	if err != nil {
		destroyBloomResources(next)
		return fmt.Errorf("bundle.ensureBloom: %w", err)
	}
	next.blurVBindGrp = blurVBG

	// Rebuild the compose present bind group to reference the new viewA.
	bg, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.presentBGLayout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: r.hdrView},
			{Binding: 1, Sampler: r.presentSampler},
			{Binding: 4, Buffer: presentUniform, Size: 48},
			{Binding: 5, TextureView: viewA},
			{Binding: 6, Sampler: r.presentSampler},
		},
		Label: "bundle.present.compose.bg",
	})
	if err != nil {
		destroyBloomResources(next)
		return fmt.Errorf("bundle.ensureBloom (compose bg): %w", err)
	}
	if r.bloom != nil {
		destroyBloomResources(r.bloom)
	}
	if r.presentBindGrp != nil {
		r.presentBindGrp.Destroy()
	}
	r.bloom = next
	r.presentBindGrp = bg
	r.brightSourceKey, r.presentSourceKey = "hdr", "hdr"
	return nil
}

// ensureBrightSource makes the bright pass read source.
func (r *Renderer) ensureBrightSource(source gpu.TextureView, key string) error {
	if r.brightSourceKey == key && r.bloom.brightBindGrp != nil {
		return nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.brightBGLayout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: source},
			{Binding: 1, Sampler: r.presentSampler},
			{Binding: 4, Buffer: r.bloom.paramsUniform, Size: 16},
		},
		Label: "bundle.bloom.bright.bg",
	})
	if err != nil {
		return fmt.Errorf("bundle.ensureBrightSource: %w", err)
	}
	if r.bloom.brightBindGrp != nil {
		r.bloom.brightBindGrp.Destroy()
	}
	r.bloom.brightBindGrp, r.brightSourceKey = group, key
	return nil
}

// ensurePresentSource makes the present pass read source.
func (r *Renderer) ensurePresentSource(source gpu.TextureView, key string) error {
	if r.presentSourceKey == key && r.presentBindGrp != nil {
		return nil
	}
	group, err := r.composeGroup(r.presentBGLayout, source, r.bloom.presentUniform, "bundle.present.compose.bg")
	if err != nil {
		return err
	}
	if r.presentBindGrp != nil {
		r.presentBindGrp.Destroy()
	}
	r.presentBindGrp, r.presentSourceKey = group, key
	return nil
}

// composeGroup binds source and the bloom image for composePresentWGSL.
func (r *Renderer) composeGroup(layout gpu.BindGroupLayout, source gpu.TextureView, uniform gpu.Buffer, label string) (gpu.BindGroup, error) {
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: layout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: source},
			{Binding: 1, Sampler: r.presentSampler},
			{Binding: 4, Buffer: uniform, Size: 48},
			{Binding: 5, TextureView: r.bloom.viewA},
			{Binding: 6, Sampler: r.presentSampler},
		},
		Label: label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.composeGroup: %w", err)
	}
	return group, nil
}

func resolveBloomConfig(b *engine.RenderBundle) bloomConfig {
	cfg := bloomConfig{
		threshold: defaultBloomThreshold,
		intensity: 0,
		radius:    defaultBloomRadius,
		scale:     defaultBloomScale,
	}
	for _, effect := range b.PostEffects {
		if !strings.EqualFold(strings.TrimSpace(effect.Kind), "bloom") {
			continue
		}
		// The native pass has no separate specular attachment yet. Never
		// substitute total scene radiance for an explicitly selected lobe.
		if strings.EqualFold(strings.TrimSpace(effect.Source), "specular") {
			continue
		}
		cfg.enabled = true
		cfg.threshold = bloomEffectNumber(effect, "threshold", defaultBloomThreshold)
		cfg.intensity = bloomEffectNumber(effect, "intensity", defaultBloomIntensity, "strength")
		cfg.radius = bloomEffectNumber(effect, "radius", defaultBloomRadius)
		cfg.scale = bloomEffectNumber(effect, "scale", defaultBloomScale)
		if cfg.scale <= 0 || cfg.scale > 1 {
			cfg.scale = defaultBloomScale
		}
		return cfg
	}
	return cfg
}

func bloomEffectNumber(effect engine.RenderPostEffect, name string, fallback float64, aliases ...string) float64 {
	var direct float64
	switch name {
	case "threshold":
		direct = effect.Threshold
	case "intensity":
		direct = effect.Intensity
	case "radius":
		direct = effect.Radius
	case "scale":
		direct = effect.Scale
	}
	if direct > 0 {
		return direct
	}
	for _, key := range append([]string{name}, aliases...) {
		if value, ok := effect.Params[key]; ok && value > 0 {
			return value
		}
	}
	return fallback
}

func isToneMapEffect(effect engine.RenderPostEffect) bool {
	switch strings.ToLower(strings.TrimSpace(effect.Kind)) {
	case "tonemapping", "tonemap", "tone-mapping":
		return true
	}
	return false
}

func resolveToneMapConfig(b *engine.RenderBundle) toneMapConfig {
	cfg := toneMapConfig{
		mode:     strings.TrimSpace(b.Environment.ToneMapping),
		exposure: b.Environment.Exposure,
		contrast: 1,
	}
	if cfg.mode == "" {
		cfg.mode = "aces"
	}
	if cfg.exposure <= 0 {
		cfg.exposure = 1
	}
	for _, effect := range b.PostEffects {
		if !isToneMapEffect(effect) {
			continue
		}
		if strings.TrimSpace(effect.Mode) != "" {
			cfg.mode = strings.TrimSpace(effect.Mode)
		}
		if value, ok := effect.Params["exposure"]; ok && value > 0 {
			cfg.exposure = value
		}
		if value, ok := effect.Params["contrast"]; ok && value > 0 {
			cfg.contrast = value
		}
		return cfg
	}
	return cfg
}

func (r *Renderer) configureBloom(cfg bloomConfig) {
	if r.bloom == nil {
		return
	}
	intensity := cfg.intensity
	if !cfg.enabled {
		intensity = 0
	}
	r.writeVec4IfChanged(&r.bloom.paramsCache, r.bloom.paramsUniform,
		float32(cfg.threshold), float32(intensity), float32(cfg.scale), 0)

	step, sigma, weight := bloomBlur(cfg.radius)
	r.writeVec4IfChanged(&r.bloom.blurHCache, r.bloom.blurHUniform, step/float32(r.bloom.width), 0, sigma, weight)
	r.writeVec4IfChanged(&r.bloom.blurVCache, r.bloom.blurVUniform, 0, step/float32(r.bloom.height), sigma, weight)
}

// bloomBlur is the Gaussian of the blur, the same as sceneBloomBlur in the
// browser: a spread of 0.63 times the radius in texels of the bloom image, read
// up to 2.5 times the spread. A spread above 24 texels takes longer steps
// instead of more reads. It returns the step, the spread in steps and the
// weight that makes the reads add up to 1.
func bloomBlur(radius float64) (step, sigma, weight float32) {
	spread := math.Max(0.3, 0.63*radius)
	wide := math.Max(1, spread/24)
	s := float32(spread / wide)
	total := 1.0
	for i := 2 * int(math.Ceil(float64(s*1.25))); i > 0; i-- {
		total += 2 * det.Exp(-float64(i*i)/(2*float64(s)*float64(s)))
	}
	return float32(wide), s, float32(1 / total)
}

// encodesSRGB reports whether the present pass encodes linear light for display.
func (r *Renderer) encodesSRGB() bool {
	return r.srgbColors && (r.surfaceFormat == gpu.FormatBGRA8Unorm || r.surfaceFormat == gpu.FormatRGBA8Unorm)
}

// configureToneMap sets up the present pass. It copies the image when the
// materials or a pass in front of it already wrote screen color.
func (r *Renderer) configureToneMap(cfg toneMapConfig, done, bloom bool) {
	if r.bloom == nil || r.bloom.presentUniform == nil {
		return
	}
	next := r.composeParams(cfg, bloom, done)
	if r.bloom.presentValid && r.bloom.presentCache == next {
		return
	}
	r.bloom.presentCache, r.bloom.presentValid = next, true
	r.device.Queue().WriteBuffer(r.bloom.presentUniform, 0, float32sToBytes(next[:]))
}

// composeParams packs the uniform block of composePresentWGSL. done leaves the
// tone curve and the encoding out, bloom adds the bloom image.
func (r *Renderer) composeParams(cfg toneMapConfig, bloom, done bool) [12]float32 {
	exposure, contrast := cfg.exposure, cfg.contrast
	if exposure <= 0 || done {
		exposure = 1
	}
	if contrast <= 0 {
		contrast = 1
	}
	glow := r.bloom.paramsCache.value
	if !bloom {
		glow[1] = 0
	}
	var encodeSRGB float32
	if r.encodesSRGB() && !done {
		encodeSRGB = 1
	}
	if done {
		cfg.mode = "none"
	}
	return [12]float32{glow[0], glow[1], glow[2], glow[3],
		toneMapModeCode(cfg.mode), float32(exposure), float32(contrast), 0,
		encodeSRGB, 1, 1, 0} // display encoding, clamp negative inputs, opaque alpha
}

// recordBloomPasses runs the three bloom passes between the main HDR pass
// and the present pass. All passes render into half-resolution targets
// (bloom.texA / bloom.texB) and each pipeline only needs a single fullscreen
// triangle draw — ~1-2 ms on commodity hardware.
func (r *Renderer) recordBloomPasses(enc gpu.CommandEncoder) {
	if r.bloom == nil {
		return
	}
	// 1) Bright pass — HDR → bloom.texA.
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: r.postColorAttachments(postSlotBloomBright, r.bloom.viewA),
		Label:            "bundle.bloom.bright",
	})
	pass.SetPipeline(r.brightPipeline)
	pass.SetBindGroup(0, r.bloom.brightBindGrp)
	pass.Draw(3, 1, 0, 0)
	pass.End()

	// 2) Horizontal blur — bloom.texA → bloom.texB.
	pass = enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: r.postColorAttachments(postSlotBloomBlurH, r.bloom.viewB),
		Label:            "bundle.bloom.blurH",
	})
	pass.SetPipeline(r.blurPipeline)
	pass.SetBindGroup(0, r.bloom.blurHBindGrp)
	pass.Draw(3, 1, 0, 0)
	pass.End()

	// 3) Vertical blur — bloom.texB → bloom.texA (the present pass reads A).
	pass = enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: r.postColorAttachments(postSlotBloomBlurV, r.bloom.viewA),
		Label:            "bundle.bloom.blurV",
	})
	pass.SetPipeline(r.blurPipeline)
	pass.SetBindGroup(0, r.bloom.blurVBindGrp)
	pass.Draw(3, 1, 0, 0)
	pass.End()
}

func destroyBloomResources(b *bloomResources) {
	if b == nil {
		return
	}
	if b.texA != nil {
		b.texA.Destroy()
	}
	if b.texB != nil {
		b.texB.Destroy()
	}
	if b.paramsUniform != nil {
		b.paramsUniform.Destroy()
	}
	if b.presentUniform != nil {
		b.presentUniform.Destroy()
	}
	if b.blurHUniform != nil {
		b.blurHUniform.Destroy()
	}
	if b.blurVUniform != nil {
		b.blurVUniform.Destroy()
	}
	if b.brightBindGrp != nil {
		b.brightBindGrp.Destroy()
	}
	if b.blurHBindGrp != nil {
		b.blurHBindGrp.Destroy()
	}
	if b.blurVBindGrp != nil {
		b.blurVBindGrp.Destroy()
	}
}
