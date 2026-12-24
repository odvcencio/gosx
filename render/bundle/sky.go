package bundle

import (
	"fmt"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// skyWGSL follows WGSL_SCENE_SKY in client/runtime/scene3d/webgpu.ts. drawSky in
// render/gpu/headless/sky.go is its CPU copy.
const skyWGSL = `
struct Sky {
  right   : vec4<f32>, // w = half width of the picture, one unit away
  up      : vec4<f32>, // w = half height
  forward : vec4<f32>, // w = turn of the environment
  top     : vec4<f32>, // w = intensity
  horizon : vec4<f32>, // w = mip level
  bottom  : vec4<f32>, // w = source, see skySource
  output  : vec4<f32>, // x = encode sRGB
};

@group(0) @binding(0) var<uniform> sky   : Sky;
@group(0) @binding(1) var skySampler     : sampler;
@group(0) @binding(2) var skyImage       : texture_2d<f32>;
@group(0) @binding(3) var skyCube        : texture_cube<f32>;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) ndc       : vec2<f32>,
};

struct FSOut {
  @location(0) color  : vec4<f32>,
  @location(1) pickId : u32,
};

@vertex
fn vs_main(@builtin(vertex_index) i : u32) -> VSOut {
  var corners = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var out : VSOut;
  out.pos = vec4<f32>(corners[i], 1.0, 1.0);
  out.ndc = corners[i];
  return out;
}

fn encodeChannel(c : f32) -> f32 {
  return select(1.055 * pow(c, 1.0 / 2.4) - 0.055, c * 12.92, c <= 0.0031308);
}

@fragment
fn fs_main(in : VSOut) -> FSOut {
  let ray = normalize(sky.forward.xyz + sky.right.xyz * in.ndc.x * sky.right.w + sky.up.xyz * in.ndc.y * sky.up.w);
  var color = sky.horizon.rgb;
  if (sky.bottom.w == 0.0) {
    var pole = sky.bottom.rgb;
    if (ray.y >= 0.0) { pole = sky.top.rgb; }
    color = mix(sky.horizon.rgb, pole, abs(ray.y));
  } else if (sky.bottom.w <= 2.0) {
    let c = cos(sky.forward.w);
    let s = sin(sky.forward.w);
    let d = vec3<f32>(ray.x * c + ray.z * s, ray.y, ray.z * c - ray.x * s);
    if (sky.bottom.w == 1.0) {
      let uv = vec2<f32>(atan2(d.z, d.x) / 6.28318530718 + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / 3.14159265359);
      color = textureSampleLevel(skyImage, skySampler, uv, sky.horizon.w).rgb;
    } else {
      color = textureSampleLevel(skyCube, skySampler, d, sky.horizon.w).rgb;
    }
  }
  color = max(color * sky.top.w, vec3<f32>(0.0));
  if (sky.output.x > 0.5) {
    color = vec3<f32>(encodeChannel(color.r), encodeChannel(color.g), encodeChannel(color.b));
  }
  var out : FSOut;
  out.color = vec4<f32>(color, 1.0);
  out.pickId = 0u;
  return out;
}
`

// The sources of the color, with the numbers of the browser.
const (
	skyFromStops   = 0
	skyFromImage   = 1
	skyFromCube    = 2
	skyFromHorizon = 3
)

const skyUniformSize = 7 * 16

// skyLayer draws behind the scene. It is built on first use.
type skyLayer struct {
	skyPipeline gpu.RenderPipeline
	skyBuffer   gpu.Buffer
	skyBindGrp  gpu.BindGroup
	skyKey      string
	skyDrawn    bool
}

// prepareSky uploads the sky of the frame. The queue takes no writes during the
// main pass, so it runs before.
func (r *Renderer) prepareSky(b engine.RenderBundle, env environmentTextures, display [4]float32, width, height int) error {
	block, ok := r.skyUniform(b, env, display, width, height)
	r.skyDrawn = ok
	if !ok {
		return nil
	}
	if err := r.buildSky(); err != nil {
		return fmt.Errorf("bundle.sky: %w", err)
	}
	if r.skyBindGrp == nil || r.skyKey != env.key {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
			Layout: r.skyPipeline.GetBindGroupLayout(0),
			Entries: []gpu.BindGroupEntry{
				{Binding: 0, Buffer: r.skyBuffer, Size: skyUniformSize},
				{Binding: 1, Sampler: r.panoramaSampler},
				{Binding: 2, TextureView: env.panorama.view},
				{Binding: 3, TextureView: env.cube.view},
			},
			Label: "bundle.sky.bindgroup",
		})
		if err != nil {
			return fmt.Errorf("bundle.sky: %w", err)
		}
		if r.skyBindGrp != nil {
			r.skyBindGrp.Destroy()
		}
		r.skyBindGrp, r.skyKey = group, env.key
	}
	data := make([]byte, skyUniformSize)
	putFloat32s(data, block[:])
	r.device.Queue().WriteBuffer(r.skyBuffer, 0, data)
	return nil
}

func (r *Renderer) buildSky() error {
	if r.skyBuffer == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: skyUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.sky.uniform"})
		if err != nil {
			return err
		}
		r.skyBuffer = buffer
	}
	if r.skyPipeline != nil {
		return nil
	}
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: skyWGSL, Label: "bundle.sky"})
	if err != nil {
		return err
	}
	r.skyPipeline, err = r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{
			{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll},
			{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
		}},
		Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{Format: r.depthFormat, DepthCompare: gpu.CompareAlways},
		AutoLayout:   true,
		Label:        "bundle.sky",
	})
	return err
}

func (r *Renderer) drawSky(pass gpu.RenderPassEncoder) {
	if r.skyDrawn {
		pass.SetPipeline(r.skyPipeline)
		pass.SetBindGroup(0, r.skyBindGrp)
		pass.Draw(3, 1, 0, 0)
	}
}

func (r *Renderer) destroySky() {
	if r.skyBindGrp != nil {
		r.skyBindGrp.Destroy()
	}
	if r.skyPipeline != nil {
		r.skyPipeline.Destroy()
	}
	if r.skyBuffer != nil {
		r.skyBuffer.Destroy()
	}
	r.skyLayer = skyLayer{}
}

// skyUniform reports false when the background is one color.
func (r *Renderer) skyUniform(b engine.RenderBundle, env environmentTextures, display [4]float32, width, height int) ([skyUniformSize / 4]float32, bool) {
	var out [skyUniformSize / 4]float32
	sky := b.Environment.Sky
	if sky == nil || sky.Mode != "gradient" && sky.Mode != "environment" {
		return out, false
	}
	// The rays of an orthographic camera are parallel.
	var spread, aspect float64
	if b.Camera.Mode != "orthographic" && b.Camera.Mode != orthoCamera2DModeString {
		spread, aspect = math.Tan(cameraFOV(b.Camera)/2), float64(width)/float64(max(1, height))
	}
	axes := cameraViewToWorldRotation(b.Camera)
	copy(out[0:3], axes[0:3])
	copy(out[4:7], axes[4:7])
	out[3], out[7] = float32(spread*aspect), float32(spread)
	for i := range 3 {
		out[8+i] = -axes[8+i]
	}
	out[11] = float32(b.Environment.EnvRotation)

	horizon := parseCSSColor(sky.HorizonColor, [3]float32{0.5, 0.6, 0.7})
	for stop, color := range [3][3]float32{parseCSSColor(sky.TopColor, horizon), horizon, parseCSSColor(sky.BottomColor, horizon)} {
		for i, v := range color {
			out[12+4*stop+i] = float32(linearizeSRGB(float64(v)))
		}
	}
	out[15] = 1
	if sky.Intensity > 0 {
		out[15] = float32(sky.Intensity)
	}
	if sky.Mode == "environment" {
		var levels int
		out[23], levels = r.skySource(b.Environment, env)
		out[19] = float32(math.Max(0, math.Min(1, sky.Blur)) * float64(max(1, levels)-1))
	}
	// Without SRGBColors the scene works with screen colors.
	if display[2] > 0 || !r.srgbColors {
		out[24] = 1
	}
	return out, true
}

// skySource returns the source of an environment sky and its mip level count. A
// picture that could not be read leaves the horizon color, as in the browser.
func (r *Renderer) skySource(env engine.RenderEnvironment, textures environmentTextures) (float32, int) {
	url := strings.TrimSpace(env.EnvMap)
	switch {
	case textures.levels > 0:
		return skyFromImage, textures.levels
	case textures.levels < 0:
		return skyFromCube, -textures.levels
	case url == "" || slices.ContainsFunc(r.placeholders, func(d engine.RenderDiagnostic) bool { return d.Target == url }):
		return skyFromHorizon, 1
	}
	return skyFromCube, textures.cube.mipLevelCount
}
