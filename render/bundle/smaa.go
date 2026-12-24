package bundle

import (
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const smaaUniformSize = 16

// smaaWGSL holds the three passes of the SMAA effect in the browser. They run on the
// finished picture. fs_edges marks the steps in brightness to the left (R) and above
// (G). fs_weights walks along each edge to both ends, rebuilds the line that the stair
// stands for and measures the area it covers of the pixel. fs_blend mixes each pixel
// with its neighbors by those areas, in linear light. render/gpu/headless runs a CPU
// copy.
const smaaWGSL = `
const LIGHT : bool = {{LIGHT}}; // the picture holds light, which the surface encodes

struct SmaaUniforms {
  threshold : f32,
  steps     : f32,
  corner    : f32,
  unused    : f32,
};

@group(0) @binding(0) var picture : texture_2d<f32>;
@group(0) @binding(1) var<uniform> smaa : SmaaUniforms;
@group(0) @binding(2) var edges : texture_2d<f32>;
@group(0) @binding(3) var weights : texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

fn pictureAt(p : vec2<i32>) -> vec3<f32> {
  return textureLoad(picture, clamp(p, vec2<i32>(0), vec2<i32>(textureDimensions(picture)) - 1), 0).rgb;
}

fn luma(p : vec2<i32>) -> f32 {
  var c = pictureAt(p);
  if (LIGHT) {
    c = pow(c, vec3<f32>(1.0 / 2.2));
  }
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// A step that stands next to one more than twice as large is no edge of its own.
@fragment
fn fs_edges(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let p = vec2<i32>(position.xy);
  let c = luma(p);
  let left = luma(p + vec2<i32>(-1, 0));
  let top = luma(p + vec2<i32>(0, -1));
  let d = abs(vec2<f32>(c - left, c - top));
  var e = step(vec2<f32>(smaa.threshold), d);
  if (e.x + e.y == 0.0) {
    return vec4<f32>(0.0);
  }
  let right = abs(c - luma(p + vec2<i32>(1, 0)));
  let bottom = abs(c - luma(p + vec2<i32>(0, 1)));
  let farther = max(abs(left - luma(p + vec2<i32>(-2, 0))), abs(top - luma(p + vec2<i32>(0, -2))));
  let largest = max(max(max(d.x, d.y), max(right, bottom)), farther);
  e = e * step(vec2<f32>(largest), 2.0 * d);
  return vec4<f32>(e, 0.0, 1.0);
}

fn edgeAt(p : vec2<i32>) -> vec2<f32> {
  let dims = vec2<i32>(textureDimensions(edges));
  if (p.x < 0 || p.y < 0 || p.x >= dims.x || p.y >= dims.y) {
    return vec2<f32>(0.0);
  }
  return textureLoad(edges, p, 0).rg;
}

// crossing reads the edge that stands across the one being followed.
fn crossing(p : vec2<i32>, level : bool) -> f32 {
  let e = edgeAt(p);
  return select(e.y, e.x, level);
}

fn rounding(goesOn : f32) -> f32 {
  return select(1.0, smaa.corner, goesOn > 0.0);
}

// walk follows the edge of p in one direction and returns the distance to its end and
// the height of the line there. level is set for a top edge. A crossing that runs on
// past one pixel is a corner of the shape.
fn walk(p : vec2<i32>, forward : bool, level : bool) -> vec2<f32> {
  let way = select(-1, 1, forward);
  let first = select(0, 1, forward);
  let ahead = select(vec2<i32>(0, 1), vec2<i32>(1, 0), level);
  let across = select(vec2<i32>(-1, 0), vec2<i32>(0, -1), level);
  let steps = i32(smaa.steps);
  var d = 0;
  for (var i = 0; i <= 32; i = i + 1) {
    let b = p + ahead * (way * d + first);
    let own = crossing(b, level);
    let other = crossing(b + across, level);
    if (own + other > 0.0) {
      var height = 0.0;
      if (own * other == 0.0) {
        height = 0.5 * (other * rounding(crossing(b + 2 * across, level)) - own * rounding(crossing(b - across, level)));
      }
      return vec2<f32>(f32(d), height);
    }
    if (d >= steps || crossing(p + ahead * (way * (d + 1)), !level) == 0.0) {
      break;
    }
    d = d + 1;
  }
  return vec2<f32>(f32(d), 0.0);
}

// span integrates the line from (x0, h0) to (x1, h1) over the pixel, below and above.
fn span(x0 : f32, x1 : f32, h0 : f32, h1 : f32) -> vec2<f32> {
  let a = max(x0, 0.0);
  let b = min(x1, 1.0);
  if (b <= a) {
    return vec2<f32>(0.0);
  }
  let v = (b - a) * (h0 + (h1 - h0) * (0.5 * (a + b) - x0) / (x1 - x0));
  return vec2<f32>(max(-v, 0.0), max(v, 0.0));
}

fn covered(p : vec2<i32>, level : bool) -> vec2<f32> {
  let back = walk(p, false, level);
  let on = walk(p, true, level);
  let middle = 0.5 * (on.x + 1.0 - back.x);
  return span(-back.x, middle, back.y, 0.0) + span(middle, on.x + 1.0, 0.0, on.y);
}

@fragment
fn fs_weights(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let p = vec2<i32>(position.xy);
  let e = edgeAt(p);
  var above = vec2<f32>(0.0);
  var left = vec2<f32>(0.0);
  if (e.y > 0.0) {
    above = covered(p, true);
  }
  if (e.x > 0.0) {
    left = covered(p, false);
  }
  return vec4<f32>(above, left);
}

fn weightAt(p : vec2<i32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(weights));
  if (p.x >= dims.x || p.y >= dims.y) {
    return vec4<f32>(0.0);
  }
  return textureLoad(weights, p, 0);
}

fn lightAt(p : vec2<i32>) -> vec3<f32> {
  let c = pictureAt(p);
  if (LIGHT) {
    return c;
  }
  return pow(c, vec3<f32>(2.2));
}

@fragment
fn fs_blend(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let p = vec2<i32>(position.xy);
  let own = weightAt(p);
  let up = own.x;
  let left = own.z;
  let down = weightAt(p + vec2<i32>(0, 1)).y;
  let right = weightAt(p + vec2<i32>(1, 0)).w;
  var color = pictureAt(p);
  if (up + left + down + right > 0.0) {
    var toward = vec2<i32>(0, -1);
    var before = up;
    var behind = down;
    if (max(left, right) > max(up, down)) {
      toward = vec2<i32>(-1, 0);
      before = left;
      behind = right;
    }
    color = lightAt(p) * (1.0 - before - behind) + lightAt(p + toward) * before + lightAt(p - toward) * behind;
    if (!LIGHT) {
      color = pow(color, vec3<f32>(1.0 / 2.2));
    }
  }
  return vec4<f32>(encodeOutput(color), 1.0);
}
`

// smaaLayer runs the SMAA effect. It holds nothing while no frame asks for it.
type smaaLayer struct {
	smaaPipelines [3]gpu.RenderPipeline // edges, weights, blend
	smaaGroups    [3]gpu.BindGroup
	smaaTextures  [2]gpu.Texture // edges, weights
	smaaViews     [2]gpu.TextureView
	smaaUniform   gpu.Buffer
	smaaWritten   [smaaUniformSize]byte
	smaaPicture   gpu.TextureView // what the groups read
}

// smaaEffect finds the effect. Like FXAA it needs no light, because it runs on the
// finished picture.
func smaaEffect(effects []engine.RenderPostEffect) int {
	for i := range effects {
		if isPostEffect(effects[i], "smaa") {
			return i
		}
	}
	return -1
}

// smaaSettings reads the effect with the defaults and ranges of the browser, where
// zero or less takes the default.
func smaaSettings(effect engine.RenderPostEffect) (out [smaaUniformSize]byte) {
	setting := func(value, unset, low, high float64) float32 {
		if !(value > 0) || math.IsInf(value, 1) {
			value = unset
		}
		return float32(min(max(value, low), high))
	}
	threshold := effect.Threshold
	if threshold == 0 {
		threshold = effect.Params["threshold"]
	}
	putFloat32s(out[:], []float32{
		setting(threshold, 0.05, 0.02, 0.5),
		setting(math.Round(effect.Params["maxSearchSteps"]), 32, 4, 32),
		setting(effect.Params["cornerRounding"], 0.25, 0, 1),
	})
	return out
}

// smaaSource completes the shader for the format of the surface.
func smaaSource(format gpu.TextureFormat) string {
	hdr10 := surfaceUsesHDR10(format)
	light := hdr10 || format == gpu.FormatRGBA8UnormSRGB || format == gpu.FormatBGRA8UnormSRGB
	return strings.Replace(smaaWGSL, "{{LIGHT}}", fmt.Sprint(light), 1) + surfaceEncodingWGSL(hdr10)
}

// prepareSMAA builds the passes for the finished picture of this size and writes the
// settings.
func (r *Renderer) prepareSMAA(effect engine.RenderPostEffect) error {
	if r.smaaPipelines[2] == nil {
		source := smaaSource(r.surfaceFormat)
		for i, pass := range [...]struct {
			label, entry string
			format       gpu.TextureFormat
		}{
			{"bundle.smaa.edges", "fs_edges", gpu.FormatRGBA8Unorm}, {"bundle.smaa.weights", "fs_weights", gpu.FormatRGBA8Unorm},
			{"bundle.postfx.smaa", "fs_blend", r.surfaceFormat},
		} {
			if r.smaaPipelines[i] != nil {
				continue
			}
			pipeline, err := r.temporalPass(pass.label, source, pass.entry, pass.format)
			if err != nil {
				return err
			}
			r.smaaPipelines[i] = pipeline
		}
	}
	if r.smaaUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: smaaUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.smaa.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.smaa: %w", err)
		}
		r.smaaUniform, r.smaaWritten = buffer, [smaaUniformSize]byte{}
	}
	if settings := smaaSettings(effect); settings != r.smaaWritten {
		r.device.Queue().WriteBuffer(r.smaaUniform, 0, settings[:])
		r.smaaWritten = settings
	}
	if r.smaaPicture == r.postFXView {
		return nil
	}
	r.dropSMAATargets()
	for i := range r.smaaTextures {
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: r.postFXWidth, Height: r.postFXHeight, Format: gpu.FormatRGBA8Unorm,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.smaa"})
		if err != nil {
			return fmt.Errorf("bundle.smaa: %w", err)
		}
		r.smaaTextures[i], r.smaaViews[i] = texture, texture.CreateView()
	}
	settings := gpu.BindGroupEntry{Binding: 1, Buffer: r.smaaUniform, Size: smaaUniformSize}
	for i, entries := range [...][]gpu.BindGroupEntry{
		{{Binding: 0, TextureView: r.postFXView}, settings},
		{settings, {Binding: 2, TextureView: r.smaaViews[0]}},
		{{Binding: 0, TextureView: r.postFXView}, {Binding: 3, TextureView: r.smaaViews[1]}},
	} {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.smaaPipelines[i].GetBindGroupLayout(0), Entries: entries, Label: "bundle.smaa.bg"})
		if err != nil {
			return fmt.Errorf("bundle.smaa: %w", err)
		}
		r.smaaGroups[i] = group
	}
	r.smaaPicture = r.postFXView
	return nil
}

// recordSMAA writes the finished picture to the surface.
func (r *Renderer) recordSMAA(enc gpu.CommandEncoder, surfaceView gpu.TextureView) {
	r.drawFullscreen(enc, postSlotSMAAEdges, "bundle.smaa.edges", r.smaaViews[0], r.smaaPipelines[0], r.smaaGroups[0])
	r.drawFullscreen(enc, postSlotSMAAWeights, "bundle.smaa.weights", r.smaaViews[1], r.smaaPipelines[1], r.smaaGroups[1])
	r.drawFullscreen(enc, postSlotFXAA, "bundle.postfx.smaa", surfaceView, r.smaaPipelines[2], r.smaaGroups[2])
}

func (r *Renderer) dropSMAATargets() {
	for i, group := range r.smaaGroups {
		if group != nil {
			group.Destroy()
		}
		r.smaaGroups[i] = nil
	}
	for i, texture := range r.smaaTextures {
		if texture != nil {
			texture.Destroy()
		}
		r.smaaTextures[i], r.smaaViews[i] = nil, nil
	}
	r.smaaPicture = nil
}

func (r *Renderer) destroySMAA() {
	r.dropSMAATargets()
	for _, pipeline := range r.smaaPipelines {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	if r.smaaUniform != nil {
		r.smaaUniform.Destroy()
	}
	r.smaaLayer = smaaLayer{}
}
