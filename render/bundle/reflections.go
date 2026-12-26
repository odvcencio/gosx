package bundle

import (
	"fmt"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const reflectionUniformSize = 240

const reflectionCommonWGSL = `
struct ReflectionUniforms {
  proj    : mat4x4<f32>, // view to clip space, as the scene was drawn
  invProj : mat4x4<f32>,
  view    : mat4x4<f32>, // the target of the normals holds them in world space
  limits  : vec4<f32>,   // longest ray, thickness of a surface, roughness limit, intensity
  steps   : vec4<f32>,   // steps, refinements, width of the fade at the edges, frame
  flags   : vec4<f32>,   // x is 1 when there are normals
};

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}
`

// depthSurfaceWGSL holds the helpers that read a surface from the depth of the
// scene. uniforms names the block that has invProj.
func depthSurfaceWGSL(uniforms string) string {
	return "\n" + strings.ReplaceAll(`fn viewPosition(uv : vec2<f32>, depth : f32) -> vec3<f32> {
  let p = UNIFORMS.invProj * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth * 2.0 - 1.0, 1.0);
  return p.xyz / max(abs(p.w), 1e-6) * sign(p.w);
}

fn depthAt(px : vec2<i32>) -> f32 {
  return textureLoad(sceneDepth, clamp(px, vec2<i32>(0), vec2<i32>(textureDimensions(sceneDepth)) - vec2<i32>(1)), 0);
}

fn neighbor(px : vec2<i32>, dx : i32, dy : i32) -> vec3<f32> {
  let at = px + vec2<i32>(dx, dy);
  return viewPosition((vec2<f32>(at) + vec2<f32>(0.5)) / vec2<f32>(textureDimensions(sceneDepth)), depthAt(at));
}

// surfaceStep goes to the neighbor on the side where the depths form a straight line,
// as they do on a flat surface. The nearer one can lie on a wall behind the last floor
// pixel. A wire two pixels wide bends alike on both sides, and there the nearer one is
// its own.
fn surfaceStep(px : vec2<i32>, by : vec2<i32>, p : vec3<f32>) -> vec3<f32> {
  let a = px - by;
  let b = px + by;
  let size = vec2<i32>(textureDimensions(sceneDepth));
  let depth = depthAt(px);
  let before = depthAt(a);
  let after = depthAt(b);
  let bendA = abs(2.0 * before - depthAt(a - by) - depth);
  let bendB = abs(2.0 * after - depthAt(b + by) - depth);
  var ahead = bendB < bendA;
  if (abs(bendA - bendB) <= 0.2 * max(bendA, bendB)) {
    ahead = abs(after - depth) < abs(before - depth);
  }
  if (any(a < vec2<i32>(0)) || any(a >= size)) {
    ahead = true;
  } else if (any(b < vec2<i32>(0)) || any(b >= size)) {
    ahead = false;
  }
  if (ahead) {
    return neighbor(px, by.x, by.y) - p;
  }
  return p - neighbor(px, -by.x, -by.y);
}

fn depthNormal(px : vec2<i32>, p : vec3<f32>) -> vec3<f32> {
  let n = cross(surfaceStep(px, vec2<i32>(1, 0), p), surfaceStep(px, vec2<i32>(0, -1), p));
  let size = length(n);
  if (size < 1e-6) {
    return vec3<f32>(0.0, 0.0, 1.0);
  }
  return select(n, -n, dot(n, p) > 0.0) / size;
}
`, "UNIFORMS", uniforms)
}

// reflectionTraceWGSL walks a ray from every pixel through the depth of the scene,
// like the SSR effect in the browser runtime. A pixel of its target says where the
// ray hit, in parts of the frame, then the roughness, then how much to trust it.
// The browser also skips empty stretches with a pyramid of depths, which changes
// the time but not the result.
var reflectionTraceWGSL = reflectionCommonWGSL + depthSurfaceWGSL("ssr") + `
@group(0) @binding(0) var sceneDepth : texture_depth_2d;
@group(0) @binding(1) var normalRoughness : texture_2d<f32>;
@group(0) @binding(2) var<uniform> ssr : ReflectionUniforms;

fn project(p : vec3<f32>) -> vec3<f32> {
  let clip = ssr.proj * vec4<f32>(p, 1.0);
  if (clip.w <= 0.0001) {
    return vec3<f32>(-1.0);
  }
  return vec3<f32>(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5, clip.z / clip.w * 0.5 + 0.5);
}

fn inside(s : vec3<f32>) -> bool {
  return min(s.x, min(s.y, s.z)) >= 0.0 && max(s.x, max(s.y, s.z)) <= 1.0;
}

// behind is how far a point of the ray lies behind the surface at its pixel.
fn behind(p : vec3<f32>, s : vec3<f32>) -> f32 {
  let depth = depthAt(vec2<i32>(floor(s.xy * vec2<f32>(textureDimensions(sceneDepth)))));
  if (depth >= 0.99999) {
    return -1.0;
  }
  return viewPosition(s.xy, depth).z - p.z;
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let depth = depthAt(px);
  if (depth >= 0.99999) {
    return vec4<f32>(0.0);
  }
  let p = viewPosition(position.xy / vec2<f32>(textureDimensions(sceneDepth)), depth);
  var roughness = 0.2;
  var n = vec3<f32>(0.0);
  if (ssr.flags.x > 0.5) {
    let surface = textureLoad(normalRoughness, px, 0);
    roughness = surface.a;
    n = (ssr.view * vec4<f32>(surface.xyz * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  } else {
    n = depthNormal(px, p);
  }
  if (roughness >= ssr.limits.z || dot(n, n) < 1e-12) {
    return vec4<f32>(0.0);
  }
  n = normalize(n);
  // The rays of an orthographic camera are parallel.
  var eye = vec3<f32>(0.0, 0.0, -1.0);
  if (abs(ssr.proj[2][3]) > 0.5) {
    eye = normalize(p);
  }
  let mirrored = normalize(reflect(eye, n));
  if (mirrored.z >= 0.45) {
    return vec4<f32>(0.0);
  }
  let noise = fract(52.9829189 * fract(dot(position.xy + vec2<f32>(ssr.steps.w * 7.0), vec2<f32>(0.06711056, 0.00583715))));
  let angle = 0.22 * roughness * roughness * sqrt(noise);
  let phi = 6.2831853 * fract(noise + 0.6180339);
  let side = normalize(cross(mirrored, select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 1.0, 0.0), abs(mirrored.z) > 0.9)));
  let ray = normalize(mirrored + angle * (cos(phi) * side + sin(phi) * cross(mirrored, side)));
  let start = p + n * 0.03;
  let steps = i32(ssr.steps.x);
  let stride = ssr.limits.x / ssr.steps.x;

  var previous = 0.0;
  var visible = true; // the last sample lay in front of the picture
  for (var i = 0; i < steps; i = i + 1) {
    let t = stride * (f32(i) + 0.5 + 0.5 * noise);
    let at = start + ray * t;
    let s = project(at);
    if (!inside(s)) {
      break;
    }
    let gap = behind(at, s);
    if (gap > 0.0 && visible) {
      // One step can be longer than a surface is thick, so find the entry first.
      var low = previous;
      var high = t;
      var hit = s;
      for (var k = 0; k < i32(ssr.steps.y); k = k + 1) {
        let middle = 0.5 * (low + high);
        let there = start + ray * middle;
        let seen = project(there);
        if (behind(there, seen) >= 0.0) {
          high = middle;
          hit = seen;
        } else {
          low = middle;
        }
      }
      if (behind(start + ray * high, hit) < ssr.limits.y) {
        let edge = smoothstep(0.0, max(ssr.steps.z, 0.01), min(min(hit.x, 1.0 - hit.x), min(hit.y, 1.0 - hit.y)));
        let far = 1.0 - smoothstep(ssr.limits.x * 0.65, ssr.limits.x, high);
        let grazing = 0.04 + 0.96 * pow(1.0 - clamp(dot(n, -eye), 0.0, 1.0), 5.0);
        let smoothness = 1.0 - smoothstep(ssr.limits.z * 0.7, max(ssr.limits.z, 0.05), roughness);
        let away = 1.0 - smoothstep(0.15, 0.45, mirrored.z);
        return vec4<f32>(hit.xy, roughness, clamp(edge * far * grazing * smoothness * away, 0.0, 1.0));
      }
    }
    visible = gap <= 0.0;
    previous = t;
  }
  return vec4<f32>(0.0);
}
`

// reflectionResolveWGSL blurs what the rays hit with the roughness and lays it over
// the scene. A pixel without a hit keeps its light, that of the environment too.
const reflectionResolveWGSL = reflectionCommonWGSL + `
@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var sceneSampler : sampler;
@group(0) @binding(2) var hits : texture_2d<f32>;
@group(0) @binding(3) var<uniform> ssr : ReflectionUniforms;

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(position.xy);
  let base = textureLoad(sceneColor, px, 0);
  let hit = textureLoad(hits, px, 0);
  if (hit.a <= 0.001) {
    return base;
  }
  let reach = clamp(hit.b * hit.b * ssr.limits.z * 22.0, 0.0, 12.0) * 0.7 / vec2<f32>(textureDimensions(sceneColor));
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var i = 0; i < 5; i = i + 1) {
    var offset = vec2<f32>(0.0);
    var weight = 2.0;
    if (i > 0) {
      offset = vec2<f32>(f32((i & 1) * 2 - 1), f32(((i - 1) / 2) * -2 + 1)) * reach;
      weight = 1.0;
    }
    let tap = max(textureSampleLevel(sceneColor, sceneSampler, clamp(hit.xy + offset, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb, vec3<f32>(0.0));
    // A bright speck counts less, or it would sparkle.
    weight = weight / (1.0 + dot(tap, vec3<f32>(0.2126, 0.7152, 0.0722)));
    sum = sum + tap * weight;
    total = total + weight;
  }
  return vec4<f32>(mix(base.rgb, sum / total, clamp(hit.a * ssr.limits.w, 0.0, 0.95)), base.a);
}
`

// reflectionLayer runs the SSR effect. It holds nothing while no frame asks for it.
type reflectionLayer struct {
	normals litTarget

	reflections       [2]gpu.RenderPipeline // trace, then resolve
	reflectionUniform gpu.Buffer
	reflectionWritten [reflectionUniformSize]byte
	reflectionHits    gpu.Texture
	reflectionHitView gpu.TextureView
	reflectionSize    [2]int
	reflectionGroups  [3]gpu.BindGroup   // trace, then resolve from the scene and from the scratch target
	reflectionReads   [3]gpu.TextureView // what each group reads
	reflectionNormals gpu.TextureView
}

// effectsBeforeTemporal counts the native passes in front of the TAA effect.
func effectsBeforeTemporal(all []engine.RenderPostEffect, native []nativePostFXEffect) int {
	for order := range all {
		if isPostEffect(all[order], "taa") {
			for i := range native {
				if native[i].order > order {
					return i
				}
			}
			break
		}
	}
	return len(native)
}

// prepareReflections builds the effect and writes its numbers. drawn is the matrix
// of the main pass.
func (r *Renderer) prepareReflections(b *engine.RenderBundle, effects []nativePostFXEffect, drawn mat4, depthView gpu.TextureView, width, height int) error {
	index := nativeEffectIndex(effects, nativePostFXReflections)
	if index < 0 {
		if r.reflectionUniform != nil {
			r.releaseReflections()
		}
		return nil
	}
	if err := r.ensureReflections(width, height); err != nil {
		return err
	}
	if err := r.bindReflectionTrace(depthView); err != nil {
		return err
	}
	frame := float32(0)
	if r.temporalActive && index < effectsBeforeTemporal(b.PostEffects, effects) {
		frame = float32(r.temporalFrames % 64) // TAA blends the noise of several frames
	}
	data := reflectionUniforms(b.Camera, b.PostEffects[effects[index].order], drawn, frame, r.normals.active)
	if data != r.reflectionWritten {
		r.device.Queue().WriteBuffer(r.reflectionUniform, 0, data[:])
		r.reflectionWritten = data
	}
	return nil
}

// screenMatrices writes the projection of a frame, its inverse and the view, and
// returns the inverse of the view. drawn is the matrix of the main pass, so the
// projection holds the jitter of TAA too.
func screenMatrices(out []float32, camera engine.RenderCamera, drawn mat4) [16]float64 {
	view := cameraViewMatrix(camera)
	inverseView, inverse := mat4Inverse(view), mat4Inverse(drawn)
	mulInto(out, drawn, inverseView)
	mulInto(out[16:], view, inverse)
	copy(out[32:48], view[:])
	return inverseView
}

// mulInto writes the product a times b.
func mulInto(out []float32, a mat4, b [16]float64) {
	for column := range 4 {
		for line := range 4 {
			sum := 0.0
			for k := range 4 {
				sum += float64(a[k*4+line]) * b[column*4+k]
			}
			out[column*4+line] = float32(sum)
		}
	}
}

func nativeEffectIndex(effects []nativePostFXEffect, kind nativePostFXKind) int {
	for i := range effects {
		if effects[i].kind == kind {
			return i
		}
	}
	return -1
}

func reflectionUniforms(camera engine.RenderCamera, effect engine.RenderPostEffect, drawn mat4, frame float32, normals bool) (out [reflectionUniformSize]byte) {
	var values [reflectionUniformSize / 4]float32
	screenMatrices(values[:48], camera, drawn)
	intensity := effect.Intensity
	if intensity <= 0 {
		intensity = float64(postSetting(effect, "intensity", 1, 0, 2))
	}
	copy(values[48:], []float32{
		postSetting(effect, "maxDistance", 24, 0.5, 256), postSetting(effect, "thickness", 0.25, 0.005, 8),
		postSetting(effect, "roughnessLimit", 0.65, 0, 1), float32(min(intensity, 2)),
		float32(int(postSetting(effect, "maxSteps", 32, 4, 64))), float32(int(postSetting(effect, "binarySteps", 6, 0, 12))),
		postSetting(effect, "edgeFade", 0.15, 0, 0.5), frame,
	})
	if normals {
		values[56] = 1
	}
	putFloat32s(out[:], values[:])
	return out
}

func (r *Renderer) ensureReflections(width, height int) error {
	for i, pass := range [...]struct {
		label, source string
		format        gpu.TextureFormat
	}{
		{"bundle.reflections.trace", reflectionTraceWGSL, gpu.FormatRGBA16Float},
		{"bundle.postfx.reflections", reflectionResolveWGSL, r.hdrFormat},
	} {
		if r.reflections[i] != nil {
			continue
		}
		pipeline, err := r.temporalPass(pass.label, pass.source, "fs_main", pass.format)
		if err != nil {
			return err
		}
		r.reflections[i] = pipeline
	}
	if r.reflectionUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: reflectionUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.reflections.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.reflections: %w", err)
		}
		r.reflectionUniform, r.reflectionWritten = buffer, [reflectionUniformSize]byte{}
	}
	if r.reflectionSize == [2]int{width, height} && r.reflectionHits != nil {
		return nil
	}
	r.destroyReflectionTargets()
	texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: width, Height: height, Format: gpu.FormatRGBA16Float,
		Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.reflections.hits"})
	if err != nil {
		return fmt.Errorf("bundle.reflections: %w", err)
	}
	r.reflectionHits, r.reflectionHitView, r.reflectionSize = texture, texture.CreateView(), [2]int{width, height}
	return nil
}

func (r *Renderer) bindReflectionTrace(depthView gpu.TextureView) error {
	normals := r.normalsInput()
	if r.reflectionGroups[0] != nil && r.reflectionReads[0] == depthView && r.reflectionNormals == normals {
		return nil
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.reflections[0].GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
		{Binding: 0, TextureView: depthView}, {Binding: 1, TextureView: normals}, {Binding: 2, Buffer: r.reflectionUniform, Size: reflectionUniformSize},
	}, Label: "bundle.reflections.trace.bg"})
	if err != nil {
		return fmt.Errorf("bundle.reflections: %w", err)
	}
	r.keepReflectionGroup(0, group, depthView)
	r.reflectionNormals = normals
	return nil
}

func (r *Renderer) keepReflectionGroup(index int, group gpu.BindGroup, reads gpu.TextureView) {
	if r.reflectionGroups[index] != nil {
		r.reflectionGroups[index].Destroy()
	}
	r.reflectionGroups[index], r.reflectionReads[index] = group, reads
}

// recordReflectionHits traces the rays and returns the bind group with which the
// resolve pass reads source.
func (r *Renderer) recordReflectionHits(enc gpu.CommandEncoder, source gpu.TextureView, scratch bool) (gpu.BindGroup, error) {
	index := 1
	if scratch {
		index = 2
	}
	if r.reflectionGroups[index] == nil || r.reflectionReads[index] != source {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.reflections[1].GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: source}, {Binding: 1, Sampler: r.presentSampler},
			{Binding: 2, TextureView: r.reflectionHitView}, {Binding: 3, Buffer: r.reflectionUniform, Size: reflectionUniformSize},
		}, Label: "bundle.postfx.reflections.bg"})
		if err != nil {
			return nil, fmt.Errorf("bundle.reflections: %w", err)
		}
		r.keepReflectionGroup(index, group, source)
	}
	r.drawFullscreen(enc, postSlotReflectionHits, "bundle.reflections.trace", r.reflectionHitView, r.reflections[0], r.reflectionGroups[0])
	return r.reflectionGroups[index], nil
}

func (r *Renderer) destroyReflectionTargets() {
	for i := range r.reflectionGroups {
		r.keepReflectionGroup(i, nil, nil)
	}
	if r.reflectionHits != nil {
		r.reflectionHits.Destroy()
	}
	r.reflectionHits, r.reflectionHitView, r.reflectionNormals = nil, nil, nil
}

func (r *Renderer) releaseReflections() {
	r.destroyReflectionTargets()
	if r.reflectionUniform != nil {
		r.reflectionUniform.Destroy()
		r.reflectionUniform = nil
	}
	for i, pipeline := range r.reflections {
		if pipeline != nil {
			pipeline.Destroy()
		}
		r.reflections[i] = nil
	}
}

func (r *Renderer) destroyReflections() {
	r.releaseReflections()
	r.normals.release()
	r.normals.destroy()
}
