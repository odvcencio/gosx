package bundle

import (
	"fmt"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

type nativePostFXKind int

const (
	nativePostFXSSAO nativePostFXKind = iota + 1
	nativePostFXDOF
	nativePostFXVignette
	nativePostFXColorGrade
	nativePostFXDecals
	nativePostFXContacts
	nativePostFXRays
	nativePostFXMotionBlur
	nativePostFXSharpen
	nativePostFXGrain
	nativePostFXCustom
	nativePostFXReflections
	nativePostFXOcclusion
	nativePostFXEdges     // FXAA in front of sharpen and grain, see finish.go
	nativePostFXToneCurve // stands for the tone curve, see tone_order.go
)

type nativePostFXEffect struct {
	// order is the place in RenderBundle.PostEffects.
	order      int
	kind       nativePostFXKind
	intensity  float64
	radius     float64
	bias       float64
	focus      float64
	aperture   float64
	maxBlur    float64
	exposure   float64
	contrast   float64
	saturation float64
	// Custom post fields (nativePostFXCustom only).
	customName  string
	customWGSL  string
	customLabel string
}

// Exact keys distinguish shaders that share a name and a common source prefix.
type nativePostKey struct{ name, source string }

type nativeCustomPostResources struct {
	keep     bool
	pipeline gpu.RenderPipeline
	bgLayout gpu.BindGroupLayout
}

type nativePostFXResources struct {
	width, height int
	tex           gpu.Texture
	view          gpu.TextureView

	ssaoUniform       gpu.Buffer
	dofUniform        gpu.Buffer
	vignetteUniform   gpu.Buffer
	colorGradeUniform gpu.Buffer

	// Last value written to each uniform above. The caches live here so a
	// rebuilt post-FX chain starts with them invalid.
	ssaoCache       vec4Cache
	dofCache        vec4Cache
	vignetteCache   vec4Cache
	colorGradeCache vec4Cache

	ssaoFromHDR           gpu.BindGroup
	ssaoFromScratch       gpu.BindGroup
	dofFromHDR            gpu.BindGroup
	dofFromScratch        gpu.BindGroup
	vignetteFromHDR       gpu.BindGroup
	vignetteFromScratch   gpu.BindGroup
	colorGradeFromHDR     gpu.BindGroup
	colorGradeFromScratch gpu.BindGroup

	// Identity of the inputs the groups above were built from. When all four
	// still match, the chain is up to date and a rebuild is skipped.
	lastHDRView     gpu.TextureView
	lastScratchView gpu.TextureView
	lastDepthView   gpu.TextureView
	lastSampler     gpu.Sampler
}

const ssaoWGSL = `
struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@group(0) @binding(0) var srcTexture : texture_2d<f32>;
@group(0) @binding(1) var srcSampler : sampler;
@group(0) @binding(2) var depthTexture : texture_depth_2d;

struct SSAOUniforms {
  params : vec4<f32>, // x=radius pixels, y=intensity, z=bias
};
@group(0) @binding(3) var<uniform> ssao : SSAOUniforms;

fn depthAt(uv : vec2<f32>) -> f32 {
  let dims = vec2<i32>(textureDimensions(depthTexture));
  let xy = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return textureLoad(depthTexture, xy, 0);
}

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
  out.uv = uv[vid];
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  let dims = vec2<f32>(textureDimensions(srcTexture, 0));
  let inv = 1.0 / max(dims, vec2<f32>(1.0, 1.0));
  let color = textureSample(srcTexture, srcSampler, in.uv).rgb;
  let centerDepth = depthAt(in.uv);
  let radius = max(ssao.params.x, 1.0);
  let intensity = max(ssao.params.y, 0.0);
  let bias = max(ssao.params.z, 0.0);
  var occlusion = 0.0;
  let offsets = array<vec2<f32>, 8>(
    vec2<f32>( 1.0,  0.0),
    vec2<f32>(-1.0,  0.0),
    vec2<f32>( 0.0,  1.0),
    vec2<f32>( 0.0, -1.0),
    vec2<f32>( 0.707,  0.707),
    vec2<f32>(-0.707,  0.707),
    vec2<f32>( 0.707, -0.707),
    vec2<f32>(-0.707, -0.707),
  );
  for (var i = 0; i < 8; i = i + 1) {
    let sampleDepth = depthAt(in.uv + offsets[i] * inv * radius);
    occlusion = occlusion + select(0.0, 1.0, sampleDepth < centerDepth - bias);
  }
  occlusion = clamp(occlusion / 8.0 * intensity, 0.0, 0.85);
  return vec4<f32>(color * (1.0 - occlusion), 1.0);
}
`

const dofWGSL = `
struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@group(0) @binding(0) var srcTexture : texture_2d<f32>;
@group(0) @binding(1) var srcSampler : sampler;
@group(0) @binding(2) var depthTexture : texture_depth_2d;

struct DOFUniforms {
  params : vec4<f32>, // x=focus depth, y=aperture, z=max blur pixels
};
@group(0) @binding(3) var<uniform> dof : DOFUniforms;

fn depthAt(uv : vec2<f32>) -> f32 {
  let dims = vec2<i32>(textureDimensions(depthTexture));
  let xy = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return textureLoad(depthTexture, xy, 0);
}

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
  out.uv = uv[vid];
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  let dims = vec2<f32>(textureDimensions(srcTexture, 0));
  let inv = 1.0 / max(dims, vec2<f32>(1.0, 1.0));
  let depth = depthAt(in.uv);
  let focusDepth = clamp(dof.params.x, 0.0, 1.0);
  let aperture = max(dof.params.y, 0.0);
  let maxBlur = max(dof.params.z, 0.0);
  let blur = clamp(abs(depth - focusDepth) * aperture * maxBlur, 0.0, maxBlur);
  var color = textureSample(srcTexture, srcSampler, in.uv).rgb * 0.22;
  color = color + textureSample(srcTexture, srcSampler, in.uv + inv * vec2<f32>( blur, 0.0)).rgb * 0.14;
  color = color + textureSample(srcTexture, srcSampler, in.uv + inv * vec2<f32>(-blur, 0.0)).rgb * 0.14;
  color = color + textureSample(srcTexture, srcSampler, in.uv + inv * vec2<f32>(0.0,  blur)).rgb * 0.14;
  color = color + textureSample(srcTexture, srcSampler, in.uv + inv * vec2<f32>(0.0, -blur)).rgb * 0.14;
  color = color + textureSample(srcTexture, srcSampler, in.uv + inv * vec2<f32>( blur,  blur)).rgb * 0.11;
  color = color + textureSample(srcTexture, srcSampler, in.uv + inv * vec2<f32>(-blur, -blur)).rgb * 0.11;
  return vec4<f32>(color, 1.0);
}
`

const vignetteWGSL = `
struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@group(0) @binding(0) var srcTexture : texture_2d<f32>;
@group(0) @binding(1) var srcSampler : sampler;
@group(0) @binding(2) var depthTexture : texture_depth_2d;

struct VignetteUniforms {
  params : vec4<f32>, // x=intensity
};
@group(0) @binding(3) var<uniform> vignette : VignetteUniforms;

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
  out.uv = uv[vid];
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  let color = textureSample(srcTexture, srcSampler, in.uv).rgb;
  let center = in.uv - vec2<f32>(0.5, 0.5);
  let dist = length(center);
  let amount = max(vignette.params.x, 0.0);
  let v = 1.0 - smoothstep(0.3, 0.7, dist * amount);
  return vec4<f32>(color * v, 1.0);
}
`

const colorGradeWGSL = `
struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@group(0) @binding(0) var srcTexture : texture_2d<f32>;
@group(0) @binding(1) var srcSampler : sampler;
@group(0) @binding(2) var depthTexture : texture_depth_2d;

struct ColorGradeUniforms {
  params : vec4<f32>, // x=exposure, y=contrast, z=saturation
};
@group(0) @binding(3) var<uniform> grade : ColorGradeUniforms;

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
  out.uv = uv[vid];
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  var color = textureSample(srcTexture, srcSampler, in.uv).rgb;
  color = color * max(grade.params.x, 0.0);
  color = mix(vec3<f32>(0.5, 0.5, 0.5), color, max(grade.params.y, 0.0));
  let gray = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
  color = mix(vec3<f32>(gray, gray, gray), color, max(grade.params.z, 0.0));
  return vec4<f32>(max(color, vec3<f32>(0.0)), 1.0);
}
`

func (r *Renderer) buildNativePostFXPipelines() error {
	if err := r.buildSSAOPipeline(); err != nil {
		return err
	}
	if err := r.buildDOFPipeline(); err != nil {
		return err
	}
	if err := r.buildVignettePipeline(); err != nil {
		return err
	}
	return r.buildColorGradePipeline()
}

func (r *Renderer) buildSSAOPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: ssaoWGSL, Label: "bundle.postfx.ssao"})
	if err != nil {
		return fmt.Errorf("bundle.buildSSAOPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:   gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll}}},
		Primitive: gpu.PrimitiveState{
			Topology: gpu.TopologyTriangleList,
			CullMode: gpu.CullNone,
		},
		AutoLayout: true,
		Label:      "bundle.postfx.ssao",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildSSAOPipeline: %w", err)
	}
	r.ssaoPipeline = pipeline
	r.ssaoBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

func (r *Renderer) buildDOFPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: dofWGSL, Label: "bundle.postfx.dof"})
	if err != nil {
		return fmt.Errorf("bundle.buildDOFPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:   gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll}}},
		Primitive: gpu.PrimitiveState{
			Topology: gpu.TopologyTriangleList,
			CullMode: gpu.CullNone,
		},
		AutoLayout: true,
		Label:      "bundle.postfx.dof",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildDOFPipeline: %w", err)
	}
	r.dofPipeline = pipeline
	r.dofBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

func (r *Renderer) buildVignettePipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: vignetteWGSL, Label: "bundle.postfx.vignette"})
	if err != nil {
		return fmt.Errorf("bundle.buildVignettePipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:   gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll}}},
		Primitive: gpu.PrimitiveState{
			Topology: gpu.TopologyTriangleList,
			CullMode: gpu.CullNone,
		},
		AutoLayout: true,
		Label:      "bundle.postfx.vignette",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildVignettePipeline: %w", err)
	}
	r.vignettePipeline = pipeline
	r.vignetteBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

func (r *Renderer) buildColorGradePipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: colorGradeWGSL, Label: "bundle.postfx.colorGrade"})
	if err != nil {
		return fmt.Errorf("bundle.buildColorGradePipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:   gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll}}},
		Primitive: gpu.PrimitiveState{
			Topology: gpu.TopologyTriangleList,
			CullMode: gpu.CullNone,
		},
		AutoLayout: true,
		Label:      "bundle.postfx.colorGrade",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildColorGradePipeline: %w", err)
	}
	r.colorGradePipeline = pipeline
	r.colorGradeBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

// pruneCustomPostPipelines runs between frames, after submission of any
// commands that use the previous pipelines. Failed compiles follow the same
// lifetime, so a live shader editor cannot accumulate dead source strings.
func (r *Renderer) pruneCustomPostPipelines(effects []nativePostFXEffect) {
	if len(r.customPostCache) == 0 {
		return
	}
	for _, effect := range effects {
		if effect.kind == nativePostFXCustom {
			if res := r.customPostCache[nativePostKey{effect.customName, effect.customWGSL}]; res != nil {
				res.keep = true
			}
		}
	}
	for key, res := range r.customPostCache {
		if res.keep {
			res.keep = false
			continue
		}
		if res.pipeline != nil {
			res.pipeline.Destroy()
		}
		delete(r.customPostCache, key)
	}
}

// A cached entry with no pipeline represents a failed compile.
func (r *Renderer) ensureCustomPostPipeline(effect nativePostFXEffect) *nativeCustomPostResources {
	if r.customPostCache == nil {
		r.customPostCache = make(map[nativePostKey]*nativeCustomPostResources)
	}
	cacheKey := nativePostKey{effect.customName, effect.customWGSL}
	if res := r.customPostCache[cacheKey]; res != nil {
		if res.pipeline == nil {
			return nil
		}
		return res
	}
	res := &nativeCustomPostResources{}
	r.customPostCache[cacheKey] = res

	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: effect.customWGSL,
		Label:      effect.customLabel,
	})
	if err != nil {
		fmt.Printf("[gosx] bundle: custom post pass %q shader failed: %v\n", effect.customName, err)
		return nil
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:   gpu.VertexStageDesc{Module: shader, EntryPoint: "vertexMain"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fragmentMain", Targets: []gpu.ColorTargetState{{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll}}},
		Primitive: gpu.PrimitiveState{
			Topology: gpu.TopologyTriangleList,
			CullMode: gpu.CullNone,
		},
		AutoLayout: true,
		Label:      effect.customLabel,
	})
	shader.Destroy()
	if err != nil {
		fmt.Printf("[gosx] bundle: custom post pass %q pipeline failed: %v\n", effect.customName, err)
		return nil
	}
	res.pipeline = pipeline
	res.bgLayout = pipeline.GetBindGroupLayout(0)
	return res
}

func (r *Renderer) ensureNativePostFX(width, height int, depthView gpu.TextureView) (bool, error) {
	resized := false
	if r.nativePostFX == nil || r.nativePostFX.width != width || r.nativePostFX.height != height {
		destroyNativePostFXResources(r.nativePostFX)
		tex, err := r.device.CreateTexture(gpu.TextureDesc{
			Width:  width,
			Height: height,
			Format: r.hdrFormat,
			Usage:  gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
			Label:  "bundle.nativePostFX.hdr",
		})
		if err != nil {
			return false, fmt.Errorf("bundle.ensureNativePostFX: %w", err)
		}
		ssaoUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  16,
			Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
			Label: "bundle.postfx.ssao.uniform",
		})
		if err != nil {
			tex.Destroy()
			return false, fmt.Errorf("bundle.ensureNativePostFX: %w", err)
		}
		dofUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  16,
			Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
			Label: "bundle.postfx.dof.uniform",
		})
		if err != nil {
			tex.Destroy()
			ssaoUniform.Destroy()
			return false, fmt.Errorf("bundle.ensureNativePostFX: %w", err)
		}
		vignetteUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  16,
			Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
			Label: "bundle.postfx.vignette.uniform",
		})
		if err != nil {
			tex.Destroy()
			ssaoUniform.Destroy()
			dofUniform.Destroy()
			return false, fmt.Errorf("bundle.ensureNativePostFX: %w", err)
		}
		colorGradeUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  16,
			Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
			Label: "bundle.postfx.colorGrade.uniform",
		})
		if err != nil {
			tex.Destroy()
			ssaoUniform.Destroy()
			dofUniform.Destroy()
			vignetteUniform.Destroy()
			return false, fmt.Errorf("bundle.ensureNativePostFX: %w", err)
		}
		r.nativePostFX = &nativePostFXResources{
			width:             width,
			height:            height,
			tex:               tex,
			view:              tex.CreateView(),
			ssaoUniform:       ssaoUniform,
			dofUniform:        dofUniform,
			vignetteUniform:   vignetteUniform,
			colorGradeUniform: colorGradeUniform,
		}
		resized = true
	}
	if err := r.rebuildNativePostFXBindGroups(depthView); err != nil {
		return resized, err
	}
	return resized, nil
}

func (r *Renderer) rebuildNativePostFXBindGroups(depthView gpu.TextureView) error {
	res := r.nativePostFX
	if res == nil {
		return nil
	}
	if res.ssaoFromHDR != nil &&
		res.lastHDRView == r.hdrView &&
		res.lastScratchView == res.view &&
		res.lastDepthView == depthView &&
		res.lastSampler == r.presentSampler {
		return nil
	}
	destroyNativePostFXBindGroups(res)
	var err error
	res.ssaoFromHDR, err = r.createNativePostFXBindGroup(r.ssaoBGLayout, r.hdrView, depthView, res.ssaoUniform, "bundle.postfx.ssao.bg.hdr")
	if err != nil {
		return err
	}
	res.ssaoFromScratch, err = r.createNativePostFXBindGroup(r.ssaoBGLayout, res.view, depthView, res.ssaoUniform, "bundle.postfx.ssao.bg.scratch")
	if err != nil {
		return err
	}
	res.dofFromHDR, err = r.createNativePostFXBindGroup(r.dofBGLayout, r.hdrView, depthView, res.dofUniform, "bundle.postfx.dof.bg.hdr")
	if err != nil {
		return err
	}
	res.dofFromScratch, err = r.createNativePostFXBindGroup(r.dofBGLayout, res.view, depthView, res.dofUniform, "bundle.postfx.dof.bg.scratch")
	if err != nil {
		return err
	}
	res.vignetteFromHDR, err = r.createNativePostFXBindGroup(r.vignetteBGLayout, r.hdrView, nil, res.vignetteUniform, "bundle.postfx.vignette.bg.hdr")
	if err != nil {
		return err
	}
	res.vignetteFromScratch, err = r.createNativePostFXBindGroup(r.vignetteBGLayout, res.view, nil, res.vignetteUniform, "bundle.postfx.vignette.bg.scratch")
	if err != nil {
		return err
	}
	res.colorGradeFromHDR, err = r.createNativePostFXBindGroup(r.colorGradeBGLayout, r.hdrView, nil, res.colorGradeUniform, "bundle.postfx.colorGrade.bg.hdr")
	if err != nil {
		return err
	}
	res.colorGradeFromScratch, err = r.createNativePostFXBindGroup(r.colorGradeBGLayout, res.view, nil, res.colorGradeUniform, "bundle.postfx.colorGrade.bg.scratch")
	if err != nil {
		return err
	}
	res.lastHDRView = r.hdrView
	res.lastScratchView = res.view
	res.lastDepthView = depthView
	res.lastSampler = r.presentSampler
	return nil
}

// createNativePostFXBindGroup builds one post-FX bind group. Binding 2
// (depth) is included only when depth is non-nil: only the SSAO and DOF
// shaders read it, so the vignette and color-grade automatic layouts do
// not contain it and a group supplying it would be incompatible.
func (r *Renderer) createNativePostFXBindGroup(layout gpu.BindGroupLayout, source, depth gpu.TextureView, uniform gpu.Buffer, label string) (gpu.BindGroup, error) {
	entries := []gpu.BindGroupEntry{
		{Binding: 0, TextureView: source},
		{Binding: 1, Sampler: r.presentSampler},
	}
	if depth != nil {
		entries = append(entries, gpu.BindGroupEntry{Binding: 2, TextureView: depth})
	}
	entries = append(entries, gpu.BindGroupEntry{Binding: 3, Buffer: uniform, Size: 16})
	bg, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  layout,
		Entries: entries,
		Label:   label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.createNativePostFXBindGroup: %w", err)
	}
	return bg, nil
}

// nativePostEffectKind returns the canonical name of a post effect that the
// native renderer runs, or "" for an effect it has no pass for.
// TestEveryPostEffectKindRunsOrIsReported checks it against the scene package.
func nativePostEffectKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "ssao":
		return "ssao"
	case "dof":
		return "dof"
	case "decals":
		return "decals"
	case "contactshadows":
		return "contactshadows"
	case "vignette":
		return "vignette"
	case "colorgrade", "color-grade":
		return "colorgrade"
	case "bloom":
		return "bloom"
	case "tonemapping", "tonemap", "tone-mapping":
		return "tonemapping"
	case "fxaa":
		return "fxaa" // The last pass of every frame, asked for or not.
	case "godrays":
		return "godrays"
	case "motionblur":
		return "motionblur"
	case "sharpen":
		return "sharpen"
	case "grain":
		return "grain"
	case "smaa":
		return "smaa" // Takes the place of FXAA in the last pass.
	case "taa":
		return "taa"
	case "wboit":
		return "wboit"
	case "ssr":
		return "ssr"
	case "gtao":
		return "gtao"
	case "custompost":
		return "custompost"
	}
	return ""
}

func resolveNativePostFXEffects(b engine.RenderBundle) []nativePostFXEffect {
	effects := make([]nativePostFXEffect, 0, len(b.PostEffects))
	seenSSAO := false
	seenDOF := false
	seenDecals := false
	seenContacts := false
	seenRays := false
	seenMotionBlur := false
	seenSharpen := false
	seenGrain := false
	seenVignette := false
	seenColorGrade := false
	seenReflections := false
	seenOcclusion := false
	for order, effect := range b.PostEffects {
		known := len(effects)
		switch strings.ToLower(strings.TrimSpace(effect.Kind)) {
		case "ssao":
			if seenSSAO {
				continue
			}
			seenSSAO = true
			effects = append(effects, nativePostFXEffect{
				kind:      nativePostFXSSAO,
				radius:    postEffectNumber(effect, "radius", 6),
				intensity: postEffectNumber(effect, "intensity", 0.6, "strength"),
				bias:      postEffectNumber(effect, "bias", 0.001),
			})
		case "dof":
			if seenDOF {
				continue
			}
			seenDOF = true
			effects = append(effects, nativePostFXEffect{
				kind:     nativePostFXDOF,
				focus:    postEffectNumber(effect, "focusDistance", 6),
				aperture: postEffectNumber(effect, "aperture", 0.05),
				maxBlur:  postEffectNumber(effect, "maxBlur", 5),
			})
		case "ssr":
			if seenReflections {
				continue
			}
			seenReflections = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXReflections})
		case "gtao":
			if seenOcclusion {
				continue
			}
			seenOcclusion = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXOcclusion})
		case "decals":
			if seenDecals {
				continue
			}
			seenDecals = true
			if len(effect.Records) > 0 {
				effects = append(effects, nativePostFXEffect{kind: nativePostFXDecals})
			}
		case "contactshadows":
			if seenContacts {
				continue
			}
			seenContacts = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXContacts})
		case "godrays":
			if seenRays {
				continue
			}
			seenRays = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXRays})
		case "motionblur":
			if seenMotionBlur {
				continue
			}
			seenMotionBlur = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXMotionBlur})
		case "sharpen":
			if seenSharpen {
				continue
			}
			seenSharpen = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXSharpen})
		case "grain":
			if seenGrain {
				continue
			}
			seenGrain = true
			effects = append(effects, nativePostFXEffect{kind: nativePostFXGrain})
		case "vignette":
			if seenVignette {
				continue
			}
			seenVignette = true
			effects = append(effects, nativePostFXEffect{
				kind:      nativePostFXVignette,
				intensity: postEffectNumber(effect, "intensity", 1),
			})
		case "colorgrade", "color-grade":
			if seenColorGrade {
				continue
			}
			seenColorGrade = true
			effects = append(effects, nativePostFXEffect{
				kind:       nativePostFXColorGrade,
				exposure:   postEffectNumber(effect, "exposure", 1),
				contrast:   postEffectNumber(effect, "contrast", 1),
				saturation: postEffectNumber(effect, "saturation", 1),
			})
		case "custompost":
			// Custom post passes are inserted in declaration order; duplicates
			// allowed (different name == different pass).
			wgsl := strings.TrimSpace(effect.FragmentWGSL)
			if wgsl == "" {
				// No WGSL: skipped on native. PostEffectDiagnostics reports it.
				continue
			}
			name := effect.Name
			if name == "" {
				name = "custom"
			}
			label := "bundle.postfx.custom:" + name
			effects = append(effects, nativePostFXEffect{
				kind:        nativePostFXCustom,
				customName:  name,
				customWGSL:  strings.TrimSpace(effect.VertexWGSL) + "\n" + wgsl,
				customLabel: label,
			})
		}
		if len(effects) > known {
			effects[known].order = order
		}
	}
	return effects
}

func postEffectNumber(effect engine.RenderPostEffect, name string, fallback float64, aliases ...string) float64 {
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

func (r *Renderer) configureNativePostFX(effects []nativePostFXEffect) {
	if r.nativePostFX == nil {
		return
	}
	for _, effect := range effects {
		switch effect.kind {
		case nativePostFXSSAO:
			r.writeVec4IfChanged(&r.nativePostFX.ssaoCache, r.nativePostFX.ssaoUniform,
				float32(maxFloat(effect.radius, 1)),
				float32(maxFloat(effect.intensity, 0)),
				float32(maxFloat(effect.bias, 0)), 0)
		case nativePostFXDOF:
			focusDepth := effect.focus / (effect.focus + 1)
			if focusDepth < 0 {
				focusDepth = 0
			}
			if focusDepth > 1 {
				focusDepth = 1
			}
			r.writeVec4IfChanged(&r.nativePostFX.dofCache, r.nativePostFX.dofUniform,
				float32(focusDepth),
				float32(maxFloat(effect.aperture, 0)),
				float32(maxFloat(effect.maxBlur, 0)), 0)
		case nativePostFXVignette:
			r.writeVec4IfChanged(&r.nativePostFX.vignetteCache, r.nativePostFX.vignetteUniform,
				float32(maxFloat(effect.intensity, 0)), 0, 0, 0)
		case nativePostFXColorGrade:
			r.writeVec4IfChanged(&r.nativePostFX.colorGradeCache, r.nativePostFX.colorGradeUniform,
				float32(maxFloat(effect.exposure, 0)),
				float32(maxFloat(effect.contrast, 0)),
				float32(maxFloat(effect.saturation, 0)), 0)
		}
	}
}

func (r *Renderer) recordNativePostFXPasses(enc gpu.CommandEncoder, effects []nativePostFXEffect) (gpu.TextureView, bool, error) {
	if len(effects) == 0 || r.nativePostFX == nil {
		return r.hdrView, false, nil
	}
	sourceScratch := false
	for _, effect := range effects {
		outputView := r.nativePostFX.view
		if sourceScratch {
			outputView = r.hdrView
		}
		label := "bundle.postfx"
		var pipeline gpu.RenderPipeline
		var bg gpu.BindGroup
		var customBG gpu.BindGroup
		switch effect.kind {
		case nativePostFXSSAO:
			label = "bundle.postfx.ssao"
			pipeline = r.ssaoPipeline
			if sourceScratch {
				bg = r.nativePostFX.ssaoFromScratch
			} else {
				bg = r.nativePostFX.ssaoFromHDR
			}
		case nativePostFXDOF:
			label = "bundle.postfx.dof"
			pipeline = r.dofPipeline
			if sourceScratch {
				bg = r.nativePostFX.dofFromScratch
			} else {
				bg = r.nativePostFX.dofFromHDR
			}
		case nativePostFXVignette:
			label = "bundle.postfx.vignette"
			pipeline = r.vignettePipeline
			if sourceScratch {
				bg = r.nativePostFX.vignetteFromScratch
			} else {
				bg = r.nativePostFX.vignetteFromHDR
			}
		case nativePostFXColorGrade:
			label = "bundle.postfx.colorGrade"
			pipeline = r.colorGradePipeline
			if sourceScratch {
				bg = r.nativePostFX.colorGradeFromScratch
			} else {
				bg = r.nativePostFX.colorGradeFromHDR
			}
		case nativePostFXDecals:
			// The decals blend into the picture, so they need no second target.
			source := r.hdrView
			if sourceScratch {
				source = r.nativePostFX.view
			}
			r.recordDecals(enc, source)
			continue
		case nativePostFXContacts:
			source := r.hdrView
			if sourceScratch {
				source = r.nativePostFX.view
			}
			var err error
			label, pipeline = "bundle.postfx.contacts", r.contactPipeline
			if bg, err = r.contactGroup(source, sourceScratch); err != nil {
				return nil, false, err
			}
		case nativePostFXRays:
			if !r.rayVisible {
				continue
			}
			source := r.hdrView
			if sourceScratch {
				source = r.nativePostFX.view
			}
			var err error
			label, pipeline = "bundle.postfx.godRays", r.rayPipelines[1]
			if bg, err = r.recordRays(enc, source, sourceScratch); err != nil {
				return nil, false, err
			}
		case nativePostFXMotionBlur:
			if !r.blurReady {
				continue
			}
			source := r.hdrView
			if sourceScratch {
				source = r.nativePostFX.view
			}
			var err error
			label, pipeline = "bundle.postfx.motionBlur", r.blurPipelines[3]
			if bg, err = r.recordMotionBlur(enc, source, sourceScratch); err != nil {
				return nil, false, err
			}
		case nativePostFXSharpen, nativePostFXGrain, nativePostFXEdges:
			source, finish := r.hdrView, &r.finish[0]
			if sourceScratch {
				source = r.nativePostFX.view
			}
			label = "bundle.postfx.sharpen"
			if effect.kind == nativePostFXGrain {
				label, finish = "bundle.postfx.grain", &r.finish[1]
			} else if effect.kind == nativePostFXEdges {
				label, finish = "bundle.postfx.edges", &r.earlyEdges
			}
			var err error
			pipeline = finish.pipeline
			if bg, err = finish.group(r.device, r.presentSampler, source, sourceScratch); err != nil {
				return nil, false, err
			}
		case nativePostFXReflections, nativePostFXOcclusion:
			source := r.hdrView
			if sourceScratch {
				source = r.nativePostFX.view
			}
			var err error
			if effect.kind == nativePostFXReflections {
				label, pipeline = "bundle.postfx.reflections", r.reflections[1]
				bg, err = r.recordReflectionHits(enc, source, sourceScratch)
			} else {
				label, pipeline = "bundle.postfx.occlusion", r.occlusion[2]
				bg, err = r.recordOcclusion(enc, source, sourceScratch)
			}
			if err != nil {
				return nil, false, err
			}
		case nativePostFXToneCurve:
			label = "bundle.postfx.toneCurve"
			pipeline = r.tonePipeline
			source := r.hdrView
			if sourceScratch {
				source = r.nativePostFX.view
			}
			var err error
			if bg, err = r.recordToneGlow(enc, source, sourceScratch); err != nil {
				return nil, false, err
			}
		case nativePostFXCustom:
			// The headless device can run an application-supplied CPU equivalent
			// registered under this pass label. Otherwise it copies the input.
			customRes := r.ensureCustomPostPipeline(effect)
			if customRes == nil {
				// Shader/pipeline failed; skip this pass (identity for this slot).
				// PostEffectDiagnostics already reports the pass as not executed.
				continue
			}
			label = effect.customLabel
			pipeline = customRes.pipeline
			// Custom passes bind scene color and its sampler. Depth and custom
			// uniforms are unavailable on this path.
			builtBG, bgErr := r.device.CreateBindGroup(gpu.BindGroupDesc{
				Layout: customRes.bgLayout,
				Entries: []gpu.BindGroupEntry{
					{Binding: 0, TextureView: func() gpu.TextureView {
						if sourceScratch {
							return r.nativePostFX.view
						}
						return r.hdrView
					}()},
					{Binding: 1, Sampler: r.presentSampler},
				},
				Label: label + ".bg",
			})
			if bgErr != nil {
				continue
			}
			customBG = builtBG
			bg = builtBG
		default:
			continue
		}
		pass := enc.BeginRenderPass(gpu.RenderPassDesc{
			ColorAttachments: r.postColorAttachments(postSlotNativeEffect, outputView),
			Label:            label,
		})
		pass.SetPipeline(pipeline)
		pass.SetBindGroup(0, bg)
		pass.Draw(3, 1, 0, 0)
		pass.End()
		if customBG != nil {
			customBG.Destroy()
		}
		sourceScratch = !sourceScratch
	}
	if sourceScratch {
		return r.nativePostFX.view, true, nil
	}
	return r.hdrView, false, nil
}

func maxFloat(value, fallback float64) float64 {
	if value > fallback {
		return value
	}
	return fallback
}

func destroyNativePostFXResources(res *nativePostFXResources) {
	if res == nil {
		return
	}
	destroyNativePostFXBindGroups(res)
	if res.tex != nil {
		res.tex.Destroy()
	}
	if res.ssaoUniform != nil {
		res.ssaoUniform.Destroy()
	}
	if res.dofUniform != nil {
		res.dofUniform.Destroy()
	}
	if res.vignetteUniform != nil {
		res.vignetteUniform.Destroy()
	}
	if res.colorGradeUniform != nil {
		res.colorGradeUniform.Destroy()
	}
}

func destroyNativePostFXBindGroups(res *nativePostFXResources) {
	if res != nil {
		res.lastHDRView = nil
		res.lastScratchView = nil
		res.lastDepthView = nil
		res.lastSampler = nil
	}
	if res == nil {
		return
	}
	for _, bg := range []gpu.BindGroup{
		res.ssaoFromHDR, res.ssaoFromScratch,
		res.dofFromHDR, res.dofFromScratch,
		res.vignetteFromHDR, res.vignetteFromScratch,
		res.colorGradeFromHDR, res.colorGradeFromScratch,
	} {
		if bg != nil {
			bg.Destroy()
		}
	}
	res.ssaoFromHDR = nil
	res.ssaoFromScratch = nil
	res.dofFromHDR = nil
	res.dofFromScratch = nil
	res.vignetteFromHDR = nil
	res.vignetteFromScratch = nil
	res.colorGradeFromHDR = nil
	res.colorGradeFromScratch = nil
}
