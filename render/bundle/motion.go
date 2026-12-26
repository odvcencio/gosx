package bundle

import (
	"bytes"
	"fmt"
	"slices"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const motionUniformSize = 160

// The motion pass draws every mesh that moved since the last frame into a target
// of its own, with its own depth. A pixel holds the way back to where the surface
// was, in parts of the frame, then its distance now and its distance then. A
// distance of zero then means that nothing moved here, and a negative one marks a
// see-through mesh that moves in front of the pixel. temporalResolveWGSL uses the
// way only where the distance now is that of the visible surface.
const motionWGSL = `
struct MotionUniforms {
  current          : mat4x4<f32>, // world to clip space, with the shift of this frame
  previous         : mat4x4<f32>, // that of the last frame, without its shift
  currentDistance  : vec4<f32>,
  previousDistance : vec4<f32>,
};

@group(0) @binding(0) var<uniform> motion : MotionUniforms;

struct MotionOut {
  @builtin(position) position : vec4<f32>,
  @location(0) now       : vec4<f32>,
  @location(1) before    : vec4<f32>,
  @location(2) distances : vec2<f32>,
};

fn place(now : vec4<f32>, before : vec4<f32>) -> MotionOut {
  var out : MotionOut;
  out.now = motion.current * now;
  out.before = motion.previous * before;
  out.distances = vec2<f32>(dot(motion.currentDistance, now), dot(motion.previousDistance, before));
  out.position = vec4<f32>(out.now.xy, (out.now.z + out.now.w) * 0.5, out.now.w);
  return out;
}

@fragment
fn fs_main(in : MotionOut) -> @location(0) vec4<f32> {
  if (in.before.w <= 0.0) {
    return vec4<f32>(0.0);
  }
  let now = in.now.xy / in.now.w;
  let before = in.before.xy / in.before.w;
  return vec4<f32>((before.x - now.x) * 0.5, (now.y - before.y) * 0.5, clamp(in.distances.x, 0.0, 60000.0), clamp(in.distances.y, 0.001, 60000.0));
}
`

const motionMaskWGSL = `
@group(0) @binding(1) var sceneDepth : texture_depth_2d;

@fragment
fn fs_mask(in : MotionOut) -> @location(0) vec4<f32> {
  if (in.position.z > textureLoad(sceneDepth, vec2<i32>(in.position.xy), 0)) {
    discard;
  }
  return vec4<f32>(0.0, 0.0, 0.0, -1.0);
}
`

const motionRigidWGSL = `
@vertex
fn vs_main(
  @location(0) pos : vec3<f32>,
  @location(1) m0 : vec4<f32>,
  @location(2) m1 : vec4<f32>,
  @location(3) m2 : vec4<f32>,
  @location(4) m3 : vec4<f32>,
  @location(5) p0 : vec4<f32>,
  @location(6) p1 : vec4<f32>,
  @location(7) p2 : vec4<f32>,
  @location(8) p3 : vec4<f32>,
  @location(9) previousPos : vec3<f32>,
) -> MotionOut {
  return place(mat4x4<f32>(m0, m1, m2, m3) * vec4<f32>(pos, 1.0), mat4x4<f32>(p0, p1, p2, p3) * vec4<f32>(previousPos, 1.0));
}
`

const motionSkinnedWGSL = `
@group(1) @binding(0) var<storage, read> bones : array<mat4x4<f32>>;
@group(1) @binding(1) var<storage, read> previousBones : array<mat4x4<f32>>;

@vertex
fn vs_main(
  @location(0) pos : vec3<f32>,
  @location(1) m0 : vec4<f32>,
  @location(2) m1 : vec4<f32>,
  @location(3) m2 : vec4<f32>,
  @location(4) m3 : vec4<f32>,
  @location(5) p0 : vec4<f32>,
  @location(6) p1 : vec4<f32>,
  @location(7) p2 : vec4<f32>,
  @location(8) p3 : vec4<f32>,
  @location(9) joints : vec4<u32>,
  @location(10) weights : vec4<f32>,
  @location(11) b0 : vec4<f32>,
  @location(12) b1 : vec4<f32>,
  @location(13) b2 : vec4<f32>,
  @location(14) b3 : vec4<f32>,
) -> MotionOut {
  let base = vec4<f32>(pos, 1.0);
  var now = base;
  var before = base;
  // applySkinning in skinning.wgsl has the same rule for missing weights.
  if (weights.x + weights.y + weights.z + weights.w >= 1e-4) {
    now = vec4<f32>(0.0);
    before = vec4<f32>(0.0);
    for (var i = 0; i < 4; i = i + 1) {
      now = now + (bones[joints[i]] * base) * weights[i];
      before = before + (previousBones[joints[i]] * base) * weights[i];
    }
  }
  let bindPose = mat4x4<f32>(b0, b1, b2, b3);
  return place(mat4x4<f32>(m0, m1, m2, m3) * (bindPose * now), mat4x4<f32>(p0, p1, p2, p3) * (bindPose * before));
}
`

// motionLayer finds the meshes that moved, for the temporal layer. It holds
// records only while the TAA or the MotionBlur effect runs, and a pass and its targets only once
// something moved.
type motionLayer struct {
	motionRecords map[motionKey]*motionRecord
	motionMovers  []motionMover
	motionFrame   uint64
	motionUnsent  bool // the records are ahead of the last submitted frame

	motionUniform   gpu.Buffer
	motionPipelines [4]gpu.RenderPipeline // skinned in bit 0, see-through in bit 1
	motionGroups    [4]gpu.BindGroup
	motionDepthRead gpu.TextureView // what the see-through groups read
	motionTargets   [2]gpu.Texture  // vectors, then depth
	motionViews     [2]gpu.TextureView
	motionColor     [1]gpu.RenderPassColorAttachment
	motionDepth     gpu.RenderPassDepthStencilAttachment
}

// motionKey names a mesh by its ID, and among equal IDs by their order. A mesh
// without an ID goes by its slot.
type motionKey struct {
	id    string
	index int
}

// motionRecord is a mesh as the last frame drew it.
type motionRecord struct {
	transforms []float64
	count      int
	vertices   int
	positions  gpu.Buffer
	authored   *meshVerticesResources // owner of positions, or nil for a built-in shape
	frame      uint64
	uses       int // meshes with this ID so far, on the record of the first

	buffer   gpu.Buffer // transforms on the GPU, for a mesh that moves
	capacity int
	scratch  []byte
}

type motionMover struct {
	slot      int
	record    *motionRecord
	positions gpu.Buffer
	palette   *BonePalette
}

func (r *Renderer) motionRecordFor(slot int, id string) (*motionRecord, bool) {
	key := motionKey{id: id, index: slot}
	if id != "" {
		key.index = 0
		if first := r.motionRecords[key]; first != nil && first.frame == r.motionFrame {
			first.uses++
			key.index = first.uses
		}
	}
	record, known := r.motionRecords[key]
	if !known {
		record = &motionRecord{}
		r.motionRecords[key] = record
	}
	known = known && record.frame+1 == r.motionFrame
	record.frame, record.uses = r.motionFrame, 0
	return record, known
}

// holdLastVertices keeps the authored geometry of the last frame for this one, in
// which a posed mesh needs it to say where it came from.
func (r *Renderer) holdLastVertices() {
	for _, record := range r.motionRecords {
		if record.authored != nil && !record.authored.evicted {
			record.authored.usedFrame = r.frame
		}
	}
}

// prepareMotion compares the meshes with the last frame and lists those that
// moved. As in the browser, a group of instances takes part only with
// TrackInstances, because its transforms cost memory and time. Objects that come
// with their vertices in the world, and meshes that a compute pass moves, follow
// the camera alone.
func (r *Renderer) prepareMotion(b *engine.RenderBundle, drawn mat4) error {
	r.motionMovers = r.motionMovers[:0]
	if r.motionRecords == nil {
		r.motionRecords = make(map[motionKey]*motionRecord)
	}
	r.motionFrame++
	r.motionUnsent = true
	effect, _ := temporalEffect(b.PostEffects)
	every := effect.Params["trackInstances"] > 0
	for i := range r.meshStates {
		st, mesh := &r.meshStates[i], &b.InstancedMeshes[i]
		if !st.drawable || st.overlay != overlayNone || !st.skinned && !every && st.instanceCount != 1 || len(mesh.Transforms) < st.instanceCount*16 {
			continue
		}
		if positions, _ := r.instancedVertexDrawSource(st, mesh.ID); positions != st.prim.positions {
			continue
		}
		if instances, _, _ := r.instanceDrawSource(st); instances != st.cull.outputBuf {
			continue
		}
		record, known := r.motionRecordFor(i, mesh.ID)
		mover := motionMover{slot: i, record: record, positions: st.prim.positions}
		now := liveTransforms(mesh.Transforms, st.instanceCount)
		moved := record.count == st.instanceCount && !bytes.Equal(float64Bytes(record.transforms), float64Bytes(now))
		if st.skinned {
			mover.palette = r.bonePaletteForMesh(*mesh)
			if mover.palette == nil || mover.palette.motion == nil {
				continue // nothing was uploaded to it yet
			}
			moved = moved || mover.palette.motion.moved
		} else if record.positions != st.prim.positions && record.vertices == st.vertexCount && (record.authored == nil || !record.authored.evicted) {
			mover.positions = record.positions
			moved = true
		}
		if known && r.temporalReady && (moved || record.count != st.instanceCount) && record.vertices == st.vertexCount {
			// An instance that is new came from where it is.
			if record.count < st.instanceCount {
				record.transforms = append(record.transforms, now[record.count*16:]...)
			}
			if err := r.uploadMotionRecord(record, st.instanceCount); err != nil {
				return err
			}
			r.motionMovers = append(r.motionMovers, mover)
		}
		record.transforms, record.count = append(record.transforms[:0], now...), st.instanceCount
		record.vertices, record.positions, record.authored = st.vertexCount, st.prim.positions, st.meshVertices
	}
	for key, record := range r.motionRecords {
		if record.frame != r.motionFrame {
			if record.buffer != nil {
				record.buffer.Destroy()
			}
			delete(r.motionRecords, key)
		}
	}
	if len(r.motionMovers) == 0 {
		return nil
	}
	return r.ensureMotion(drawn)
}

func (r *Renderer) uploadMotionRecord(record *motionRecord, count int) error {
	if record.capacity < count {
		if record.buffer != nil {
			record.buffer.Destroy()
			record.buffer, record.capacity = nil, 0
		}
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: count * 64, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "bundle.motion.previous"})
		if err != nil {
			return fmt.Errorf("bundle.motion: %w", err)
		}
		record.buffer, record.capacity = buffer, count
	}
	record.scratch = slices.Grow(record.scratch[:0], count*64)[:count*64]
	for i, value := range record.transforms[:count*16] {
		putFloat32s(record.scratch[i*4:], []float32{float32(value)})
	}
	r.device.Queue().WriteBuffer(record.buffer, 0, record.scratch)
	return nil
}

func (r *Renderer) ensureMotion(drawn mat4) error {
	if r.motionUniform == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: motionUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.motion.uniform"})
		if err != nil {
			return fmt.Errorf("bundle.motion: %w", err)
		}
		r.motionUniform = buffer
	}
	var values [motionUniformSize / 4]float32
	copy(values[:], drawn[:])
	copy(values[16:], r.temporalCamera.matrix[:])
	now, before := cameraViewMatrix(r.temporalPending.record), cameraViewMatrix(r.temporalCamera.record)
	for column := range 4 {
		values[32+column], values[36+column] = -now[column*4+2], -before[column*4+2]
	}
	var data [motionUniformSize]byte
	putFloat32s(data[:], values[:])
	r.device.Queue().WriteBuffer(r.motionUniform, 0, data[:])

	size := r.temporalPending.size
	for i, format := range [...]gpu.TextureFormat{gpu.FormatRGBA16Float, gpu.FormatDepth32Float} {
		if r.motionTargets[i] != nil {
			continue
		}
		usage := gpu.TextureUsageRenderAttachment
		if i == 0 {
			usage |= gpu.TextureUsageTextureBinding
		}
		texture, err := r.device.CreateTexture(gpu.TextureDesc{Width: size[0], Height: size[1], Format: format, Usage: usage, Label: "bundle.motion.target"})
		if err != nil {
			return fmt.Errorf("bundle.motion: %w", err)
		}
		r.motionTargets[i], r.motionViews[i] = texture, texture.CreateView()
	}
	for i := range r.motionMovers {
		palette := r.motionMovers[i].palette
		if palette == nil || palette.motion.previousFrame == r.motionFrame {
			continue
		}
		palette.motion.previousFrame = r.motionFrame
		if palette.motion.previous == nil {
			buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: palette.Capacity * BonePaletteSize, Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst, Label: "bundle.motion.bones"})
			if err != nil {
				return fmt.Errorf("bundle.motion: %w", err)
			}
			palette.motion.previous = buffer
		}
		r.device.Queue().WriteBuffer(palette.motion.previous, 0, float32sToBytes(palette.motion.drawn))
	}
	return nil
}

func (r *Renderer) motionPipeline(skinned, seeThrough bool) (gpu.RenderPipeline, int, error) {
	index := 0
	source, label, entry := motionWGSL+motionRigidWGSL, "bundle.motion", "fs_main"
	if skinned {
		index, source, label = 1, motionWGSL+motionSkinnedWGSL, "bundle.motion.skinned"
	}
	if seeThrough {
		index, source, label, entry = index+2, source+motionMaskWGSL, label+".mask", "fs_mask"
	}
	if r.motionPipelines[index] != nil {
		return r.motionPipelines[index], index, nil
	}
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: source, Label: label})
	if err != nil {
		return nil, 0, fmt.Errorf("bundle.motion: %w", err)
	}
	defer shader.Destroy()
	matrix := func(stride, location int, step gpu.VertexStepMode) gpu.VertexBufferLayout {
		layout := gpu.VertexBufferLayout{ArrayStride: stride, StepMode: step}
		for i := range 4 {
			layout.Attributes = append(layout.Attributes, gpu.VertexAttribute{ShaderLocation: location + i, Offset: i * 16, Format: gpu.VertexFormatFloat32x4})
		}
		return layout
	}
	vector := func(stride, location int, format gpu.VertexFormat) gpu.VertexBufferLayout {
		return gpu.VertexBufferLayout{ArrayStride: stride, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{{ShaderLocation: location, Format: format}}}
	}
	buffers := []gpu.VertexBufferLayout{vector(12, 0, gpu.VertexFormatFloat32x3), matrix(instanceRecordStride, 1, gpu.StepInstance), matrix(64, 5, gpu.StepInstance)}
	if skinned {
		buffers = append(buffers, vector(16, 9, gpu.VertexFormatUint32x4), vector(16, 10, gpu.VertexFormatFloat32x4), matrix(64, 11, gpu.StepVertex))
	} else {
		buffers = append(buffers, vector(12, 9, gpu.VertexFormatFloat32x3))
	}
	compare := gpu.CompareLess
	if seeThrough {
		compare = gpu.CompareAlways
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex:       gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main", Buffers: buffers},
		Fragment:     gpu.FragmentStageDesc{Module: shader, EntryPoint: entry, Targets: []gpu.ColorTargetState{{Format: gpu.FormatRGBA16Float, WriteMask: gpu.ColorWriteAll}}},
		Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: !seeThrough, DepthCompare: compare},
		AutoLayout:   true,
		Label:        label,
	})
	if err != nil {
		return nil, 0, fmt.Errorf("bundle.motion: %w", err)
	}
	r.motionPipelines[index] = pipeline
	return pipeline, index, nil
}

func (r *Renderer) motionGroup(pipeline gpu.RenderPipeline, index int, depthView gpu.TextureView) (gpu.BindGroup, error) {
	if r.motionDepthRead != depthView {
		for i := 2; i < 4; i++ {
			if r.motionGroups[i] != nil {
				r.motionGroups[i].Destroy()
				r.motionGroups[i] = nil
			}
		}
		r.motionDepthRead = depthView
	}
	if r.motionGroups[index] != nil {
		return r.motionGroups[index], nil
	}
	entries := []gpu.BindGroupEntry{{Binding: 0, Buffer: r.motionUniform, Size: motionUniformSize}}
	if index >= 2 {
		entries = append(entries, gpu.BindGroupEntry{Binding: 1, TextureView: depthView})
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: pipeline.GetBindGroupLayout(0), Entries: entries, Label: "bundle.motion.bg"})
	if err != nil {
		return nil, fmt.Errorf("bundle.motion: %w", err)
	}
	r.motionGroups[index] = group
	return group, nil
}

// recordMotion draws the meshes that moved, the see-through ones last.
func (r *Renderer) recordMotion(enc gpu.CommandEncoder, b *engine.RenderBundle, depthView gpu.TextureView) error {
	if len(r.motionMovers) == 0 {
		return nil
	}
	r.motionColor[0] = gpu.RenderPassColorAttachment{View: r.motionViews[0], LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore}
	r.motionDepth = gpu.RenderPassDepthStencilAttachment{View: r.motionViews[1], DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpDiscard, DepthClearValue: 1}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: r.motionColor[:], DepthStencilAttachment: &r.motionDepth, Label: "bundle.motion"})
	defer pass.End()
	for _, seeThrough := range [...]bool{false, true} {
		for i := range r.motionMovers {
			mover := &r.motionMovers[i]
			st := &r.meshStates[mover.slot]
			if st.fp.blended() != seeThrough {
				continue
			}
			pipeline, index, err := r.motionPipeline(st.skinned, seeThrough)
			if err != nil {
				return err
			}
			group, err := r.motionGroup(pipeline, index, depthView)
			if err != nil {
				return err
			}
			pass.SetPipeline(pipeline)
			pass.SetBindGroup(0, group)
			pass.SetVertexBuffer(0, st.prim.positions)
			pass.SetVertexBuffer(1, st.cull.inputBuf)
			pass.SetVertexBuffer(2, mover.record.buffer)
			if !st.skinned {
				pass.SetVertexBuffer(3, mover.positions)
			} else {
				skin, err := r.ensureSkinBuffers(st.key, st.vertexCount, b.InstancedMeshes[mover.slot])
				if err != nil {
					return err
				}
				bones, err := r.motionBones(mover.palette, pipeline, index)
				if err != nil {
					return err
				}
				pass.SetBindGroup(1, bones)
				pass.SetVertexBuffer(3, skin.joints)
				pass.SetVertexBuffer(4, skin.weights)
				pass.SetVertexBuffer(5, skin.bindPose)
			}
			pass.Draw(st.vertexCount, st.instanceCount, 0, 0)
		}
	}
	return nil
}

func (r *Renderer) motionBones(palette *BonePalette, pipeline gpu.RenderPipeline, index int) (gpu.BindGroup, error) {
	group := &palette.motion.groups[index/2]
	if *group != nil && palette.motion.pipelines[index/2] != pipeline {
		// The effect was off for a while, and its pipelines were built again.
		(*group).Destroy()
		*group = nil
	}
	if *group == nil {
		size := palette.Capacity * BonePaletteSize
		made, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: pipeline.GetBindGroupLayout(1), Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: palette.Buffer, Size: size}, {Binding: 1, Buffer: palette.motion.previous, Size: size},
		}, Label: "bundle.motion.bones.bg"})
		if err != nil {
			return nil, fmt.Errorf("bundle.motion: %w", err)
		}
		*group, palette.motion.pipelines[index/2] = made, pipeline
	}
	return *group, nil
}

// keepMotion takes the poses of a submitted frame as the last ones.
func (r *Renderer) keepMotion() {
	r.motionUnsent = false
	keep := func(palette *BonePalette) {
		if palette != nil && palette.motion != nil && palette.motion.moved {
			copy(palette.motion.drawn, palette.motion.uploaded)
			palette.motion.moved = false
		}
	}
	keep(r.defaultBonePalette)
	for _, palette := range r.bonePalettes {
		keep(palette)
	}
}

func (r *Renderer) destroyMotionTargets() {
	for i, texture := range r.motionTargets {
		if texture != nil {
			texture.Destroy()
		}
		r.motionTargets[i], r.motionViews[i] = nil, nil
	}
}

func (r *Renderer) destroyMotion() {
	r.destroyMotionTargets()
	for _, record := range r.motionRecords {
		if record.buffer != nil {
			record.buffer.Destroy()
		}
	}
	for i := range r.motionPipelines {
		if r.motionPipelines[i] != nil {
			r.motionPipelines[i].Destroy()
		}
		if r.motionGroups[i] != nil {
			r.motionGroups[i].Destroy()
		}
	}
	if r.motionUniform != nil {
		r.motionUniform.Destroy()
	}
	r.motionLayer = motionLayer{}
}
