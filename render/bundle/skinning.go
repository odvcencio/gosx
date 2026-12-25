package bundle

import (
	_ "embed"
	"fmt"
	"slices"

	"m31labs.dev/gosx/render/gpu"
)

// # GPU skinning
//
// The renderer owns a skinned lit pipeline variant whose vertex stage reads
// joint indices, weights, a bind-pose transform stream, and a bone-matrix
// palette storage buffer. The palette helpers here are callable from outside
// the package so render/bundle/anim or a glTF loader can drive the pipeline
// without yanking internals.

// MaxBonesPerPalette caps one skeleton at 128 bones. That's generous for
// any humanoid rig and small enough to keep the palette binding under
// 8 KB of uniform/storage space, well within WebGPU's default limits.
const MaxBonesPerPalette = 128

// BonePaletteSize is the byte stride of a single palette slot (one mat4).
const BonePaletteSize = 64

// skinningWGSL is a drop-in WGSL function callable from a skinned vertex
// shader. It reads the bound bone palette, blends up to 4 weighted
// transforms, and returns the skinned world-space position + normal.
//
// Expected bindings (declared by the skinned pipeline when it lands):
//
//	@group(2) @binding(0) var<storage, read> bonePalette : array<mat4x4<f32>>;
//
// Expected vertex attributes (in addition to the lit pipeline's):
//
//	@location(N+0) joints  : vec4<u32>
//	@location(N+1) weights : vec4<f32>
//
// The function blends joints[j] transforms weighted by weights[j]. Callers
// should normalize weights on export so the sum is ~1.0 per vertex.
//
//go:embed skinning.wgsl
var skinningWGSL string

// SkinningSource returns the WGSL source for the skinning helper. Exposed
// so downstream packages that build skinned pipelines can concatenate this
// with their own vertex/fragment code.
func SkinningSource() string { return skinningWGSL }

// BonePalette describes a skeleton's bone-matrix storage buffer. One
// instance per active skeleton; uploaded each frame from the CPU-side
// clip evaluator via UploadBonePalette.
type BonePalette struct {
	// Capacity is the number of bones allocated in the storage buffer
	// (always ≤ MaxBonesPerPalette).
	Capacity int

	// Buffer is the backing storage buffer, usage = storage | copy_dst.
	Buffer gpu.Buffer

	bindGroup gpu.BindGroup
	// variants bind the same buffer for the other skinned pipelines.
	variants [8]gpu.BindGroup
	motion   *paletteMotion
}

// The places in BonePalette.variants.
const (
	blendedBones = iota
	normalsBones
	weightedBones
	overlayAlwaysBones
	overlayBiasBones
	depthlessBones
	depthWritingBones
	subsurfaceBones
)

// paletteMotion holds the matrices of a palette and those of the last frame.
type paletteMotion struct {
	uploaded, drawn []float32
	moved           bool       // they differ
	previous        gpu.Buffer // drawn on the GPU
	previousFrame   uint64
	groups          [2]gpu.BindGroup      // solid and see-through
	pipelines       [2]gpu.RenderPipeline // that the groups were made for
}

// CreateBonePalette allocates a storage buffer sized for capacity bones and
// a bind group for the skinned lit pipeline's @group(2) palette slot.
func (r *Renderer) CreateBonePalette(capacity int) (*BonePalette, error) {
	if capacity <= 0 || capacity > MaxBonesPerPalette {
		return nil, fmt.Errorf("bundle.CreateBonePalette: capacity %d out of range (1..%d)",
			capacity, MaxBonesPerPalette)
	}
	if r.skinnedPaletteLayout == nil {
		return nil, fmt.Errorf("bundle.CreateBonePalette: skinned pipeline not built")
	}
	buf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  capacity * BonePaletteSize,
		Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst,
		Label: fmt.Sprintf("bundle.bonePalette(%d)", capacity),
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.CreateBonePalette: %w", err)
	}
	bg, err := r.createPaletteBindGroup(r.skinnedPaletteLayout, buf, capacity)
	if err != nil {
		buf.Destroy()
		return nil, fmt.Errorf("bundle.CreateBonePalette: bind group: %w", err)
	}
	return &BonePalette{Capacity: capacity, Buffer: buf, bindGroup: bg}, nil
}

func (r *Renderer) createPaletteBindGroup(layout gpu.BindGroupLayout, buf gpu.Buffer, capacity int) (gpu.BindGroup, error) {
	return r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: layout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: buf, Size: capacity * BonePaletteSize},
		},
		Label: fmt.Sprintf("bundle.bonePalette(%d).bindgroup", capacity),
	})
}

// RegisterBonePalette makes palette available to RenderInstancedMesh entries
// whose SkinID matches id. Passing nil removes an existing registration.
func (r *Renderer) RegisterBonePalette(id string, palette *BonePalette) error {
	if id == "" {
		return fmt.Errorf("bundle.RegisterBonePalette: id is required")
	}
	if palette == nil {
		delete(r.bonePalettes, id)
		return nil
	}
	if palette.Buffer == nil || palette.bindGroup == nil {
		return fmt.Errorf("bundle.RegisterBonePalette: incomplete palette %q", id)
	}
	r.bonePalettes[id] = palette
	return nil
}

// UploadBonePalette writes a fresh palette into the storage buffer. matrices
// must be len = 16 * boneCount (column-major mat4 per bone), with
// boneCount ≤ palette.Capacity.
func (r *Renderer) UploadBonePalette(palette *BonePalette, matrices []float32) error {
	if palette == nil || palette.Buffer == nil {
		return fmt.Errorf("bundle.UploadBonePalette: nil palette")
	}
	if len(matrices)%16 != 0 {
		return fmt.Errorf("bundle.UploadBonePalette: len %% 16 must be 0 (got %d)", len(matrices))
	}
	boneCount := len(matrices) / 16
	if boneCount > palette.Capacity {
		return fmt.Errorf("bundle.UploadBonePalette: %d bones exceeds capacity %d",
			boneCount, palette.Capacity)
	}
	r.device.Queue().WriteBuffer(palette.Buffer, 0, float32sToBytes(matrices))
	if palette.motion == nil {
		palette.motion = &paletteMotion{uploaded: make([]float32, palette.Capacity*16), drawn: make([]float32, palette.Capacity*16)}
	}
	motion := palette.motion
	copy(motion.uploaded, matrices)
	motion.moved = !slices.Equal(motion.uploaded, motion.drawn)
	return nil
}

// DestroyBonePalette frees the underlying storage buffer.
func (r *Renderer) DestroyBonePalette(palette *BonePalette) {
	if palette == nil || palette.Buffer == nil {
		return
	}
	if palette.bindGroup != nil {
		palette.bindGroup.Destroy()
		palette.bindGroup = nil
	}
	for i, group := range palette.variants {
		if group != nil {
			group.Destroy()
		}
		palette.variants[i] = nil
	}
	if palette.motion != nil {
		for _, group := range palette.motion.groups {
			if group != nil {
				group.Destroy()
			}
		}
		if palette.motion.previous != nil {
			palette.motion.previous.Destroy()
		}
		palette.motion = nil
	}
	palette.Buffer.Destroy()
	palette.Buffer = nil
}

func (r *Renderer) buildDefaultBonePalette() error {
	palette, err := r.CreateBonePalette(1)
	if err != nil {
		return err
	}
	identity := []float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 0, 0, 1,
	}
	if err := r.UploadBonePalette(palette, identity); err != nil {
		r.DestroyBonePalette(palette)
		return err
	}
	r.defaultBonePalette = palette
	return nil
}
