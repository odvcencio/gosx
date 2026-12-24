package bundle

import (
	"fmt"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The Sharpen and Grain effects work on the colors of the screen, as in the
// browser. render/gpu/headless runs a CPU copy of both.
const (
	finishHeadWGSL = `
@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var<uniform> settings : vec4<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}
`
	// sharpenWGSL is the contrast-adaptive sharpening RCAS of AMD's FidelityFX. The
	// settings are the strength and the limit against ringing.
	sharpenWGSL = finishHeadWGSL + `
fn colorAt(at : vec2<i32>, scale : f32) -> vec3<f32> {
  let last = vec2<i32>(textureDimensions(sceneColor)) - vec2<i32>(1, 1);
  return clamp(textureLoad(sceneColor, clamp(at, vec2<i32>(0, 0), last), 0).rgb / scale, vec3<f32>(0.0), vec3<f32>(1.0));
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let whole = textureLoad(sceneColor, px, 0);
  let scale = max(1.0, max(whole.r, max(whole.g, whole.b)));
  let color = colorAt(px, scale);
  let up = colorAt(px + vec2<i32>(0, -1), scale);
  let down = colorAt(px + vec2<i32>(0, 1), scale);
  let left = colorAt(px + vec2<i32>(-1, 0), scale);
  let right = colorAt(px + vec2<i32>(1, 0), scale);
  let low = min(min(up, down), min(left, right));
  let high = max(max(up, down), max(left, right));
  let room = min(min(low, color) / max(4.0 * high, vec3<f32>(1e-4)), (vec3<f32>(1.0) - max(high, color)) / max(4.0 * (vec3<f32>(1.0) - low), vec3<f32>(1e-4)));
  let limit = clamp(0.25 - 0.18 * settings.y, 0.04, 0.25);
  let lobe = max(-limit, -min(room.r, min(room.g, room.b)));
  let weight = clamp(lobe * settings.x, -0.24, 0.0);
  let sharp = (color + weight * (up + down + left + right)) / (1.0 + 4.0 * weight);
  return vec4<f32>(max(sharp * scale, vec3<f32>(0.0)), whole.a);
}
`
	// grainWGSL adds the same noise to every frame, weaker on dark colors, and a
	// step of 1/255 against bands. The setting is the intensity.
	grainWGSL = finishHeadWGSL + `
@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let whole = textureLoad(sceneColor, vec2<i32>(position.xy), 0);
  let noise = fract(52.9829189 * fract(dot(position.xy, vec2<f32>(0.06711056, 0.00583715)))) - 0.5;
  let luma = max(dot(whole.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
  let grained = max(whole.rgb + vec3<f32>(noise * settings.x * (0.4 + 0.6 * sqrt(luma))), vec3<f32>(0.0));
  return vec4<f32>(grained + vec3<f32>(noise / 255.0), whole.a);
}
`
)

// finishPass runs one of the two effects. It holds nothing while no frame asks for
// it.
type finishPass struct {
	pipeline gpu.RenderPipeline
	uniform  gpu.Buffer
	written  [2]float32
	groups   [2]gpu.BindGroup   // from the scene and from the scratch target
	reads    [2]gpu.TextureView // what each group reads
}

// finishLayer holds the Sharpen pass, then the Grain pass.
type finishLayer struct {
	finish     [2]finishPass
	earlyEdges finishPass // FXAA in front of the two
}

func sharpenSettings(effect engine.RenderPostEffect) [2]float32 {
	return [2]float32{postSetting(effect, "strength", 0.5, 0, 1), postSetting(effect, "clamp", 0.25, 0, 1)}
}

func grainIntensity(effect engine.RenderPostEffect) float32 {
	return float32(min(max(postEffectNumber(effect, "intensity", 0.015), 0), 0.1))
}

// withEarlyEdges moves FXAA in front of the first sharpen or grain that works on the
// colors of the screen, because FXAA would take back much of both. An FXAA effect
// that the scene lists behind them stays last, as the scene asks.
func withEarlyEdges(effects []nativePostFXEffect, listed []engine.RenderPostEffect, plan tonePlan) []nativePostFXEffect {
	first := 0
	for first < len(effects) && (effects[first].order < plan.at || effects[first].kind != nativePostFXSharpen && effects[first].kind != nativePostFXGrain) {
		first++
	}
	if first == len(effects) || smaaEffect(listed) >= 0 {
		return effects
	}
	smooth, history := -1, false
	for i := range listed {
		history = history || isPostEffect(listed[i], "taa")
		if isPostEffect(listed[i], "fxaa") {
			smooth = i
		}
	}
	if smooth > effects[first].order || (smooth < 0 && history) {
		return effects
	}
	return slices.Insert(effects, first, nativePostFXEffect{kind: nativePostFXEdges, order: effects[first].order})
}

// prepareEarlyEdges builds the FXAA pass that withEarlyEdges put among the effects.
func (r *Renderer) prepareEarlyEdges(effects []nativePostFXEffect) error {
	if nativeEffectIndex(effects, nativePostFXEdges) < 0 {
		r.earlyEdges.destroy()
		return nil
	}
	if r.earlyEdges.pipeline != nil {
		return nil
	}
	pipeline, err := r.temporalPass("bundle.postfx.edges", fxaa311WGSL(false), "fs_main", r.hdrFormat)
	r.earlyEdges.pipeline = pipeline
	return err
}

// prepareFinish builds the effects that this frame runs and writes their numbers.
func (r *Renderer) prepareFinish(listed []engine.RenderPostEffect, effects []nativePostFXEffect) error {
	if len(effects) == 0 && r.finishLayer == (finishLayer{}) {
		return nil
	}
	if err := r.prepareEarlyEdges(effects); err != nil {
		return err
	}
	for i, kind := range [...]nativePostFXKind{nativePostFXSharpen, nativePostFXGrain} {
		pass := &r.finish[i]
		index := nativeEffectIndex(effects, kind)
		if index < 0 {
			pass.destroy()
			continue
		}
		effect := listed[effects[index].order]
		label, source, settings := "bundle.postfx.sharpen", sharpenWGSL, [2]float32{}
		if kind == nativePostFXGrain {
			label, source = "bundle.postfx.grain", grainWGSL
			settings[0] = grainIntensity(effect)
		} else {
			settings = sharpenSettings(effect)
		}
		if pass.pipeline == nil {
			pipeline, err := r.temporalPass(label, source, "fs_main", r.hdrFormat)
			if err != nil {
				return err
			}
			pass.pipeline = pipeline
		}
		written := pass.uniform != nil
		if !written {
			buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: 16, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.finish.uniform"})
			if err != nil {
				return fmt.Errorf("%s: %w", label, err)
			}
			pass.uniform = buffer
		}
		if !written || pass.written != settings {
			r.device.Queue().WriteBuffer(pass.uniform, 0, r.vec4Bytes(settings[0], settings[1], 0, 0))
			pass.written = settings
		}
	}
	return nil
}

// group returns the bind group with which the pass draws source.
func (p *finishPass) group(device gpu.Device, sampler gpu.Sampler, source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	index := 0
	if scratch {
		index = 1
	}
	if p.groups[index] != nil && p.reads[index] == source {
		return p.groups[index], nil
	}
	second := gpu.BindGroupEntry{Binding: 1, Sampler: sampler}
	if p.uniform != nil {
		second = gpu.BindGroupEntry{Binding: 1, Buffer: p.uniform, Size: 16}
	}
	group, err := device.CreateBindGroup(gpu.BindGroupDesc{Layout: p.pipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
		{Binding: 0, TextureView: source}, second,
	}, Label: "bundle.finish.bg"})
	if err != nil {
		return nil, fmt.Errorf("bundle.finish: %w", err)
	}
	if p.groups[index] != nil {
		p.groups[index].Destroy()
	}
	p.groups[index], p.reads[index] = group, source
	return group, nil
}

func (p *finishPass) destroy() {
	for _, group := range p.groups {
		if group != nil {
			group.Destroy()
		}
	}
	if p.pipeline != nil {
		p.pipeline.Destroy()
	}
	if p.uniform != nil {
		p.uniform.Destroy()
	}
	*p = finishPass{}
}
