package bundle

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const motionBlurUniformSize = 160

// Motion blur works like that of the browser, after McGuire et al., "A
// Reconstruction Filter for Plausible Motion Blur". Every pixel gets its way
// through the frame, a tile keeps the longest one in it, and then the longest of
// its neighbors. The last pass gathers along that way and along the pixel's own. It
// weighs each sample by its depth and by how far its own way reaches.
// render/gpu/headless runs a CPU copy.
var (
	motionBlurVelocityWGSL = motionBlurHeadWGSL + `
@group(0) @binding(0) var<uniform> blur : BlurUniforms;
@group(0) @binding(1) var sceneDepth : texture_depth_2d;
@group(0) @binding(2) var motionVectors : texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy);
  let size = vec2<f32>(textureDimensions(sceneDepth));
  let uv = position.xy / size;
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, textureLoad(sceneDepth, pixel, 0) * 2.0 - 1.0, 1.0);
  let w = dot(blur.inverseW, clip);
  let away = clamp(dot(blur.currentDistance, clip) / w, 0.0, 60000.0);
  var way = vec2<f32>(0.0);
  let previous = blur.toPrevious * clip;
  if (previous.w / w > 0.0) {
    way = vec2<f32>(previous.x / previous.w * 0.5 + 0.5, 0.5 - previous.y / previous.w * 0.5) - uv;
  }
  if (blur.jitter.z > 0.5) {
    let vector = textureLoad(motionVectors, pixel, 0);
    if (vector.w > 0.0 && abs(vector.z - away) <= 0.02 * away + 0.02) {
      way = vector.xy;
    }
  }
  way = (way + blur.jitter.xy) * size * blur.params.x;
  let len = length(way);
  if (len > blur.params.y) {
    way = way * (blur.params.y / len);
  }
  if (len < 0.5) {
    way = vec2<f32>(0.0);
  }
  return vec4<f32>(way, away, 1.0);
}
`
	motionBlurTileWGSL = motionBlurHeadWGSL + `
@group(0) @binding(0) var<uniform> blur : BlurUniforms;
@group(0) @binding(1) var velocity : texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(velocity));
  let tile = i32(blur.params.z);
  let first = vec2<i32>(position.xy) * tile;
  let end = min(first + vec2<i32>(tile, tile), size);
  var longest = vec2<f32>(0.0);
  for (var y = first.y; y < end.y; y = y + 1) {
    for (var x = first.x; x < end.x; x = x + 1) {
      let way = textureLoad(velocity, vec2<i32>(x, y), 0).xy;
      if (dot(way, way) > dot(longest, longest)) {
        longest = way;
      }
    }
  }
  return vec4<f32>(longest, 0.0, 1.0);
}
`
	motionBlurNeighborWGSL = motionBlurHeadWGSL + `
@group(0) @binding(0) var tiles : texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let last = vec2<i32>(textureDimensions(tiles)) - vec2<i32>(1, 1);
  var longest = vec2<f32>(0.0);
  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      let way = textureLoad(tiles, clamp(vec2<i32>(position.xy) + vec2<i32>(x, y), vec2<i32>(0, 0), last), 0).xy;
      if (dot(way, way) > dot(longest, longest)) {
        longest = way;
      }
    }
  }
  return vec4<f32>(longest, 0.0, 1.0);
}
`
	motionBlurGatherWGSL = motionBlurHeadWGSL + `
@group(0) @binding(0) var<uniform> blur : BlurUniforms;
@group(0) @binding(1) var sceneColor : texture_2d<f32>;
@group(0) @binding(2) var velocity : texture_2d<f32>;
@group(0) @binding(3) var tiles : texture_2d<f32>;

fn cone(apart : f32, len : f32) -> f32 {
  return clamp(1.0 - apart / max(len, 0.0001), 0.0, 1.0);
}

fn cylinder(apart : f32, len : f32) -> f32 {
  return 1.0 - smoothstep(0.95 * len, 1.05 * len, apart);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy);
  let last = vec2<i32>(textureDimensions(sceneColor)) - vec2<i32>(1, 1);
  let color = textureLoad(sceneColor, pixel, 0);
  let around = textureLoad(tiles, pixel / i32(blur.params.z), 0).xy;
  if (length(around) < 0.5) {
    return color;
  }
  let here = textureLoad(velocity, pixel, 0);
  let reach = length(here.xy);
  let noise = fract(52.9829189 * fract(dot(position.xy, vec2<f32>(0.06711056, 0.00583715)))) - 0.5;
  let extent = max(0.25, here.z * 0.1);
  let count = i32(blur.params.w);
  var weight = 1.0 / max(reach, 0.5) * f32(count) / 40.0;
  var sum = color.rgb * weight;
  for (var i = 0; i < count; i = i + 1) {
    // The samples take turns between the way of the neighbors and the pixel's own.
    var along = around;
    if (i % 2 == 1 && reach > 0.5) {
      along = here.xy;
    }
    let t = (f32(i) + 0.5 + noise * 0.5) / f32(count) * 2.0 - 1.0;
    let at = clamp(vec2<i32>(position.xy + along * t), vec2<i32>(0, 0), last);
    let there = textureLoad(velocity, at, 0);
    let apart = length(vec2<f32>(at) + 0.5 - position.xy);
    let nearer = clamp(1.0 - (there.z - here.z) / extent, 0.0, 1.0);
    let farther = clamp(1.0 - (here.z - there.z) / extent, 0.0, 1.0);
    let thereReach = length(there.xy);
    var aligned = 1.0;
    if (thereReach >= 0.5) {
      aligned = 0.35 + 0.65 * abs(dot(there.xy, along)) / (thereReach * length(along));
    }
    let share = (nearer * cone(apart, thereReach) + farther * cone(apart, reach) + cylinder(apart, thereReach) * cylinder(apart, reach) * 2.0) * aligned;
    sum = sum + textureLoad(sceneColor, at, 0).rgb * share;
    weight = weight + share;
  }
  return vec4<f32>(sum / max(weight, 0.0001), color.a);
}
`
)

// The first rows are those of the TAA effect.
const motionBlurHeadWGSL = `
struct BlurUniforms {
  toPrevious       : mat4x4<f32>, // clip space of this frame to that of the last
  inverseW         : vec4<f32>,   // w of the world position behind a clip position
  currentDistance  : vec4<f32>,
  previousDistance : vec4<f32>,
  jitter           : vec4<f32>,   // shift of this frame in xy, as part of the frame; z is 1 when meshes moved
  params           : vec4<f32>,   // strength, longest blur in pixels, tile size, samples
};

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}
`

// motionBlurLayer runs the MotionBlur effect on the motion that temporalLayer
// follows. It holds nothing while no frame asks for it.
type motionBlurLayer struct {
	blurReady     bool // the last frame says where this one came from
	blurPipelines [4]gpu.RenderPipeline
	blurUniform   gpu.Buffer
	blurTargets   [3]gpu.Texture // velocity, longest per tile, longest around it
	blurViews     [3]gpu.TextureView
	blurSize      [3]int
	blurGroups    [5]gpu.BindGroup   // one per pass, and the last pass from the scratch target
	blurReads     [2]gpu.TextureView // what the last pass reads
	blurDepth     gpu.TextureView
	blurVectors   gpu.TextureView
}

// motionBlurEffect returns the first effect of its kind, or nil.
func motionBlurEffect(effects []engine.RenderPostEffect) *engine.RenderPostEffect {
	for i := range effects {
		if isPostEffect(effects[i], "motionblur") {
			return &effects[i]
		}
	}
	return nil
}

// blursTo reports whether the way from camera c to next can be drawn as motion. A
// jump of ten units or a pause of a quarter of a second is a cut, as in the browser.
func (c temporalCamera) blursTo(next temporalCamera) bool {
	x, y, z := next.record.X-c.record.X, next.record.Y-c.record.Y, next.record.Z-c.record.Z
	return c.size == next.size && x*x+y*y+z*z < 100 && math.Abs(next.time-c.time) <= 0.25
}

// prepareMotionBlur builds the effect and writes its numbers. It follows
// finishTemporal, which finds the meshes that moved.
func (r *Renderer) prepareMotionBlur(b *engine.RenderBundle, drawn mat4, depthView gpu.TextureView, width, height int) error {
	effect := motionBlurEffect(b.PostEffects)
	if effect == nil {
		if r.blurUniform != nil {
			r.destroyMotionBlur()
		}
		return nil
	}
	if !r.blurReady {
		return nil
	}
	params := motionBlurSettings(*effect, height)
	if err := r.ensureMotionBlur(width, height, int(params[2])); err != nil {
		return err
	}
	values := r.motionRows(drawn)
	copy(values[32:], params[:])
	var data [motionBlurUniformSize]byte
	putFloat32s(data[:], values[:])
	r.device.Queue().WriteBuffer(r.blurUniform, 0, data[:])

	vectors := r.motionViews[0]
	if vectors == nil {
		vectors = r.blurViews[2] // the shader reads no vector then
	}
	if r.blurGroups[0] == nil || r.blurDepth != depthView || r.blurVectors != vectors {
		if err := r.bindMotionBlur(0, gpu.BindGroupEntry{Buffer: r.blurUniform, Size: motionBlurUniformSize}, depthView, vectors); err != nil {
			return err
		}
		r.blurDepth, r.blurVectors = depthView, vectors
	}
	return nil
}

// motionBlurSettings holds the strength, the longest blur in pixels, the tile size
// and the number of samples. As in the browser, the blur grows with the height of
// the frame and stays within a tile.
func motionBlurSettings(effect engine.RenderPostEffect, height int) [4]float32 {
	positive := func(name string, unset, low, high float64) float32 {
		if value := effect.Params[name]; !(value > 0) {
			return float32(unset)
		}
		return postSetting(effect, name, unset, low, high)
	}
	tile := float32(int(positive("tileSize", 24, 4, 64)))
	longest := positive("maxBlur", 32, 1, 128) * max(0.25, float32(height)/1080)
	return [4]float32{positive("strength", 0.5, 0.01, 1), max(1, min(longest, tile)), tile, float32(int(positive("samples", 10, 1, 64)))}
}

func (r *Renderer) ensureMotionBlur(width, height, tile int) error {
	if r.blurUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: motionBlurUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.motionBlur.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.motionBlur: %w", err)
		}
		r.blurUniform = buffer
	}
	for i, pass := range [...]struct{ label, source string }{
		{"bundle.motionBlur.velocity", motionBlurVelocityWGSL}, {"bundle.motionBlur.tiles", motionBlurTileWGSL},
		{"bundle.motionBlur.neighbors", motionBlurNeighborWGSL}, {"bundle.postfx.motionBlur", motionBlurGatherWGSL},
	} {
		if r.blurPipelines[i] != nil {
			continue
		}
		format := gpu.FormatRGBA16Float
		if i == 3 {
			format = r.hdrFormat
		}
		pipeline, err := r.temporalPass(pass.label, pass.source, "fs_main", format)
		if err != nil {
			return err
		}
		r.blurPipelines[i] = pipeline
	}
	if size := [3]int{width, height, tile}; r.blurSize != size {
		r.dropMotionBlurTargets()
		r.blurSize = size
	}
	for i := range r.blurTargets {
		if r.blurTargets[i] != nil {
			continue
		}
		desc := gpu.TextureDesc{Width: width, Height: height, Format: gpu.FormatRGBA16Float,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.motionBlur.target"}
		if i > 0 {
			desc.Width, desc.Height = (width+tile-1)/tile, (height+tile-1)/tile
		}
		texture, err := r.device.CreateTexture(desc)
		if err != nil {
			return fmt.Errorf("bundle.motionBlur: %w", err)
		}
		r.blurTargets[i], r.blurViews[i] = texture, texture.CreateView()
	}
	uniform := gpu.BindGroupEntry{Buffer: r.blurUniform, Size: motionBlurUniformSize}
	if r.blurGroups[1] == nil {
		if err := r.bindMotionBlur(1, uniform, r.blurViews[0]); err != nil {
			return err
		}
	}
	if r.blurGroups[2] == nil {
		return r.bindMotionBlur(2, gpu.BindGroupEntry{TextureView: r.blurViews[1]})
	}
	return nil
}

// bindMotionBlur makes a bind group anew, from its first entry and the views behind.
func (r *Renderer) bindMotionBlur(index int, first gpu.BindGroupEntry, views ...gpu.TextureView) error {
	entries := []gpu.BindGroupEntry{first}
	for i, view := range views {
		entries = append(entries, gpu.BindGroupEntry{Binding: i + 1, TextureView: view})
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.blurPipelines[min(index, 3)].GetBindGroupLayout(0), Entries: entries, Label: "bundle.motionBlur.bg"})
	if err != nil {
		return fmt.Errorf("bundle.motionBlur: %w", err)
	}
	if r.blurGroups[index] != nil {
		r.blurGroups[index].Destroy()
	}
	r.blurGroups[index] = group
	return nil
}

// recordMotionBlur finds the way of each pixel and returns the bind group with
// which the last pass blurs source.
func (r *Renderer) recordMotionBlur(enc gpu.CommandEncoder, source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	index := 0
	if scratch {
		index = 1
	}
	if r.blurGroups[3+index] == nil || r.blurReads[index] != source {
		if err := r.bindMotionBlur(3+index, gpu.BindGroupEntry{Buffer: r.blurUniform, Size: motionBlurUniformSize}, source, r.blurViews[0], r.blurViews[2]); err != nil {
			return nil, err
		}
		r.blurReads[index] = source
	}
	for i, label := range [...]string{"bundle.motionBlur.velocity", "bundle.motionBlur.tiles", "bundle.motionBlur.neighbors"} {
		r.drawFullscreen(enc, postSlotMotionBlur+postPassSlot(i), label, r.blurViews[i], r.blurPipelines[i], r.blurGroups[i])
	}
	return r.blurGroups[3+index], nil
}

func (r *Renderer) dropMotionBlurTargets() {
	for i, group := range r.blurGroups {
		if group != nil {
			group.Destroy()
		}
		r.blurGroups[i] = nil
	}
	for i, texture := range r.blurTargets {
		if texture != nil {
			texture.Destroy()
		}
		r.blurTargets[i], r.blurViews[i] = nil, nil
	}
	r.blurReads, r.blurDepth, r.blurVectors = [2]gpu.TextureView{}, nil, nil
}

func (r *Renderer) destroyMotionBlur() {
	r.dropMotionBlurTargets()
	for _, pipeline := range r.blurPipelines {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	if r.blurUniform != nil {
		r.blurUniform.Destroy()
	}
	r.motionBlurLayer = motionBlurLayer{}
}
