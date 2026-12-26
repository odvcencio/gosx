package bundle

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const (
	subsurfaceMaxSamples  = 15
	subsurfaceUniformSize = 16 + subsurfaceMaxSamples*16
)

// subsurfaceWGSL is one direction of the blur that spreads light under skin, like
// the subsurface effect of the browser's WebGPU renderer. The target of fs_subsurface
// holds the strength of the surface at each pixel.
const subsurfaceWGSL = `
struct Subsurface {
  setup : vec4<f32>, // direction, width, samples
  kernel : array<vec4<f32>, 15>, // the weight of each color, offset
};
@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var sceneSampler : sampler;
@group(0) @binding(2) var sceneDepth : texture_depth_2d;
@group(0) @binding(3) var strengths : texture_2d<f32>;
@group(0) @binding(4) var<uniform> skin : Subsurface;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

fn distanceOf(depth : f32) -> f32 {
  return 0.1 / max(1.0 - depth, 1e-4);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let center = textureLoad(sceneColor, px, 0);
  let strength = textureLoad(strengths, px, 0).r;
  let depth = textureLoad(sceneDepth, px, 0);
  if (strength <= 0.001 || depth >= 0.99999) {
    return center;
  }
  let size = vec2<f32>(textureDimensions(sceneColor));
  let z = distanceOf(depth);
  let reach = skin.setup.xy / size * clamp(skin.setup.z * strength * 4.0 / max(z, 0.2), 0.25, 24.0);
  var sum = vec3<f32>(0.0);
  var total = vec3<f32>(0.0);
  for (var i = 0; i < i32(skin.setup.w); i = i + 1) {
    let k = skin.kernel[i];
    let uv = clamp(position.xy / size + reach * k.w, vec2<f32>(0.0), vec2<f32>(1.0));
    let at = clamp(vec2<i32>(uv * size), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
    let there = textureLoad(strengths, at, 0).r;
    if (there <= 0.0) {
      continue;
    }
    let depthThere = textureLoad(sceneDepth, at, 0);
    let same = exp(-abs(z - distanceOf(depthThere)) / max(z, 0.2) * 250.0);
    let through = exp(-(max(depthThere - depth, 0.0) * 250.0 / max(there, 0.05)) * vec3<f32>(1.8, 4.5, 9.0));
    let light = textureSampleLevel(sceneColor, sceneSampler, uv, 0.0).rgb;
    sum = sum + mix(center.rgb * through, light, same) * k.rgb;
    total = total + max(k.rgb, vec3<f32>(1e-5));
  }
  return vec4<f32>(max(sum / max(total, vec3<f32>(1e-4)), vec3<f32>(0.0)), center.a);
}
`

// subsurfaceLayer spreads the light under surfaces with a Subsurface strength. It
// holds nothing while no frame asks for it.
type subsurfaceLayer struct {
	strengths          litTarget
	subsurfacePipeline gpu.RenderPipeline
	subsurfaceUniforms [2]gpu.Buffer // sideways, then up and down
	subsurfaceWritten  engine.RenderSubsurface
	subsurfaceGroups   [2]gpu.BindGroup
	subsurfaceReads    [2][3]gpu.TextureView // what each group reads
}

func strengthsTarget() litTarget {
	return litTarget{name: "subsurface", entryPoint: "fs_subsurface", bones: subsurfaceBones, format: gpu.FormatRGBA8Unorm, clear: gpu.Color{A: 1}}
}

// spreadsLight reports whether the frame asks for the effect and has a material for it.
func spreadsLight(b *engine.RenderBundle) bool {
	if worldOf(b.Environment.World).Subsurface == nil {
		return false
	}
	for i := range b.Materials {
		if b.Materials[i].Subsurface > 0 {
			return true
		}
	}
	return false
}

// withSubsurface puts the two passes in front of the effects that the scene lists.
func withSubsurface(effects []nativePostFXEffect, b *engine.RenderBundle) []nativePostFXEffect {
	if !spreadsLight(b) {
		return effects
	}
	return append([]nativePostFXEffect{{kind: nativePostFXSubsurfaceX, order: -1}, {kind: nativePostFXSubsurfaceY, order: -1}}, effects...)
}

// prepareSubsurface builds the effect and writes its numbers.
func (r *Renderer) prepareSubsurface(b *engine.RenderBundle, width, height int) error {
	wanted := spreadsLight(b)
	if err := r.prepareLitTarget(&r.strengths, b, wanted, width, height); err != nil {
		return err
	}
	if !wanted {
		if r.subsurfacePipeline != nil {
			r.releaseSubsurface()
		}
		return nil
	}
	if r.subsurfacePipeline == nil {
		pipeline, err := r.temporalPass("bundle.postfx.subsurface", subsurfaceWGSL, "fs_main", r.hdrFormat)
		if err != nil {
			return err
		}
		r.subsurfacePipeline = pipeline
	}
	settings := normalizeSubsurface(*worldOf(b.Environment.World).Subsurface)
	for i := range r.subsurfaceUniforms {
		if r.subsurfaceUniforms[i] == nil {
			buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: subsurfaceUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.subsurface.uniform"})
			if err != nil {
				return fmt.Errorf("bundle.subsurface: %w", err)
			}
			r.subsurfaceUniforms[i], r.subsurfaceWritten = buffer, engine.RenderSubsurface{}
		}
	}
	if settings != r.subsurfaceWritten {
		for i, buffer := range r.subsurfaceUniforms {
			data := subsurfaceUniforms(settings, i == 1)
			r.device.Queue().WriteBuffer(buffer, 0, data[:])
		}
		r.subsurfaceWritten = settings
	}
	return nil
}

func normalizeSubsurface(s engine.RenderSubsurface) engine.RenderSubsurface {
	if s.ScatterRadius == 0 || math.IsNaN(s.ScatterRadius) {
		s.ScatterRadius = 1.5
	}
	s.ScatterRadius = min(max(s.ScatterRadius, 0), 1e6)
	if s.Samples == 0 {
		s.Samples = 11
	}
	s.Samples = min(max(s.Samples, 3), subsurfaceMaxSamples) | 1
	return s
}

func subsurfaceUniforms(s engine.RenderSubsurface, vertical bool) (out [subsurfaceUniformSize]byte) {
	var values [subsurfaceUniformSize / 4]float32
	if vertical {
		values[1] = 1
	} else {
		values[0] = 1
	}
	values[2], values[3] = float32(s.ScatterRadius), float32(s.Samples)
	for i, k := range subsurfaceKernel(s.Samples) {
		copy(values[4+i*4:], k[:])
	}
	putFloat32s(out[:], values[:])
	return out
}

// subsurfaceKernel gives the red, green and blue weight of each sample and its
// offset. They follow the sum of Gaussians that Jimenez measured on skin (Separable
// Subsurface Scattering, 2015), with the strength and falloff of the browser.
func subsurfaceKernel(samples int) [][4]float32 {
	variances := [...]float64{0.0064, 0.0484, 0.187, 0.567, 1.99, 7.41}
	weights := [...][3]float64{{0.233, 0.455, 0.649}, {0.1, 0.336, 0.344}, {0.118, 0.198, 0}, {0.113, 0.007, 0.007}, {0.358, 0.004, 0}, {0.078, 0, 0}}
	strength, falloff := [3]float64{0.48, 0.41, 0.28}, [3]float64{1, 0.37, 0.3}
	const reach = 2.0
	half := samples / 2
	out := make([][4]float32, samples)
	var sums [3]float64
	profiles := make([][3]float64, samples)
	for i := range out {
		at := float64(i-half) / float64(half)
		offset := math.Copysign(math.Pow(math.Abs(at), 1.5)*reach, at)
		out[i][3] = float32(offset)
		for c := range sums {
			for k, variance := range variances {
				profiles[i][c] += weights[k][c] * math.Exp(-offset*offset/(2*variance*falloff[c])) / math.Sqrt(2*math.Pi*variance)
			}
			sums[c] += profiles[i][c]
		}
	}
	for i := range out {
		for c := range sums {
			weight := strength[c] * profiles[i][c] / sums[c]
			if i == half {
				weight += 1 - strength[c]
			}
			out[i][c] = float32(weight)
		}
	}
	return out
}

// subsurfaceGroup returns the bind group of one direction, which reads source.
func (r *Renderer) subsurfaceGroup(source, depthView gpu.TextureView, vertical bool) (gpu.BindGroup, error) {
	index := 0
	if vertical {
		index = 1
	}
	reads := [3]gpu.TextureView{source, depthView, r.strengths.views[0]}
	if r.subsurfaceGroups[index] != nil && r.subsurfaceReads[index] == reads {
		return r.subsurfaceGroups[index], nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.subsurfacePipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
		{Binding: 0, TextureView: source}, {Binding: 1, Sampler: r.presentSampler}, {Binding: 2, TextureView: depthView},
		{Binding: 3, TextureView: reads[2]}, {Binding: 4, Buffer: r.subsurfaceUniforms[index], Size: subsurfaceUniformSize},
	}, Label: "bundle.subsurface.bg"})
	if err != nil {
		return nil, fmt.Errorf("bundle.subsurface: %w", err)
	}
	if r.subsurfaceGroups[index] != nil {
		r.subsurfaceGroups[index].Destroy()
	}
	r.subsurfaceGroups[index], r.subsurfaceReads[index] = group, reads
	return group, nil
}

func (r *Renderer) releaseSubsurface() {
	for i := range r.subsurfaceGroups {
		if r.subsurfaceGroups[i] != nil {
			r.subsurfaceGroups[i].Destroy()
		}
		if r.subsurfaceUniforms[i] != nil {
			r.subsurfaceUniforms[i].Destroy()
		}
	}
	r.subsurfacePipeline.Destroy()
	r.strengths.release()
	r.subsurfaceLayer = subsurfaceLayer{strengths: r.strengths}
}

func (r *Renderer) destroySubsurface() {
	if r.subsurfacePipeline != nil {
		r.releaseSubsurface()
	}
	r.strengths.release()
	r.strengths.destroy()
}
