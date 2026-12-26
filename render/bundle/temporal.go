package bundle

import (
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const temporalUniformSize = 160

// temporalResolveWGSL blends the frame with the one before it, like the resolve
// of the TAA effect in the browser runtime. The projection moves by a part of a
// pixel in each frame, so the blend holds several samples per pixel. The history
// itself stays on the grid of the camera without that shift. Its alpha holds the
// distance of the nearest surface around the pixel, against which the next frame
// checks that both show the same thing.
const temporalResolveWGSL = `
struct TemporalUniforms {
  toPrevious       : mat4x4<f32>, // clip space of this frame to that of the last
  inverseW         : vec4<f32>,   // w of the world position behind a clip position
  currentDistance  : vec4<f32>,
  previousDistance : vec4<f32>,
  jitter           : vec4<f32>,   // shift of this frame in xy, as part of the frame; z is 1 when meshes moved
  params           : vec4<f32>,   // weight, clamp gamma, depth tolerance, 1 with history
};

@group(0) @binding(0) var sceneColor : texture_2d<f32>;
@group(0) @binding(1) var sceneDepth : texture_depth_2d;
@group(0) @binding(2) var history : texture_2d<f32>;
@group(0) @binding(3) var historySampler : sampler;
@group(0) @binding(4) var<uniform> temporal : TemporalUniforms;
@group(0) @binding(5) var motionVectors : texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

fn toYCoCg(c : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(c, vec3<f32>(0.25, 0.5, 0.25)), c.r * 0.5 - c.b * 0.5, c.g * 0.5 - c.r * 0.25 - c.b * 0.25);
}

fn fromYCoCg(c : vec3<f32>) -> vec3<f32> {
  return vec3<f32>(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z);
}

fn clipAt(uv : vec2<f32>, depth : f32) -> vec4<f32> {
  return vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth * 2.0 - 1.0, 1.0);
}

fn distanceAt(clip : vec4<f32>, row : vec4<f32>) -> f32 {
  return clamp(dot(row, clip) / dot(temporal.inverseW, clip), 0.0, 60000.0);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy);
  let last = vec2<i32>(textureDimensions(sceneColor)) - vec2<i32>(1, 1);
  let size = vec2<f32>(textureDimensions(sceneColor));
  let color = textureLoad(sceneColor, pixel, 0).rgb;

  // The nearest surface leads, so that an edge keeps its history.
  var nearDepth = 2.0;
  var farDepth = -1.0;
  var nearPixel = pixel;
  var farPixel = pixel;
  var low = vec3<f32>(1e20);
  var high = vec3<f32>(-1e20);
  var mean = vec3<f32>(0.0);
  var square = vec3<f32>(0.0);
  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      let at = clamp(pixel + vec2<i32>(x, y), vec2<i32>(0, 0), last);
      let depth = textureLoad(sceneDepth, at, 0);
      if (depth < nearDepth) {
        nearDepth = depth;
        nearPixel = at;
      }
      if (depth > farDepth) {
        farDepth = depth;
        farPixel = at;
      }
      let c = toYCoCg(textureLoad(sceneColor, at, 0).rgb);
      low = min(low, c);
      high = max(high, c);
      mean = mean + c / 9.0;
      square = square + c * c / 9.0;
    }
  }
  let nearUV = (vec2<f32>(nearPixel) + 0.5) / size;
  let nearClip = clipAt(nearUV, nearDepth);
  let nearest = distanceAt(nearClip, temporal.currentDistance);
  let fresh = vec4<f32>(color, nearest);
  if (temporal.params.w < 0.5) {
    return fresh;
  }

  // The way back to where the surface was, and its distance then. A mesh that
  // moved brings its own.
  var vector = vec4<f32>(0.0);
  var covered = false;
  if (temporal.jitter.z > 0.5) {
    vector = textureLoad(motionVectors, nearPixel, 0);
    covered = textureLoad(motionVectors, pixel, 0).w < 0.0;
  }
  var way = vector.xy;
  var expected = vector.w;
  if (vector.w <= 0.0 || abs(vector.z - nearest) > 0.02 * nearest + 0.02) {
    let previous = temporal.toPrevious * nearClip;
    if (previous.w / dot(temporal.inverseW, nearClip) <= 0.0) {
      return fresh;
    }
    way = vec2<f32>(previous.x / previous.w * 0.5 + 0.5, 0.5 - previous.y / previous.w * 0.5) - nearUV;
    expected = distanceAt(nearClip, temporal.previousDistance);
  }
  let uv = position.xy / size;
  let historyUV = uv + way + temporal.jitter.xy;
  if (historyUV.x < 0.0 || historyUV.y < 0.0 || historyUV.x > 1.0 || historyUV.y > 1.0) {
    return fresh;
  }

  // Of the four history pixels around the point, one must show this surface.
  let base = vec2<i32>(floor(historyUV * size - 0.5));
  var closest = 1e20;
  var farthest = 0.0;
  for (var i = 0; i < 4; i = i + 1) {
    let old = textureLoad(history, clamp(base + vec2<i32>(i % 2, i / 2), vec2<i32>(0, 0), last), 0).a;
    closest = min(closest, old);
    farthest = max(farthest, old);
  }
  let slack = max(temporal.params.z, 0.001) * max(expected, 1.0);
  if (expected < closest - slack || expected > farthest + slack) {
    return fresh;
  }

  let sigma = sqrt(max(square - mean * mean, vec3<f32>(0.0))) * temporal.params.y;
  low = max(low, mean - sigma);
  high = min(high, mean + sigma);
  let old = clamp(toYCoCg(textureSampleLevel(history, historySampler, historyUV, 0.0).rgb), low, high);
  let motion = length((historyUV - uv) * size);
  var weight = temporal.params.x * exp(-0.05 * motion);
  let farthestNow = distanceAt(clipAt((vec2<f32>(farPixel) + 0.5) / size, farDepth), temporal.currentDistance);
  if (farthestNow <= nearest * 1.05) {
    // Inside a surface, a change of brightness is more likely a change of light.
    weight = weight / (1.0 + abs(old.x - toYCoCg(color).x) * 8.0);
  }
  if (covered) {
    // A see-through mesh moves here, and the history shows it where it was.
    weight = weight * 0.15;
  }
  return vec4<f32>(mix(color, min(fromYCoCg(old), vec3<f32>(65000.0)), weight), nearest);
}
`

const temporalCopyWGSL = `
@group(0) @binding(0) var source : texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid : u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vid], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  return vec4<f32>(textureLoad(source, vec2<i32>(position.xy), 0).rgb, 1.0);
}
`

// temporalLayer holds the TAA effect, and the motion that it shares with the
// MotionBlur effect. All of it is built when a frame first asks for one of them and
// released when a frame no longer does.
type temporalLayer struct {
	temporalActive  bool // this frame resolves
	temporalFollows bool // this frame looks for motion, for TAA or for MotionBlur
	temporalReady   bool // the last frame, and its history with TAA, is usable
	temporalFrames  int  // frames in the history
	temporalJitter  [2]float32
	temporalCamera  temporalCamera // of the history
	temporalPending temporalCamera // of this frame

	temporalPipeline   gpu.RenderPipeline
	temporalCopy       gpu.RenderPipeline
	temporalUniform    gpu.Buffer
	temporalFinal      gpu.RenderPipeline
	temporalFinalGroup gpu.BindGroup
	temporalFinalView  gpu.TextureView
	temporalHistory    [2]gpu.Texture
	temporalViews      [2]gpu.TextureView
	temporalResolve    [2]gpu.BindGroup // by the history that it writes
	temporalStore      [2]gpu.BindGroup
	temporalSceneView  gpu.TextureView // what the bind groups read
	temporalDepthView  gpu.TextureView
	temporalMotionView gpu.TextureView

	motionLayer
}

type temporalCamera struct {
	record engine.RenderCamera
	matrix mat4
	size   [2]int
	time   float64
}

func isPostEffect(effect engine.RenderPostEffect, kind string) bool {
	return strings.EqualFold(strings.TrimSpace(effect.Kind), kind)
}

// postSetting reads a parameter that may be zero on purpose.
func postSetting(effect engine.RenderPostEffect, name string, unset, low, high float64) float32 {
	value, ok := effect.Params[name]
	if !ok {
		value = unset
	}
	return float32(min(max(value, low), high))
}

func temporalEffect(effects []engine.RenderPostEffect) (engine.RenderPostEffect, bool) {
	for _, effect := range effects {
		if isPostEffect(effect, "taa") {
			return effect, true
		}
	}
	return engine.RenderPostEffect{}, false
}

// cutsHistory reports a camera that no longer shows what the history does, by the
// rules of sceneTemporalCameraResetReason in the browser runtime: another size or
// lens, a jump of more than two units, a turn of more than 60 degrees, or a pause
// of a quarter of a second in which the camera moved.
func (c temporalCamera) cutsHistory(next temporalCamera) bool {
	a, b := c.record, next.record
	step := [3]float64{b.X - a.X, b.Y - a.Y, b.Z - a.Z}
	from, to := cameraViewMatrix(a), cameraViewMatrix(b)
	facing := from[2]*to[2] + from[6]*to[6] + from[10]*to[10]
	moved := a != b
	for _, camera := range [...]*engine.RenderCamera{&a, &b} {
		camera.X, camera.Y, camera.Z, camera.RotationX, camera.RotationY, camera.RotationZ = 0, 0, 0, 0, 0, 0
	}
	return a != b || c.size != next.size || step[0]*step[0]+step[1]*step[1]+step[2]*step[2] > 4 || facing < 0.5 ||
		moved && math.Abs(next.time-c.time) > 0.25
}

// prepareTemporal builds the effect and returns the matrix to draw the scene
// with. The first frame and a frame after a cut draw without a shift; FXAA smooths
// them.
func (r *Renderer) prepareTemporal(b *engine.RenderBundle, viewProj mat4, width, height int, time float64) (mat4, error) {
	_, asked := temporalEffect(b.PostEffects)
	active := asked && r.hdrFormat == gpu.FormatRGBA16Float
	follows := active || motionBlurEffect(b.PostEffects) != nil
	if r.temporalPipeline != nil && !active || r.temporalFollows && !follows {
		r.destroyTemporal()
	}
	r.temporalActive, r.temporalFollows = active, follows
	if !follows {
		return viewProj, nil
	}
	next := temporalCamera{record: b.Camera, matrix: viewProj, size: [2]int{width, height}, time: time}
	r.temporalPending = next
	r.blurReady = r.temporalCamera.blursTo(next)
	if r.temporalCamera.size != next.size {
		r.destroyTemporalTargets()
	}
	// A frame that failed left no picture, but its meshes were already taken as
	// the last ones. The way back to the history is then unknown.
	r.temporalReady = (r.temporalHistory[0] != nil || !active) && !r.motionUnsent && !r.temporalCamera.cutsHistory(next)
	if !r.temporalReady {
		r.temporalFrames = 0
	}
	r.temporalJitter = [2]float32{}
	if !active {
		return viewProj, nil
	}
	if err := r.ensureTemporal(width, height); err != nil {
		return viewProj, err
	}
	drawn := viewProj
	if r.temporalReady {
		index := r.temporalFrames%8 + 1
		x, y := (halton(index, 2)-0.5)*2/float32(width), (halton(index, 3)-0.5)*2/float32(height)
		for column := range 4 {
			drawn[column*4] += x * drawn[column*4+3]
			drawn[column*4+1] += y * drawn[column*4+3]
		}
		r.temporalJitter = [2]float32{x * 0.5, -y * 0.5}
	}
	return drawn, nil
}

// finishTemporal looks for meshes that moved and writes the numbers of the
// effect, before the first pass that needs them.
func (r *Renderer) finishTemporal(b *engine.RenderBundle, drawn mat4) error {
	if !r.temporalFollows {
		return nil
	}
	if err := r.prepareMotion(b, drawn); err != nil || !r.temporalActive {
		return err
	}
	effect, _ := temporalEffect(b.PostEffects)
	r.device.Queue().WriteBuffer(r.temporalUniform, 0, r.temporalUniforms(effect, drawn))
	return nil
}

func halton(index, base int) float32 {
	out, scale := 0.0, 1.0
	for ; index > 0; index /= base {
		scale /= float64(base)
		out += scale * float64(index%base)
	}
	return float32(out)
}

// motionRows holds what the shaders of TAA and MotionBlur share: the way of clip
// space to the last frame, the distances, and the shift of this frame.
func (r *Renderer) motionRows(drawn mat4) (values [temporalUniformSize / 4]float32) {
	inverse := mat4Inverse(drawn)
	previous := r.temporalCamera.matrix
	if !r.temporalReady && !r.blurReady {
		previous = r.temporalPending.matrix
	}
	view := cameraViewMatrix(r.temporalCamera.record)
	now := cameraViewMatrix(r.temporalPending.record)
	// distance times the inverse gives the row that maps clip space to a distance.
	row := func(m mat4) (out [4]float32) {
		for column := range out {
			sum := 0.0
			for k := range 4 {
				sum -= float64(m[k*4+2]) * inverse[column*4+k]
			}
			out[column] = float32(sum)
		}
		return out
	}
	for column := range 4 {
		for line := range 4 {
			sum := 0.0
			for k := range 4 {
				sum += float64(previous[k*4+line]) * inverse[column*4+k]
			}
			values[column*4+line] = float32(sum)
		}
		values[16+column] = float32(inverse[column*4+3])
	}
	current, last := row(now), row(view)
	copy(values[20:], current[:])
	copy(values[24:], last[:])
	copy(values[28:], r.temporalJitter[:])
	if len(r.motionMovers) > 0 {
		values[30] = 1
	}
	return values
}

func (r *Renderer) temporalUniforms(effect engine.RenderPostEffect, drawn mat4) []byte {
	setting := func(name string, unset, low, high float64) float32 {
		return postSetting(effect, name, unset, low, high)
	}
	values := r.motionRows(drawn)
	// A young history weighs as much as the frames in it.
	weight := min(setting("historyWeight", 0.9, 0, 0.95), float32(r.temporalFrames)/float32(r.temporalFrames+1))
	ready := float32(0)
	if r.temporalReady {
		ready = 1
	}
	copy(values[32:], []float32{weight, setting("clampGamma", 1, 0.5, 3), setting("depthThreshold", 0.01, 0.0001, 0.1), ready})
	out := make([]byte, temporalUniformSize)
	putFloat32s(out, values[:])
	return out
}

func (r *Renderer) ensureTemporal(width, height int) error {
	if r.temporalPipeline == nil {
		resolve, err := r.temporalPass("bundle.postfx.temporal", temporalResolveWGSL, "fs_main", r.hdrFormat)
		if err != nil {
			return err
		}
		r.temporalPipeline = resolve
		if r.temporalCopy, err = r.temporalPass("bundle.postfx.temporalStore", temporalCopyWGSL, "fs_main", r.hdrFormat); err != nil {
			return err
		}
		if r.temporalUniform, err = r.device.CreateBuffer(gpu.BufferDesc{Size: temporalUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.postfx.temporal.uniform"}); err != nil {
			return fmt.Errorf("bundle.temporal: %w", err)
		}
	}
	for i := range r.temporalHistory {
		if r.temporalHistory[i] != nil {
			continue
		}
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: width, Height: height, Format: r.hdrFormat,
			Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding, Label: "bundle.postfx.temporal.history"})
		if err != nil {
			return fmt.Errorf("bundle.temporal: %w", err)
		}
		r.temporalHistory[i], r.temporalViews[i] = texture, texture.CreateView()
	}
	return nil
}

func (r *Renderer) temporalPass(label, source, entry string, format gpu.TextureFormat) (gpu.RenderPipeline, error) {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: source, Label: label})
	if err != nil {
		return nil, fmt.Errorf("bundle.temporal: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:     gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment:   gpu.FragmentStageDesc{Module: shader, EntryPoint: entry, Targets: []gpu.ColorTargetState{{Format: format, WriteMask: gpu.ColorWriteAll}}},
		Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		AutoLayout: true,
		Label:      label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.temporal: %w", err)
	}
	return pipeline, nil
}

func (r *Renderer) bindTemporal(scene, depthView gpu.TextureView) error {
	vectors := r.motionViews[0]
	if vectors == nil {
		vectors = r.hdrView // the shader reads no vector then
	}
	if r.temporalSceneView == scene && r.temporalDepthView == depthView && r.temporalMotionView == vectors && r.temporalResolve[0] != nil {
		return nil
	}
	r.destroyTemporalGroups()
	for i := range r.temporalResolve {
		var err error
		if r.temporalResolve[i], err = r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.temporalPipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{
			{Binding: 0, TextureView: scene}, {Binding: 1, TextureView: depthView}, {Binding: 2, TextureView: r.temporalViews[1-i]},
			{Binding: 3, Sampler: r.presentSampler}, {Binding: 4, Buffer: r.temporalUniform, Size: temporalUniformSize},
			{Binding: 5, TextureView: vectors},
		}, Label: "bundle.postfx.temporal.bg"}); err != nil {
			return fmt.Errorf("bundle.temporal: %w", err)
		}
		if r.temporalStore[i], err = r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.temporalCopy.GetBindGroupLayout(0),
			Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: r.temporalViews[i]}}, Label: "bundle.postfx.temporalStore.bg"}); err != nil {
			return fmt.Errorf("bundle.temporal: %w", err)
		}
	}
	r.temporalSceneView, r.temporalDepthView, r.temporalMotionView = scene, depthView, vectors
	return nil
}

// recordTemporal resolves the scene into the history and puts the result back in
// r.hdrView, so the rest of the frame works on the smoothed picture.
func (r *Renderer) recordTemporal(enc gpu.CommandEncoder, scene, depthView gpu.TextureView) error {
	if !r.temporalActive {
		return nil
	}
	if err := r.bindTemporal(scene, depthView); err != nil {
		return err
	}
	into := r.temporalFrames % 2
	r.drawFullscreen(enc, postSlotTemporal, "bundle.postfx.temporal", r.temporalViews[into], r.temporalPipeline, r.temporalResolve[into])
	r.drawFullscreen(enc, postSlotTemporalStore, "bundle.postfx.temporalStore", r.hdrView, r.temporalCopy, r.temporalStore[into])
	return nil
}

// keepTemporal takes the camera of a submitted frame as that of the history.
func (r *Renderer) keepTemporal() {
	if r.temporalFollows {
		r.temporalCamera = r.temporalPending
		r.temporalFrames++
	}
	r.keepMotion()
}

func (r *Renderer) destroyTemporalGroups() {
	for i := range r.temporalResolve {
		for _, group := range [...]gpu.BindGroup{r.temporalResolve[i], r.temporalStore[i]} {
			if group != nil {
				group.Destroy()
			}
		}
		r.temporalResolve[i], r.temporalStore[i] = nil, nil
	}
}

func (r *Renderer) destroyTemporalTargets() {
	r.destroyTemporalGroups()
	r.destroyMotionTargets()
	for i, texture := range r.temporalHistory {
		if texture != nil {
			texture.Destroy()
		}
		r.temporalHistory[i], r.temporalViews[i] = nil, nil
	}
}

func (r *Renderer) destroyTemporal() {
	r.destroyTemporalTargets()
	r.destroyMotion()
	for _, pipeline := range [...]gpu.RenderPipeline{r.temporalPipeline, r.temporalCopy, r.temporalFinal} {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	if r.temporalFinalGroup != nil {
		r.temporalFinalGroup.Destroy()
	}
	if r.temporalUniform != nil {
		r.temporalUniform.Destroy()
	}
	r.temporalLayer = temporalLayer{}
}

// recordFinalPass writes the finished picture to the surface, through FXAA unless
// the history already smoothed the edges. An FXAA effect in the chain still runs. An
// SMAA effect takes the place of FXAA. FXAA that ran in front of sharpen or grain
// doesn't run again.
func (r *Renderer) recordFinalPass(enc gpu.CommandEncoder, surfaceView gpu.TextureView, effects []engine.RenderPostEffect) error {
	if i := smaaEffect(effects); i >= 0 {
		if err := r.prepareSMAA(effects[i]); err != nil {
			return err
		}
		r.recordSMAA(enc, surfaceView)
		return nil
	}
	if r.smaaUniform != nil {
		r.destroySMAA()
	}
	plain := r.temporalActive && r.temporalReady
	for i := range effects {
		plain = plain && !isPostEffect(effects[i], "fxaa")
	}
	if !plain && r.earlyEdges.pipeline == nil {
		r.recordFXAAPass(enc, surfaceView)
		return nil
	}
	if r.temporalFinal == nil {
		pipeline, err := r.temporalPass("bundle.postfx.final", fxaa311WGSL(surfaceUsesHDR10(r.surfaceFormat)), "fs_plain", r.surfaceFormat)
		if err != nil {
			return err
		}
		r.temporalFinal = pipeline
	}
	if r.temporalFinalView != r.postFXView {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: r.temporalFinal.GetBindGroupLayout(0),
			Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: r.postFXView}, {Binding: 1, Sampler: r.presentSampler}}, Label: "bundle.postfx.final.bg"})
		if err != nil {
			return fmt.Errorf("bundle.temporal: %w", err)
		}
		if r.temporalFinalGroup != nil {
			r.temporalFinalGroup.Destroy()
		}
		r.temporalFinalGroup, r.temporalFinalView = group, r.postFXView
	}
	r.drawFullscreen(enc, postSlotFXAA, "bundle.postfx.final", surfaceView, r.temporalFinal, r.temporalFinalGroup)
	return nil
}

func (r *Renderer) drawFullscreen(enc gpu.CommandEncoder, slot postPassSlot, label string, target gpu.TextureView, pipeline gpu.RenderPipeline, group gpu.BindGroup) {
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.postColorAttachments(slot, target), Label: label})
	pass.SetPipeline(pipeline)
	pass.SetBindGroup(0, group)
	pass.Draw(3, 1, 0, 0)
	pass.End()
}

// mat4Inverse inverts by elimination, in double precision because the depth of a
// projection needs it.
func mat4Inverse(m mat4) (out [16]float64) {
	var work [4][8]float64
	for row := range 4 {
		for column := range 4 {
			work[row][column] = float64(m[column*4+row])
		}
		work[row][4+row] = 1
	}
	for column := range 4 {
		pivot := column
		for row := column + 1; row < 4; row++ {
			if math.Abs(work[row][column]) > math.Abs(work[pivot][column]) {
				pivot = row
			}
		}
		work[column], work[pivot] = work[pivot], work[column]
		if work[column][column] == 0 {
			return out
		}
		scale := 1 / work[column][column]
		for k := range work[column] {
			work[column][k] *= scale
		}
		for row := range 4 {
			if factor := work[row][column]; row != column && factor != 0 {
				for k := range work[row] {
					work[row][k] -= factor * work[column][k]
				}
			}
		}
	}
	for row := range 4 {
		for column := range 4 {
			out[column*4+row] = work[row][4+column]
		}
	}
	return out
}
