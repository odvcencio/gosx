package bundle

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const contactUniformSize = 160

// contactWGSL walks a short ray from every surface toward the light through the
// depth of the scene, with the steps, noise and fades of the ContactShadows effect
// in the browser. render/gpu/headless runs a CPU copy.
var contactWGSL = `
struct ContactUniforms {
  proj     : mat4x4<f32>, // view to clip space, as the scene was drawn
  invProj  : mat4x4<f32>,
  light    : vec4<f32>,   // toward the light in view space, 1 with an orthographic camera
  settings : vec4<f32>,   // distance, thickness, bias, intensity
};

@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var sceneDepth : texture_depth_2d;
@group(0) @binding(2) var<uniform> contacts : ContactUniforms;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}
` + depthSurfaceWGSL("contacts") + `
@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let color = textureLoad(sceneColor, px, 0);
  let depth = depthAt(px);
  if (depth >= 0.999999) {
    return color;
  }
  let size = vec2<f32>(textureDimensions(sceneDepth));
  let p = viewPosition(position.xy / size, depth);
  var n = depthNormal(px, p);
  if (contacts.light.w > 0.5 && n.z < 0.0) {
    n = -n;
  }
  let light = contacts.light.xyz;
  let facing = dot(n, light);
  if (facing <= 0.0) {
    return color;
  }
  let reach = contacts.settings.x;
  let thickness = contacts.settings.y;
  let bias = contacts.settings.z;
  let noise = fract(52.9829189 * fract(dot(position.xy, vec2<f32>(0.06711056, 0.00583715))));
  var shadow = 0.0;
  for (var i = 0; i < 16; i = i + 1) {
    let t = (f32(i) + noise) / 16.0;
    let along = reach * (0.35 * t + 0.65 * t * t);
    let q = p + n * bias + light * along;
    let clip = contacts.proj * vec4<f32>(q, 1.0);
    if (clip.w <= 0.0) {
      break;
    }
    let uv = vec2<f32>(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
    let inside = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    if (inside < 0.0) {
      break;
    }
    let there = depthAt(vec2<i32>(uv * size));
    if (there >= 0.999999) {
      continue;
    }
    let above = viewPosition(uv, there).z - q.z;
    let hit = smoothstep(bias, bias * 3.0, above) * (1.0 - smoothstep(thickness * 0.5, thickness, above));
    shadow = max(shadow, hit * smoothstep(0.0, 0.05, inside) * (1.0 - smoothstep(0.0, reach, along)));
  }
  return vec4<f32>(color.rgb * (1.0 - shadow * contacts.settings.w * facing), color.a);
}
`

// contactLayer runs the ContactShadows effect. It holds nothing while no frame asks
// for it.
type contactLayer struct {
	contactPipeline gpu.RenderPipeline
	contactUniform  gpu.Buffer
	contactWritten  [contactUniformSize]byte
	contactGroups   [2]gpu.BindGroup   // from the scene and from the scratch target
	contactReads    [2]gpu.TextureView // what each group reads
	contactDepth    gpu.TextureView
}

// prepareContacts builds the effect and writes its numbers. drawn is the matrix of
// the main pass.
func (r *Renderer) prepareContacts(b *engine.RenderBundle, effects []nativePostFXEffect, drawn mat4, depthView gpu.TextureView) error {
	index := nativeEffectIndex(effects, nativePostFXContacts)
	if index < 0 {
		if r.contactPipeline != nil {
			r.destroyContacts()
		}
		return nil
	}
	if r.contactPipeline == nil {
		pipeline, err := r.temporalPass("bundle.postfx.contacts", contactWGSL, "fs_main", r.hdrFormat)
		if err != nil {
			return err
		}
		r.contactPipeline = pipeline
	}
	if r.contactUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: contactUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.contacts.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.contacts: %w", err)
		}
		r.contactUniform = buffer
	}
	if r.contactDepth != depthView {
		r.dropContactGroups()
		r.contactDepth = depthView
	}
	data := contactUniforms(b, b.PostEffects[effects[index].order], drawn)
	if data != r.contactWritten {
		r.device.Queue().WriteBuffer(r.contactUniform, 0, data[:])
		r.contactWritten = data
	}
	return nil
}

func contactUniforms(b *engine.RenderBundle, effect engine.RenderPostEffect, drawn mat4) (out [contactUniformSize]byte) {
	var values [contactUniformSize / 4]float32
	var matrices [48]float32
	screenMatrices(matrices[:], b.Camera, drawn)
	copy(values[:32], matrices[:32])
	light := contactLight(b.Lights, effect.Direction)
	view := matrices[32:]
	for i := range 3 {
		values[32+i] = float32(float64(view[i])*light[0] + float64(view[4+i])*light[1] + float64(view[8+i])*light[2])
	}
	if b.Camera.Mode == "orthographic" {
		values[35] = 1
	}
	copy(values[36:], []float32{
		postSetting(effect, "distance", 1, 0.01, 10), postSetting(effect, "thickness", 0.15, 0.001, 2),
		postSetting(effect, "bias", 0.01, 0.0001, 0.1), postSetting(effect, "intensity", 0.45, 0, 1),
	})
	putFloat32s(out[:], values[:])
	return out
}

// contactLight points toward the light of the effect: the direction that the scene
// asks for, else that of its first directional light.
func contactLight(lights []engine.RenderLight, asked *engine.RenderDirection) [3]float64 {
	travel := [3]float64{0.5, -1, 0.3}
	if asked != nil && *asked != (engine.RenderDirection{}) {
		travel = [3]float64{asked.X, asked.Y, asked.Z}
	} else {
		for i := range lights {
			if lights[i].Kind == "directional" {
				travel = [3]float64{lights[i].DirectionX, lights[i].DirectionY, lights[i].DirectionZ}
				break
			}
		}
	}
	size := math.Sqrt(travel[0]*travel[0] + travel[1]*travel[1] + travel[2]*travel[2])
	if !(size > 1e-6) || math.IsInf(size, 0) {
		return [3]float64{0, 1, 0}
	}
	return [3]float64{-travel[0] / size, -travel[1] / size, -travel[2] / size}
}

// contactGroup returns the bind group with which the pass darkens source.
func (r *Renderer) contactGroup(source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	index := 0
	if scratch {
		index = 1
	}
	if r.contactGroups[index] != nil && r.contactReads[index] == source {
		return r.contactGroups[index], nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.contactPipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
		{Binding: 0, TextureView: source}, {Binding: 1, TextureView: r.contactDepth}, {Binding: 2, Buffer: r.contactUniform, Size: contactUniformSize},
	}, Label: "bundle.contacts.bg"})
	if err != nil {
		return nil, fmt.Errorf("bundle.contacts: %w", err)
	}
	if r.contactGroups[index] != nil {
		r.contactGroups[index].Destroy()
	}
	r.contactGroups[index], r.contactReads[index] = group, source
	return group, nil
}

func (r *Renderer) dropContactGroups() {
	for i, group := range r.contactGroups {
		if group != nil {
			group.Destroy()
		}
		r.contactGroups[i], r.contactReads[i] = nil, nil
	}
}

func (r *Renderer) destroyContacts() {
	r.dropContactGroups()
	if r.contactPipeline != nil {
		r.contactPipeline.Destroy()
	}
	if r.contactUniform != nil {
		r.contactUniform.Destroy()
	}
	r.contactLayer = contactLayer{}
}
