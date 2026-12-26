package bundle

import (
	"fmt"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The GTAO and SSAO effects are the same one, as in the browser. It runs in three
// full-screen passes, with the numbers and the noise of the browser: how far the
// surroundings of a pixel cover it, a history that averages the noise over frames,
// and a blur that dims the ambient light of the scene. render/gpu/headless runs a CPU
// copy of each.

const occlusionUniformSize = 320

const occlusionCommonWGSL = `
struct OcclusionUniforms {
  proj    : mat4x4<f32>, // view to clip space, as the scene was drawn
  invProj : mat4x4<f32>,
  view    : mat4x4<f32>, // the target of the normals holds them in world space
  before  : mat4x4<f32>, // view space of this frame to clip space of the last one
  shape   : vec4<f32>,   // radius in pixels, intensity, bias, falloff
  quality : vec4<f32>,   // slices, steps, frame, 1 when there are normals
  soften  : vec4<f32>,   // blur, share of the ambient light that dims, 1 when there is a history
  ambient : vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

// The direction from which most light arrives is folded onto an octahedron.
fn packDirection(d : vec3<f32>) -> vec2<f32> {
  let n = d / max(abs(d.x) + abs(d.y) + abs(d.z), 1e-5);
  var p = n.xy;
  if (n.z < 0.0) {
    p = (vec2<f32>(1.0) - abs(p.yx)) * sign(p);
  }
  return p * 0.5 + vec2<f32>(0.5);
}

fn unpackDirection(e : vec2<f32>) -> vec3<f32> {
  let f = e * 2.0 - vec2<f32>(1.0);
  var n = vec3<f32>(f, 1.0 - abs(f.x) - abs(f.y));
  if (n.z < 0.0) {
    n = vec3<f32>((vec2<f32>(1.0) - abs(n.yx)) * sign(n.xy), n.z);
  }
  return normalize(n);
}
`

// occlusionGatherWGSL looks for the horizon on both sides of a few slices through
// the view ray (Jimenez et al. 2016). It stores the open share, the packed direction
// and the distance along the view.
var occlusionGatherWGSL = occlusionCommonWGSL + depthSurfaceWGSL("ao") + `
@group(0) @binding(0) var sceneDepth : texture_depth_2d;
@group(0) @binding(1) var normalRoughness : texture_2d<f32>;
@group(0) @binding(2) var<uniform> ao : OcclusionUniforms;

const PI : f32 = 3.14159265;
const HALF_PI : f32 = 1.57079633;

fn noise(px : vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(px + vec2<f32>(5.588238 * ao.quality.z), vec2<f32>(0.06711056, 0.00583715))));
}

fn arc(h : f32, n : f32) -> f32 {
  return 0.25 * (-cos(2.0 * h - n) + cos(n) + 2.0 * h * sin(n));
}

// higher raises the cosine of a horizon when the surface at uv stands above it.
fn higher(horizon : f32, uv : vec2<f32>, p : vec3<f32>, n : vec3<f32>, eye : vec3<f32>, reach : f32) -> f32 {
  if (min(uv.x, uv.y) < 0.0 || max(uv.x, uv.y) > 1.0) {
    return horizon;
  }
  let size = vec2<f32>(textureDimensions(sceneDepth));
  let px = floor(uv * size);
  let depth = depthAt(vec2<i32>(px));
  if (depth >= 0.99999) {
    return horizon;
  }
  // The depth belongs to the middle of its pixel, which can lie beside the slice.
  // So leave out what does not stand above the surface: a floor seen at a flat angle
  // would darken itself.
  let away = viewPosition((px + vec2<f32>(0.5)) / size, depth) - p;
  let far = length(away);
  if (dot(away, n) <= ao.shape.z * far) {
    return horizon;
  }
  let near = smoothstep(0.0, 1.0, 1.0 - far / reach);
  return max(horizon, mix(horizon, dot(away / max(far, 1e-5), eye) - ao.shape.z, near));
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let depth = depthAt(px);
  if (depth >= 0.99999) {
    return vec4<f32>(1.0, 1.0, 0.0, 1.0);
  }
  let size = vec2<f32>(textureDimensions(sceneDepth));
  let uv = position.xy / size;
  let p = viewPosition(uv, depth);
  var n = vec3<f32>(0.0);
  if (ao.quality.w > 0.5) {
    n = (ao.view * vec4<f32>(textureLoad(normalRoughness, px, 0).xyz * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  if (dot(n, n) > 1e-4) {
    n = normalize(n);
  } else {
    n = depthNormal(px, p);
  }
  // An orthographic camera sees every pixel along the same line.
  var eye = vec3<f32>(0.0, 0.0, 1.0);
  if (abs(ao.proj[2][3]) > 0.5) {
    eye = normalize(-p);
  }
  let slices = i32(ao.quality.x);
  let steps = i32(ao.quality.y);
  let reach = max(0.15, abs(ao.proj[2][3] * p.z + ao.proj[3][3]) * ao.shape.x / (size.y * max(abs(ao.proj[1][1]), 0.1))) * ao.shape.w;
  let turn = noise(position.xy) * PI;
  let shift = noise(position.xy + vec2<f32>(17.0, 31.0));
  var open = 0.0;
  var total = 0.0;
  var shares = 0.0;
  var bent = n;
  for (var s = 0; s < slices; s = s + 1) {
    let phi = turn + f32(s) / ao.quality.x * PI;
    let along = vec2<f32>(cos(phi), sin(phi));
    var axis = cross(vec3<f32>(along.x, -along.y, 0.0), eye);
    if (length(axis) > 1e-5) {
      axis = normalize(axis);
    } else {
      axis = vec3<f32>(0.0, 1.0, 0.0);
    }
    let flat = n - axis * dot(n, axis);
    let weight = length(flat);
    let tangent = cross(eye, axis);
    let lean = sign(dot(flat, tangent)) * acos(clamp(dot(flat, eye) / max(weight, 1e-5), -1.0, 1.0));
    var right = -1.0;
    var left = -1.0;
    for (var k = 0; k < steps; k = k + 1) {
      let t = (f32(k) + shift) / ao.quality.y;
      let offset = along * mix(t, t * t, 0.55) * ao.shape.x / size;
      right = higher(right, uv + offset, p, n, eye, reach);
      left = higher(left, uv - offset, p, n, eye, reach);
    }
    let start = lean + max(-acos(clamp(left, -1.0, 1.0)) - lean, -HALF_PI);
    let end = lean + min(acos(clamp(right, -1.0, 1.0)) - lean, HALF_PI);
    let whole = arc(lean - HALF_PI, lean) + arc(lean + HALF_PI, lean);
    let share = clamp((arc(start, lean) + arc(end, lean)) / max(whole, 1e-4), 0.0, 1.0);
    open = open + share * weight;
    total = total + weight;
    shares = shares + share;
    let middle = (start + end) * 0.5;
    bent = bent + normalize(eye * cos(middle) + normalize(tangent) * sin(middle)) * share;
  }
  let result = clamp(1.0 - (1.0 - clamp(open / max(total, 1e-4), 0.0, 1.0)) * ao.shape.y, 0.04, 1.0);
  let direction = normalize(mix(n, normalize(bent), clamp(shares / ao.quality.x, 0.0, 1.0)));
  return vec4<f32>(result, packDirection(direction), -p.z);
}
`

// occlusionBlendWGSL averages with the last frame where that shows the same surface.
const occlusionBlendWGSL = occlusionCommonWGSL + `
@group(0) @binding(0) var gathered : texture_2d<f32>;
@group(0) @binding(1) var history : texture_2d<f32>;
@group(0) @binding(2) var<uniform> ao : OcclusionUniforms;

fn unproject(uv : vec2<f32>, z : f32) -> vec3<f32> {
  let p = ao.invProj * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, z, 1.0);
  return p.xyz / p.w;
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let last = vec2<i32>(textureDimensions(gathered)) - vec2<i32>(1);
  let current = textureLoad(gathered, px, 0);
  if (ao.soften.z < 0.5) {
    return current;
  }
  let size = vec2<f32>(textureDimensions(gathered));
  let uv = position.xy / size;
  let front = unproject(uv, -1.0);
  let back = unproject(uv, 1.0);
  let p = mix(front, back, (-current.a - front.z) / (back.z - front.z));
  let clip = ao.before * vec4<f32>(p, 1.0);
  if (clip.w <= 0.0) {
    return current;
  }
  let there = vec2<f32>(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
  if (min(there.x, there.y) < 0.0 || max(there.x, there.y) > 1.0) {
    return current;
  }
  let old = textureLoad(history, clamp(vec2<i32>(there * size), vec2<i32>(0), last), 0);
  let moved = abs(old.a - current.a);
  let direction = unpackDirection(current.gb);
  let before = unpackDirection(old.gb);
  let same = clamp((dot(before, direction) - 0.5) * 2.0, 0.0, 1.0);
  if (moved > max(0.03, current.a * 0.025) || same <= 0.0) {
    return current;
  }
  var low = current.r;
  var high = current.r;
  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      let near = textureLoad(gathered, clamp(px + vec2<i32>(x, y), vec2<i32>(0), last), 0).r;
      low = min(low, near);
      high = max(high, near);
    }
  }
  let change = clamp(moved / max(current.a, 0.1), 0.0, 1.0);
  let room = 0.08 * (1.0 + change);
  let kept = clamp(old.r, max(0.04, low - room), min(1.0, high + room));
  let weight = 0.88 * same * (1.0 - change * 0.75);
  return vec4<f32>(mix(current.r, kept, weight), packDirection(normalize(mix(direction, before, weight))), current.a);
}
`

// occlusionApplyWGSL blurs along the surface and dims what the ambient light adds.
const occlusionApplyWGSL = occlusionCommonWGSL + `
@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var occlusion : texture_2d<f32>;
@group(0) @binding(2) var occlusionSampler : sampler;
@group(0) @binding(3) var normalRoughness : texture_2d<f32>;
@group(0) @binding(4) var<uniform> ao : OcclusionUniforms;

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let color = textureLoad(sceneColor, px, 0);
  let center = textureLoad(occlusion, px, 0);
  let direction = unpackDirection(center.gb);
  let size = vec2<f32>(textureDimensions(occlusion));
  var sum = center.rgb;
  var total = 1.0;
  if (ao.soften.x > 0.01) {
    for (var y = -1; y <= 1; y = y + 1) {
      for (var x = -1; x <= 1; x = x + 1) {
        if (x == 0 && y == 0) {
          continue;
        }
        let step = vec2<f32>(f32(x), f32(y));
        let near = textureSampleLevel(occlusion, occlusionSampler, clamp((position.xy + step * ao.soften.x) / size, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
        let gap = abs(near.a - center.a) / max(center.a, 0.25);
        let agree = max(dot(unpackDirection(near.gb), direction), 0.0);
        let weight = exp(-0.5 * dot(step, step) - gap * 24.0) * agree * agree * agree * agree;
        sum = sum + near.rgb * weight;
        total = total + weight;
      }
    }
  }
  let open = clamp(sum.r / total, 0.04, 1.0);
  let bent = unpackDirection(sum.gb / total);
  let ambient = min(color.rgb, ao.ambient.rgb);
  // Light bounces between bright surfaces, so they darken less.
  let albedo = clamp(ambient * clamp(vec3<f32>(0.5) + 0.5 * bent, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(0.0), vec3<f32>(0.95));
  let a = 2.0404 * albedo - vec3<f32>(0.3324);
  let b = -4.7951 * albedo + vec3<f32>(0.6417);
  let c = 2.7552 * albedo + vec3<f32>(0.6903);
  let bounced = clamp(((open * a + b) * open + c) * open, vec3<f32>(0.04), vec3<f32>(1.0));
  var roughness = 1.0;
  if (ao.quality.w > 0.5) {
    roughness = textureLoad(normalRoughness, px, 0).a;
  }
  let mirrored = clamp(pow(clamp(direction.z, 0.0, 1.0) + open, exp2(-16.0 * roughness - 1.0)) - 1.0 + open, 0.0, 1.0);
  let dimmed = mix(ambient, ambient * bounced, ao.soften.y) * min(1.0, mirrored / open);
  return vec4<f32>(max(color.rgb - ambient, vec3<f32>(0.0)) + dimmed, color.a);
}
`

// occlusionLayer runs the GTAO effect. It holds nothing while no frame asks for it.
type occlusionLayer struct {
	occlusion        [3]gpu.RenderPipeline // gather, blend, apply
	occlusionUniform gpu.Buffer
	occlusionWritten [occlusionUniformSize]byte
	occlusionTex     [3]gpu.Texture // gathered, then the two histories
	occlusionViews   [3]gpu.TextureView
	occlusionSize    [2]int
	occlusionGroups  [7]gpu.BindGroup // gather, blend into each history, apply from each to both targets
	occlusionReads   [7]gpu.TextureView
	occlusionNormals gpu.TextureView // what the groups read as normals
	occlusionFrames  int             // frames in the history
	occlusionDrawn   mat4            // matrix of the last frame
	occlusionPending mat4            // matrix of this frame, kept when it was submitted
	occlusionActive  bool
}

// prepareOcclusion builds the effect and writes its numbers. drawn is the matrix of
// the main pass.
func (r *Renderer) prepareOcclusion(b *engine.RenderBundle, effects []nativePostFXEffect, drawn mat4, depthView gpu.TextureView, width, height int) error {
	index := nativeEffectIndex(effects, nativePostFXOcclusion)
	r.occlusionActive = index >= 0
	if index < 0 {
		if r.occlusionUniform != nil {
			r.destroyOcclusion()
		}
		return nil
	}
	if err := r.ensureOcclusion(width, height); err != nil {
		return err
	}
	normals := r.normalsInput()
	if r.occlusionNormals != normals || r.occlusionReads[0] != depthView {
		r.dropOcclusionGroups()
		r.occlusionNormals = normals
	}
	if err := r.keepOcclusionGroup(0, 0, depthView, "gather", gpu.BindGroupEntry{Binding: 0, TextureView: depthView}, gpu.BindGroupEntry{Binding: 1, TextureView: normals}, gpu.BindGroupEntry{Binding: 2, Buffer: r.occlusionUniform, Size: occlusionUniformSize}); err != nil {
		return err
	}
	r.occlusionPending = drawn
	data := r.occlusionUniforms(b, b.PostEffects[effects[index].order], drawn)
	if data != r.occlusionWritten {
		r.device.Queue().WriteBuffer(r.occlusionUniform, 0, data[:])
		r.occlusionWritten = data
	}
	return nil
}

func (r *Renderer) occlusionUniforms(b *engine.RenderBundle, effect engine.RenderPostEffect, drawn mat4) (out [occlusionUniformSize]byte) {
	var values [occlusionUniformSize / 4]float32
	inverseView := screenMatrices(values[:48], b.Camera, drawn)
	before, history := drawn, float32(0)
	if r.occlusionFrames > 0 {
		before, history = r.occlusionDrawn, 1
	}
	mulInto(values[48:64], before, inverseView)
	radius := postSetting(effect, "radius", 4, 1, 64)
	if effect.Radius > 0 {
		radius = float32(min(max(effect.Radius, 1), 64))
	}
	intensity := postSetting(effect, "intensity", 0.55, 0, 2)
	if effect.Intensity > 0 {
		intensity = float32(min(effect.Intensity, 2))
	}
	copy(values[64:], []float32{
		min(radius*4, 96), intensity, postSetting(effect, "bias", 0.01, 0.0001, 1), postSetting(effect, "falloff", 1, 0.05, 1e6),
		float32(int(postSetting(effect, "slices", 3, 1, 8))), float32(int(postSetting(effect, "steps", 6, 2, 12))), float32(r.occlusionFrames % 1024), 0,
		postSetting(effect, "bilateralBlur", 1, 0, 2), postSetting(effect, "indirectStrength", 1, 0, 1), history, 0,
	})
	if r.normals.active {
		values[71] = 1
	}
	// The browser takes this for the ambient light of a scene, and dims no more.
	strength := b.Environment.EnvIntensity
	if strength == 0 {
		strength = 1
	}
	strength = max(0.05, b.Environment.AmbientIntensity+float64(strength*0.5))
	for i, channel := range parseCSSColor(b.Environment.AmbientColor, [3]float32{0.22, 0.25, 0.3}) {
		values[76+i] = float32(float64(channel) * strength)
	}
	putFloat32s(out[:], values[:])
	return out
}

func (r *Renderer) ensureOcclusion(width, height int) error {
	for i, pass := range [...]struct {
		label, source string
		format        gpu.TextureFormat
	}{
		{"bundle.occlusion.gather", occlusionGatherWGSL, gpu.FormatRGBA16Float},
		{"bundle.occlusion.blend", occlusionBlendWGSL, gpu.FormatRGBA16Float},
		{"bundle.postfx.occlusion", occlusionApplyWGSL, r.hdrFormat},
	} {
		if r.occlusion[i] != nil {
			continue
		}
		pipeline, err := r.temporalPass(pass.label, pass.source, "fs_main", pass.format)
		if err != nil {
			return err
		}
		r.occlusion[i] = pipeline
	}
	if r.occlusionUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: occlusionUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.occlusion.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.occlusion: %w", err)
		}
		r.occlusionUniform, r.occlusionWritten = buffer, [occlusionUniformSize]byte{}
	}
	if r.occlusionSize != [2]int{width, height} {
		r.destroyOcclusionTargets()
	}
	for i := range r.occlusionTex {
		if r.occlusionTex[i] != nil {
			continue
		}
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: width, Height: height, Format: gpu.FormatRGBA16Float,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.occlusion.target"})
		if err != nil {
			return fmt.Errorf("bundle.occlusion: %w", err)
		}
		r.occlusionTex[i], r.occlusionViews[i] = texture, texture.CreateView()
	}
	r.occlusionSize = [2]int{width, height}
	return nil
}

// keepOcclusionGroup builds a bind group unless the one at index already reads source.
func (r *Renderer) keepOcclusionGroup(index, pass int, source gpu.TextureView, label string, entries ...gpu.BindGroupEntry) error {
	if r.occlusionGroups[index] != nil && r.occlusionReads[index] == source {
		return nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.occlusion[pass].GetBindGroupLayout(0), Entries: entries, Label: "bundle.occlusion." + label + ".bg"})
	if err != nil {
		return fmt.Errorf("bundle.occlusion: %w", err)
	}
	if r.occlusionGroups[index] != nil {
		r.occlusionGroups[index].Destroy()
	}
	r.occlusionGroups[index], r.occlusionReads[index] = group, source
	return nil
}

// recordOcclusion runs the first two passes and returns the bind group with which
// the last one dims source.
func (r *Renderer) recordOcclusion(enc gpu.CommandEncoder, source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	into := r.occlusionFrames % 2
	gathered, history, fresh := r.occlusionViews[0], r.occlusionViews[2-into], r.occlusionViews[1+into]
	uniform := gpu.BindGroupEntry{Binding: 2, Buffer: r.occlusionUniform, Size: occlusionUniformSize}
	if err := r.keepOcclusionGroup(1+into, 1, history, "blend", gpu.BindGroupEntry{Binding: 0, TextureView: gathered}, gpu.BindGroupEntry{Binding: 1, TextureView: history}, uniform); err != nil {
		return nil, err
	}
	index := 3 + into
	if scratch {
		index += 2
	}
	uniform.Binding = 4
	if err := r.keepOcclusionGroup(index, 2, source, "apply", gpu.BindGroupEntry{Binding: 0, TextureView: source}, gpu.BindGroupEntry{Binding: 1, TextureView: fresh},
		gpu.BindGroupEntry{Binding: 2, Sampler: r.presentSampler}, gpu.BindGroupEntry{Binding: 3, TextureView: r.occlusionNormals}, uniform); err != nil {
		return nil, err
	}
	r.drawFullscreen(enc, postSlotOcclusionGather, "bundle.occlusion.gather", gathered, r.occlusion[0], r.occlusionGroups[0])
	r.drawFullscreen(enc, postSlotOcclusionBlend, "bundle.occlusion.blend", fresh, r.occlusion[1], r.occlusionGroups[1+into])
	return r.occlusionGroups[index], nil
}

// keepOcclusion makes the submitted frame the history of the next one.
func (r *Renderer) keepOcclusion() {
	if r.occlusionActive {
		r.occlusionDrawn = r.occlusionPending
		r.occlusionFrames++
	}
}

func (r *Renderer) dropOcclusionGroups() {
	for i, group := range r.occlusionGroups {
		if group != nil {
			group.Destroy()
		}
		r.occlusionGroups[i], r.occlusionReads[i] = nil, nil
	}
}

func (r *Renderer) destroyOcclusionTargets() {
	r.dropOcclusionGroups()
	for i, texture := range r.occlusionTex {
		if texture != nil {
			texture.Destroy()
		}
		r.occlusionTex[i], r.occlusionViews[i] = nil, nil
	}
	r.occlusionFrames = 0
}

func (r *Renderer) destroyOcclusion() {
	r.destroyOcclusionTargets()
	if r.occlusionUniform != nil {
		r.occlusionUniform.Destroy()
	}
	for _, pipeline := range r.occlusion {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	r.occlusionLayer = occlusionLayer{}
}
