package bundle

import (
	"bytes"
	"fmt"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const (
	pointStride       = 32  // position, size, color
	pointUniformSize  = 192 // PointsUniforms in pointsWGSL
	pointQuadVertices = 6
)

// pointsWGSL draws every point as a square that faces the screen. The pixel size
// and pointsShade are the text of the WebGPU renderer of the browser, and
// TestPointFormulasMatchTheBrowser compares the two.
const pointsWGSL = `
struct PointsUniforms {
  viewProj   : mat4x4<f32>,
  viewMatrix : mat4x4<f32>,
  viewport   : vec4<f32>, // xy = size in pixels, z = decode sRGB
  flags      : vec4<u32>, // z = attenuation, w = style
  params     : vec4<f32>, // x = opacity, y = fog on, z = fog density, w = largest pixel size
  fogColor   : vec4<f32>, // a = smallest pixel size
};

@group(0) @binding(0) var<uniform> points : PointsUniforms;

struct PointsInput {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) color : vec3<f32>,
  @location(1) @interpolate(flat) fogFactor : f32,
  @location(2) @interpolate(flat) alpha : f32,
  @location(3) pointCoord : vec2<f32>,
  @location(4) @interpolate(flat) pointSize : f32,
};

struct FSOut {
  @location(0) color  : vec4<f32>,
  @location(1) pickId : u32,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vertexIndex : u32,
  @location(0) position : vec3<f32>,
  @location(1) rawSize : f32,
  @location(2) color : vec4<f32>,
) -> PointsInput {
  var quadPos = array<vec2<f32>, 6>(
    vec2<f32>(-0.5, -0.5), vec2<f32>(0.5, -0.5), vec2<f32>(-0.5, 0.5),
    vec2<f32>(0.5, -0.5), vec2<f32>(0.5, 0.5), vec2<f32>(-0.5, 0.5),
  );
  let quad = quadPos[vertexIndex];
  let viewPos = points.viewMatrix * vec4<f32>(position, 1.0);

  var pixelSize : f32;
  if (points.flags.z != 0u) {
    pixelSize = max(rawSize * (points.viewport.y * 0.5) / max(-viewPos.z, 0.001), 1.0);
  } else {
    pixelSize = max(rawSize, 1.0);
  }
  let minPixelSize = max(points.fogColor.a, 0.0);
  if (minPixelSize > 0.0) {
    pixelSize = max(pixelSize, minPixelSize);
  }
  if (points.params.w > 0.0) {
    pixelSize = min(pixelSize, points.params.w);
  }

  var out : PointsInput;
  out.pos = points.viewProj * vec4<f32>(position, 1.0);
  out.pos.x = out.pos.x + quad.x * pixelSize / points.viewport.x * out.pos.w * 2.0;
  out.pos.y = out.pos.y + quad.y * pixelSize / points.viewport.y * out.pos.w * 2.0;
  // viewProj carries OpenGL clip depth (-w..w); remap z into WebGPU's 0..w
  // range at the pass boundary. CPU/headless clipping consumes the GL form.
  out.pos.z = (out.pos.z + out.pos.w) * 0.5;
  out.color = color.rgb;
  out.alpha = color.a * points.params.x;
  out.pointCoord = quad + vec2<f32>(0.5, 0.5);
  out.pointSize = pixelSize;
  out.fogFactor = 1.0;
  if (points.params.y != 0.0) {
    let dist = length(viewPos.xyz);
    out.fogFactor = clamp(exp(-points.params.z * points.params.z * dist * dist), 0.0, 1.0);
  }
  return out;
}

fn pointsShade(in : PointsInput) -> vec4<f32> {
  var color = in.color;
  var alpha = in.alpha;
  if (points.flags.w == 1u) {
    let centered = in.pointCoord - vec2<f32>(0.5, 0.5);
    let radial = length(centered);
    let square = max(abs(centered.x), abs(centered.y));
    let focus = clamp((in.pointSize - 1.0) / 10.0, 0.0, 1.0);
    let coreRadius = mix(0.49, 0.18, focus);
    let core = 1.0 - smoothstep(coreRadius, coreRadius + 0.05, square);
    let halo = (1.0 - smoothstep(0.12, 0.72, radial)) * focus;
    let streakX = 1.0 - smoothstep(0.02, 0.16, abs(centered.x));
    let streakY = 1.0 - smoothstep(0.02, 0.16, abs(centered.y));
    let streak = max(streakX, streakY) * focus;
    alpha = clamp(core + halo * 0.5 + streak * 0.2, 0.0, 1.0) * in.alpha;
    color = mix(color, vec3<f32>(1.0, 1.0, 1.0), clamp(focus * 0.22 + core * focus * 0.28, 0.0, 0.4));
  } else if (points.flags.w == 2u) {
    let centered = in.pointCoord - vec2<f32>(0.5, 0.5);
    let radial = length(centered) * 2.0;
    if (radial > 1.0) {
      discard;
    }
    let sizeFocus = clamp((in.pointSize - 4.0) / 48.0, 0.0, 1.0);
    let falloff = mix(4.2, 3.2, sizeFocus);
    let core = exp(-radial * radial * falloff);
    let edgeFeather = 1.0 - smoothstep(0.78, 1.0, radial);
    alpha = core * edgeFeather * in.alpha;
  }
  if (alpha <= 0.003) {
    discard;
  }
  if (points.params.y != 0.0) {
    color = mix(points.fogColor.rgb, color, in.fogFactor);
  }
  return vec4<f32>(color, alpha);
}

fn decodeSRGB(c : f32) -> f32 {
  return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}

@fragment
fn fs_main(in : PointsInput) -> FSOut {
  var shaded = pointsShade(in);
  if (points.viewport.z > 0.5) {
    shaded = vec4<f32>(decodeSRGB(shaded.r), decodeSRGB(shaded.g), decodeSRGB(shaded.b), shaded.a);
  }
  var out : FSOut;
  out.color = shaded;
  out.pickId = 0u;
  return out;
}
`

// pointLayer holds what draws RenderBundle.Points. The pipelines are built on
// first use. One buffer holds the points of all clouds.
type pointLayer struct {
	pointPipelines map[pointLook]gpu.RenderPipeline
	pointClouds    []pointCloud
	pointBuffer    gpu.Buffer
	pointCapacity  int
	pointScratch   []byte
	pointUploaded  []byte
}

// pointLook is what a pipeline fixes: the blend mode and the depth write.
type pointLook struct {
	mode       string
	depthWrite bool
}

type pointCloud struct {
	uniform      gpu.Buffer
	groups       map[pointLook]gpu.BindGroup
	look         pointLook
	first, count int
}

// pointLookOf follows the browser runtime, where a cloud with an opacity below
// one blends and every cloud writes depth until DepthWrite turns it off.
func pointLookOf(p engine.RenderPoints) pointLook {
	look := pointLook{mode: surfacePassOpaque, depthWrite: p.DepthWrite == nil || *p.DepthWrite}
	switch strings.ToLower(strings.TrimSpace(p.BlendMode)) {
	case "opaque", "solid":
	case "alpha", "transparent", "translucent":
		look.mode = surfacePassAlpha
	case "add", "additive", "glow", "emissive":
		look.mode = surfacePassAdditive
	default:
		if pointOpacity(p) < 1 {
			look.mode = surfacePassAlpha
		}
	}
	return look
}

// pointOpacity reads a missing opacity as one.
func pointOpacity(p engine.RenderPoints) float64 {
	if p.Opacity == 0 {
		return 1
	}
	return max(0, min(1, p.Opacity))
}

func pointStyle(name string) uint32 {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "focus", "focused", "focus-star":
		return 1
	case "glow", "gas", "cloud", "nebula":
		return 2
	}
	return 0
}

// pointsDrawable reports whether the positions cover the count. The browser
// runtime skips a cloud whose positions are too few.
func pointsDrawable(p *engine.RenderPoints) bool {
	return p.Count > 0 && len(p.Positions)/3 >= p.Count
}

// preparePoints fills the buffers of the frame's point clouds. It runs before
// the main pass, because a queue write inside an open pass is illegal.
func (r *Renderer) preparePoints(b *engine.RenderBundle, viewProj mat4, display [4]float32, width, height int) error {
	r.pointScratch = r.pointScratch[:0]
	for i := range r.pointClouds {
		r.pointClouds[i].count = 0
	}
	used := 0
	for i := range b.Points {
		p := &b.Points[i]
		if !pointsDrawable(p) {
			continue
		}
		if used == len(r.pointClouds) {
			uniform, err := r.device.CreateBuffer(gpu.BufferDesc{Size: pointUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.points.uniform"})
			if err != nil {
				return fmt.Errorf("bundle.points: %w", err)
			}
			r.pointClouds = append(r.pointClouds, pointCloud{uniform: uniform, groups: map[pointLook]gpu.BindGroup{}})
		}
		cloud := &r.pointClouds[used]
		used++
		cloud.look, cloud.first, cloud.count = pointLookOf(*p), len(r.pointScratch)/pointStride, p.Count
		if err := r.bindPoints(cloud); err != nil {
			return err
		}
		r.device.Queue().WriteBuffer(cloud.uniform, 0, r.pointUniform(b, *p, viewProj, display, width, height))
		r.pointScratch = appendPoints(r.pointScratch, *p)
	}
	for _, unused := range r.pointClouds[used:] {
		unused.destroy()
	}
	r.pointClouds = r.pointClouds[:used]
	return r.uploadPoints()
}

func (r *Renderer) uploadPoints() error {
	if len(r.pointScratch) == 0 {
		if r.pointBuffer != nil {
			r.pointBuffer.Destroy()
		}
		r.pointBuffer, r.pointCapacity, r.pointUploaded = nil, 0, nil
		return nil
	}
	if len(r.pointScratch) > r.pointCapacity {
		capacity := max(len(r.pointScratch), r.pointCapacity*2)
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: capacity, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "bundle.points.vertices"})
		if err != nil {
			return fmt.Errorf("bundle.points: %w", err)
		}
		if r.pointBuffer != nil {
			r.pointBuffer.Destroy()
		}
		r.pointBuffer, r.pointCapacity, r.pointUploaded = buffer, capacity, nil
	}
	// Most clouds stand still, so a comparison saves the upload.
	if !bytes.Equal(r.pointScratch, r.pointUploaded) {
		r.device.Queue().WriteBuffer(r.pointBuffer, 0, r.pointScratch)
		r.pointScratch, r.pointUploaded = r.pointUploaded, r.pointScratch
	}
	return nil
}

// bindPoints makes sure that the pipeline and the bind group of a cloud exist.
func (r *Renderer) bindPoints(cloud *pointCloud) error {
	look := cloud.look
	pipeline := r.pointPipelines[look]
	if pipeline == nil {
		var err error
		if pipeline, err = r.newPointPipeline(look); err != nil {
			return fmt.Errorf("bundle.points: %w", err)
		}
		if r.pointPipelines == nil {
			r.pointPipelines = map[pointLook]gpu.RenderPipeline{}
		}
		r.pointPipelines[look] = pipeline
	}
	if cloud.groups[look] != nil {
		return nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  pipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: cloud.uniform, Size: pointUniformSize}},
		Label:   "bundle.points.bindgroup",
	})
	if err != nil {
		return fmt.Errorf("bundle.points: %w", err)
	}
	cloud.groups[look] = group
	return nil
}

func (r *Renderer) newPointPipeline(look pointLook) (gpu.RenderPipeline, error) {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: pointsWGSL, Label: "bundle.points"})
	if err != nil {
		return nil, err
	}
	return r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main", Buffers: []gpu.VertexBufferLayout{
			{ArrayStride: pointStride, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{
				{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				{ShaderLocation: 1, Offset: 12, Format: gpu.VertexFormatFloat32},
				{ShaderLocation: 2, Offset: 16, Format: gpu.VertexFormatFloat32x4},
			}},
		}},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{
			{Format: r.hdrFormat, Blend: surfaceBlendState(look.mode), WriteMask: gpu.ColorWriteAll},
			{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
		}},
		Primitive: gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{
			Format: r.depthFormat, DepthWriteEnabled: look.depthWrite, DepthCompare: gpu.CompareLessEqual,
		},
		AutoLayout: true,
		Label:      "bundle.points",
	})
}

// drawPoints draws the clouds in authored order after all see-through surfaces,
// as the browser runtime does.
func (r *Renderer) drawPoints(pass gpu.RenderPassEncoder) {
	for i := range r.pointClouds {
		cloud := &r.pointClouds[i]
		pass.SetPipeline(r.pointPipelines[cloud.look])
		pass.SetBindGroup(0, cloud.groups[cloud.look])
		pass.SetVertexBuffer(0, r.pointBuffer)
		pass.Draw(pointQuadVertices, cloud.count, 0, cloud.first)
	}
}

func (r *Renderer) pointUniform(b *engine.RenderBundle, p engine.RenderPoints, viewProj mat4, display [4]float32, width, height int) []byte {
	out := make([]byte, pointUniformSize)
	view := cameraViewMatrix(b.Camera)
	fog := fogParams(b.Environment)
	block := make([]float32, 0, pointUniformSize/4)
	block = append(append(block, viewProj[:]...), view[:]...)
	var decode, fogOn float32
	if display[0] > 0 && display[2] == 0 && r.srgbColors {
		decode = 1
	}
	if fog[3] > 0 {
		fogOn = 1
	}
	block = append(block, float32(max(1, width)), float32(max(1, height)), decode, 0)
	block = append(block, 0, 0, 0, 0) // The flags are integers, written below.
	block = append(block, float32(pointOpacity(p)), fogOn, fog[3], float32(max(0, p.MaxPixelSize)))
	block = append(block, fog[0], fog[1], fog[2], float32(max(0, p.MinPixelSize)))
	putFloat32s(out, block)
	if p.Attenuation {
		out[152] = 1
	}
	out[156] = byte(pointStyle(p.Style))
	return out
}

// appendPoints packs a cloud for the vertex shader. Sizes or colors that do not
// cover every point are ignored, as in the browser runtime.
func appendPoints(out []byte, p engine.RenderPoints) []byte {
	start := len(out)
	out = append(out, make([]byte, p.Count*pointStride)...)
	plain := parseCSSColor(p.Color, [3]float32{1, 1, 1})
	size := p.Size
	if size == 0 {
		size = 1
	}
	hasSizes, hasColors := len(p.Sizes) >= p.Count, len(p.Colors) >= p.Count*4
	for i := range p.Count {
		at := [8]float32{float32(p.Positions[i*3]), float32(p.Positions[i*3+1]), float32(p.Positions[i*3+2]), float32(size), plain[0], plain[1], plain[2], 1}
		if hasSizes {
			at[3] = float32(p.Sizes[i])
		}
		if hasColors {
			for c := range 4 {
				at[4+c] = float32(p.Colors[i*4+c])
			}
		}
		putFloat32s(out[start+i*pointStride:], at[:])
	}
	return out
}

func (c pointCloud) destroy() {
	//gosx:allow map-range the order of the calls has no effect
	for _, group := range c.groups {
		group.Destroy()
	}
	c.uniform.Destroy()
}

func (r *Renderer) destroyPoints() {
	for _, cloud := range r.pointClouds {
		cloud.destroy()
	}
	//gosx:allow map-range the order of the calls has no effect
	for _, pipeline := range r.pointPipelines {
		pipeline.Destroy()
	}
	if r.pointBuffer != nil {
		r.pointBuffer.Destroy()
	}
	r.pointLayer = pointLayer{}
}
