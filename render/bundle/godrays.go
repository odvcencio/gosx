package bundle

import (
	"cmp"
	"fmt"
	"math"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const rayUniformSize = 32

// rayTraceWGSL walks from every pixel toward the sun and adds up the open sky on the
// way, like the GodRays effect in the browser. It runs at half the size of the
// picture. render/gpu/headless runs a CPU copy of both shaders.
const rayTraceWGSL = `
struct RayUniforms {
  sun   : vec4<f32>, // place on the screen, length of the walk, decay
  color : vec4<f32>, // light of the sun times the strength, number of steps
};

@group(0) @binding(0) var sceneDepth : texture_depth_2d;
@group(0) @binding(1) var<uniform> rays : RayUniforms;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<f32>(textureDimensions(sceneDepth));
  let last = vec2<i32>(textureDimensions(sceneDepth)) - vec2<i32>(1);
  // The target has half the size of the scene, rounded.
  let uv = position.xy / max(vec2<f32>(1.0), floor(size * 0.5 + 0.5));
  let stride = (uv - rays.sun.xy) * rays.sun.z / rays.color.w;
  let noise = fract(52.9829189 * fract(dot(position.xy, vec2<f32>(0.06711056, 0.00583715))));
  var at = uv - stride * (0.5 + noise * 0.25);
  var weight = 1.0;
  var sum = 0.0;
  var total = 0.0;
  for (var i = 0; i < 64; i = i + 1) {
    if (f32(i) >= rays.color.w) {
      break;
    }
    if (at.x > 0.0 && at.y > 0.0 && at.x < 1.0 && at.y < 1.0) {
      if (textureLoad(sceneDepth, clamp(vec2<i32>(at * size), vec2<i32>(0), last), 0) >= 0.999999) {
        let away = at - rays.sun.xy;
        sum = sum + weight * exp(-dot(away, away) / 0.012);
      }
    }
    total = total + weight;
    weight = weight * rays.sun.w;
    at = at - stride;
  }
  return vec4<f32>(min(rays.color.rgb * (sum / max(total, 1e-3)), vec3<f32>(65000.0)), 1.0);
}
`

const rayAddWGSL = `
@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var shafts : texture_2d<f32>;
@group(0) @binding(2) var shaftSampler : sampler;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let color = textureLoad(sceneColor, vec2<i32>(position.xy), 0);
  let uv = position.xy / vec2<f32>(textureDimensions(sceneColor));
  let lit = color.rgb + textureSampleLevel(shafts, shaftSampler, uv, 0.0).rgb;
  return vec4<f32>(min(lit, vec3<f32>(65000.0)), color.a);
}
`

// rayLayer runs the GodRays effect. It holds nothing while no frame asks for it.
type rayLayer struct {
	rayPipelines [2]gpu.RenderPipeline // trace, add
	rayTexture   gpu.Texture
	rayView      gpu.TextureView
	raySize      [2]int
	rayUniform   gpu.Buffer
	rayWritten   [rayUniformSize]byte
	rayDepth     gpu.TextureView // what rayTrace reads
	rayTrace     gpu.BindGroup
	rayGroups    [2]gpu.BindGroup   // from the scene and from the scratch target
	rayReads     [2]gpu.TextureView // what each group reads
	rayVisible   bool               // the sun is in front of the camera
	rayEffects   []engine.RenderPostEffect
}

// raySetting is a setting of the browser, where zero takes the default.
func raySetting(effect engine.RenderPostEffect, name string, unset, low, high float64) float64 {
	value := effect.Params[name]
	if name == "intensity" && value == 0 {
		value = effect.Intensity
	}
	return min(max(cmp.Or(value, unset), low), high)
}

func rayStrength(effect engine.RenderPostEffect) float64 {
	return raySetting(effect, "intensity", 0.18, 0, 2)
}

// raysFirst returns the effects as the browser runs them. God rays come before all
// others wherever the scene lists them, and leave the list when no sun or no strength
// gives them light.
func (r *Renderer) raysFirst(b *engine.RenderBundle) []engine.RenderPostEffect {
	isRays := func(effect engine.RenderPostEffect) bool { return isPostEffect(effect, "godrays") }
	if !slices.ContainsFunc(b.PostEffects, isRays) {
		return b.PostEffects
	}
	_, _, lit := raySun(b)
	r.rayEffects = r.rayEffects[:0]
	for _, rays := range [...]bool{true, false} {
		for _, effect := range b.PostEffects {
			if isRays(effect) == rays && (!rays || lit && rayStrength(effect) > 0) {
				r.rayEffects = append(r.rayEffects, effect)
			}
		}
	}
	return r.rayEffects
}

// raySun returns the direction toward the sun and its light: the sun of a physical
// sky, else the first directional light that shines.
func raySun(b *engine.RenderBundle) (toward, light [3]float64, ok bool) {
	if sky := worldOf(b.Environment.World).Sky; sky != nil && sky.Mode == "physical" {
		terms := physicalSkyTerms(sky)
		light = terms.SunLight()
		strength := cmp.Or(sky.Intensity, 1)
		if sky.Night != nil {
			strength *= 1 - nightDarkness(terms.Sun[1])
		}
		for i := range light {
			light[i] *= strength
		}
		return terms.Sun, light, true
	}
	for i := range b.Lights {
		source := &b.Lights[i]
		if source.Kind != "directional" || source.Intensity < 0 {
			continue
		}
		size := math.Hypot(math.Hypot(source.DirectionX, source.DirectionY), source.DirectionZ)
		if !(size > 0) || math.IsInf(size, 0) {
			return toward, light, false
		}
		color := parseCSSColor(source.Color, [3]float32{1, 1, 1})
		for i := range color {
			light[i] = float64(color[i]) * cmp.Or(source.Intensity, 1)
		}
		return [3]float64{-source.DirectionX / size, -source.DirectionY / size, -source.DirectionZ / size}, light, true
	}
	return toward, light, false
}

// rayUniforms reports false when the sun is behind the camera or has set.
func rayUniforms(b *engine.RenderBundle, effect engine.RenderPostEffect, viewProj mat4) (out [rayUniformSize]byte, visible bool) {
	toward, light, ok := raySun(b)
	if sky := worldOf(b.Environment.World).Sky; !ok || sky != nil && sky.Mode == "physical" && toward[1] <= -0.015 {
		return out, false
	}
	eye := [3]float64{b.Camera.X, b.Camera.Y, b.Camera.Z}
	var clip [4]float64
	for row := range clip {
		clip[row] = float64(viewProj[12+row])
		for axis := range eye {
			clip[row] += float64(viewProj[axis*4+row]) * (eye[axis] + toward[axis]*10000)
		}
	}
	if clip[3] <= 0 {
		return out, false
	}
	w := max(clip[3], 1e-5)
	high := min(max((toward[1]-0.15)/0.65, 0), 1)
	strength := rayStrength(effect) * (0.15 + 0.85*(1-high*high*(3-2*high)))
	putFloat32s(out[:], []float32{
		float32(clip[0]/w*0.5 + 0.5), float32(0.5 - clip[1]/w*0.5),
		float32(raySetting(effect, "density", 0.9, 0, 2)), float32(raySetting(effect, "decay", 0.96, 0, 1)),
		float32(light[0] * strength), float32(light[1] * strength), float32(light[2] * strength),
		float32(math.Round(raySetting(effect, "samples", 32, 8, 64))),
	})
	return out, true
}

// prepareRays builds the passes and writes their numbers.
func (r *Renderer) prepareRays(b *engine.RenderBundle, effects []nativePostFXEffect, viewProj mat4, depthView gpu.TextureView, width, height int) error {
	index := nativeEffectIndex(effects, nativePostFXRays)
	if index < 0 {
		if r.rayUniform != nil {
			r.destroyRays()
		}
		return nil
	}
	data, visible := rayUniforms(b, b.PostEffects[effects[index].order], viewProj)
	r.rayVisible = visible
	if !visible {
		return nil
	}
	if r.rayUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: rayUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.godRays.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.godRays: %w", err)
		}
		r.rayUniform, r.rayWritten = buffer, [rayUniformSize]byte{}
	}
	for i, pass := range [...]struct{ label, source string }{{"bundle.godRays.trace", rayTraceWGSL}, {"bundle.postfx.godRays", rayAddWGSL}} {
		if r.rayPipelines[i] == nil {
			pipeline, err := r.temporalPass(pass.label, pass.source, "fs_main", r.hdrFormat)
			if err != nil {
				return err
			}
			r.rayPipelines[i] = pipeline
		}
	}
	if data != r.rayWritten {
		r.device.Queue().WriteBuffer(r.rayUniform, 0, data[:])
		r.rayWritten = data
	}
	if size := [2]int{max(1, (width+1)/2), max(1, (height+1)/2)}; r.raySize != size {
		r.dropRayTarget()
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: size[0], Height: size[1], Format: r.hdrFormat,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.godRays"})
		if err != nil {
			return fmt.Errorf("bundle.godRays: %w", err)
		}
		r.rayTexture, r.rayView, r.raySize = texture, texture.CreateView(), size
	}
	if r.rayDepth != depthView || r.rayTrace == nil {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.rayPipelines[0].GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: depthView}, {Binding: 1, Buffer: r.rayUniform, Size: rayUniformSize},
		}, Label: "bundle.godRays.trace.bg"})
		if err != nil {
			return fmt.Errorf("bundle.godRays: %w", err)
		}
		if r.rayTrace != nil {
			r.rayTrace.Destroy()
		}
		r.rayTrace, r.rayDepth = group, depthView
	}
	return nil
}

// recordRays draws the shafts and returns the bind group with which the next pass
// adds them to source.
func (r *Renderer) recordRays(enc gpu.CommandEncoder, source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	index := 0
	if scratch {
		index = 1
	}
	if r.rayGroups[index] == nil || r.rayReads[index] != source {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.rayPipelines[1].GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: source}, {Binding: 1, TextureView: r.rayView}, {Binding: 2, Sampler: r.presentSampler},
		}, Label: "bundle.godRays.bg"})
		if err != nil {
			return nil, fmt.Errorf("bundle.godRays: %w", err)
		}
		if r.rayGroups[index] != nil {
			r.rayGroups[index].Destroy()
		}
		r.rayGroups[index], r.rayReads[index] = group, source
	}
	r.drawFullscreen(enc, postSlotRays, "bundle.godRays.trace", r.rayView, r.rayPipelines[0], r.rayTrace)
	return r.rayGroups[index], nil
}

func (r *Renderer) dropRayTarget() {
	for i, group := range r.rayGroups {
		if group != nil {
			group.Destroy()
		}
		r.rayGroups[i], r.rayReads[i] = nil, nil
	}
	if r.rayTexture != nil {
		r.rayTexture.Destroy()
	}
	r.rayTexture, r.rayView, r.raySize = nil, nil, [2]int{}
}

func (r *Renderer) destroyRays() {
	r.dropRayTarget()
	if r.rayTrace != nil {
		r.rayTrace.Destroy()
	}
	for _, pipeline := range r.rayPipelines {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	if r.rayUniform != nil {
		r.rayUniform.Destroy()
	}
	r.rayLayer = rayLayer{}
}
