package scene

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strings"
)

// GPUDrivenLODLevel describes one mesh level in a GPU-driven batch. LODs are
// ordered from highest detail to lowest detail. An instance takes the first
// level whose MinScreenRadius and MaxDistance it passes, and the last level when
// it passes none.
//
// MeshID names the batch's own mesh, or another InstancedMesh whose geometry
// draws the level; empty means the batch's own. MinScreenRadius is the smallest
// projected radius in pixels, and MaxDistance the greatest distance from the
// camera to the instance's centre, at which the level is used. Zero, the
// default, sets no limit. The level draws IndexCount vertices of the unindexed
// geometry from BaseVertex plus FirstIndex; an IndexCount of zero, the default,
// draws to the end.
type GPUDrivenLODLevel struct {
	MeshID          string  `json:"meshId,omitempty"`
	MaxDistance     float32 `json:"maxDistance,omitempty"`
	MinScreenRadius float32 `json:"minScreenRadius,omitempty"`
	IndexCount      uint32  `json:"indexCount,omitempty"`
	FirstIndex      uint32  `json:"firstIndex,omitempty"`
	BaseVertex      int32   `json:"baseVertex,omitempty"`
}

// CompactInstance64 is a tightly packed 4x4 transform matrix containing
// sixteen float32 values (64 bytes). Values retain the caller's matrix order.
type CompactInstance64 [16]float32

// DrawIndexedIndirectArgs is the five-word (20-byte) argument block used by
// indexed indirect draws. Fields are encoded in the declared order.
type DrawIndexedIndirectArgs struct {
	IndexCount    uint32
	InstanceCount uint32
	FirstIndex    uint32
	BaseVertex    uint32
	FirstInstance uint32
}

// GPUDrivenBatch describes one GPU-driven draw batch. It has at most four
// LODs. With none, the batch draws its own mesh at one level. A MaxInstances of
// zero means 100,000. A batch that Validate rejects is reported in the log and
// left out of the scene.
//
// HiZOcclusion leaves out instances that are hidden behind what the frame has
// drawn; it turns on GPUDriven.Occlusion. SubgroupCulling culls the batch with
// subgroup operations where the device has them. SortByDepth draws the batch
// front to back. All need WebGPU; WebGL2 draws every instance.
type GPUDrivenBatch struct {
	Name             string              `json:"name"`
	LODs             []GPUDrivenLODLevel `json:"lods,omitempty"`
	MaxInstances     int                 `json:"maxInstances,omitempty"`
	HiZOcclusion     bool                `json:"hiZOcclusion,omitempty"`
	SubgroupCulling  bool                `json:"subgroupCulling,omitempty"`
	SABTransformRing bool                `json:"sabTransformRing,omitempty"`
	SortByDepth      bool                `json:"sortByDepth,omitempty"`
}

// GPUDrivenOption configures a GPUDrivenBatch created by NewGPUDrivenBatch.
type GPUDrivenOption func(*GPUDrivenBatch)

const (
	defaultGPUDrivenMaxInstances = 100_000
	maxGPUDrivenLODs             = 4
)

// NewGPUDrivenBatch returns a batch with a default capacity of 100,000
// instances, configured by opts. LODs and other configuration can be edited
// directly on the returned value as well.
func NewGPUDrivenBatch(name string, opts ...GPUDrivenOption) GPUDrivenBatch {
	batch := GPUDrivenBatch{Name: name, MaxInstances: defaultGPUDrivenMaxInstances}
	for _, option := range opts {
		if option != nil {
			option(&batch)
		}
	}
	return batch
}

// WithLODThresholds configures the ordered LOD levels. The input is copied so
// later caller mutations do not change the option or constructed batch.
func WithLODThresholds(lods []GPUDrivenLODLevel) GPUDrivenOption {
	levels := append([]GPUDrivenLODLevel(nil), lods...)
	return func(batch *GPUDrivenBatch) {
		batch.LODs = append(batch.LODs[:0], levels...)
	}
}

// WithHiZOcclusion enables or disables hierarchical-Z occlusion culling.
func WithHiZOcclusion(enabled bool) GPUDrivenOption {
	return func(batch *GPUDrivenBatch) { batch.HiZOcclusion = enabled }
}

// WithSubgroupCulling enables or disables subgroup-assisted culling.
func WithSubgroupCulling(enabled bool) GPUDrivenOption {
	return func(batch *GPUDrivenBatch) { batch.SubgroupCulling = enabled }
}

// WithSABTransformRing enables or disables the shared-array-buffer transform
// ring.
func WithSABTransformRing(enabled bool) GPUDrivenOption {
	return func(batch *GPUDrivenBatch) { batch.SABTransformRing = enabled }
}

// WithDepthRadixSort enables or disables depth radix sorting.
func WithDepthRadixSort(enabled bool) GPUDrivenOption {
	return func(batch *GPUDrivenBatch) { batch.SortByDepth = enabled }
}

// Validate checks that the batch has a name and a capacity, at most four LODs
// that each name a mesh, and finite LOD thresholds ordered from detailed to
// coarse. A level with an IndexCount of zero draws its whole mesh.
func (batch GPUDrivenBatch) Validate() error {
	if strings.TrimSpace(batch.Name) == "" {
		return errors.New("GPU-driven batch name must not be empty")
	}
	if batch.MaxInstances <= 0 {
		return fmt.Errorf("GPU-driven batch %q MaxInstances must be greater than zero", batch.Name)
	}
	if len(batch.LODs) > maxGPUDrivenLODs {
		return fmt.Errorf("GPU-driven batch %q has %d LODs, more than %d", batch.Name, len(batch.LODs), maxGPUDrivenLODs)
	}

	for i, lod := range batch.LODs {
		if strings.TrimSpace(lod.MeshID) == "" {
			return fmt.Errorf("GPU-driven batch %q LOD %d MeshID must not be empty", batch.Name, i)
		}
		if !finiteNonNegative(lod.MaxDistance) {
			return fmt.Errorf("GPU-driven batch %q LOD %d MaxDistance must be finite and non-negative", batch.Name, i)
		}
		if !finiteNonNegative(lod.MinScreenRadius) {
			return fmt.Errorf("GPU-driven batch %q LOD %d MinScreenRadius must be finite and non-negative", batch.Name, i)
		}
		if i > 0 && lod.MinScreenRadius > batch.LODs[i-1].MinScreenRadius {
			return fmt.Errorf("GPU-driven batch %q LOD %d MinScreenRadius must not exceed the previous LOD threshold", batch.Name, i)
		}
	}
	return nil
}

func finiteNonNegative(value float32) bool {
	return !math.IsNaN(float64(value)) && !math.IsInf(float64(value), 0) && value >= 0
}

// PackCompactInstances64 copies as many complete 16-float matrices as fit in
// dst and returns the number of instances packed. Any trailing dst values that
// cannot hold a complete matrix are left untouched. The function does not
// allocate.
func PackCompactInstances64(dst []float32, matrices [][16]float32) int {
	count := len(matrices)
	if capacity := len(dst) / len(CompactInstance64{}); count > capacity {
		count = capacity
	}
	for i := 0; i < count; i++ {
		start := i * len(CompactInstance64{})
		copy(dst[start:start+len(CompactInstance64{})], matrices[i][:])
	}
	return count
}

// SelectLOD returns the first (highest-detail) level whose minimum screen
// radius is met. If no threshold is met, the last level is the fallback. An
// empty LOD list returns -1. Threshold comparisons are inclusive, matching
// the GPU shader's screen-radius rule. It has no distance to test, so it does
// not apply MaxDistance.
func SelectLOD(lods []GPUDrivenLODLevel, screenRadius float32) int {
	for i, lod := range lods {
		if screenRadius >= lod.MinScreenRadius {
			return i
		}
	}
	if len(lods) == 0 {
		return -1
	}
	return len(lods) - 1
}

var errShortIndirectArgsBuffer = errors.New("destination is too short for 20-byte indexed indirect arguments")

// EncodeDrawIndexedIndirect encodes one indexed indirect draw argument block
// in little-endian byte order. dst must contain at least 20 bytes; extra bytes
// are left unchanged.
func EncodeDrawIndexedIndirect(dst []byte, args DrawIndexedIndirectArgs) error {
	if len(dst) < 20 {
		return errShortIndirectArgsBuffer
	}
	binary.LittleEndian.PutUint32(dst[0:4], args.IndexCount)
	binary.LittleEndian.PutUint32(dst[4:8], args.InstanceCount)
	binary.LittleEndian.PutUint32(dst[8:12], args.FirstIndex)
	binary.LittleEndian.PutUint32(dst[12:16], args.BaseVertex)
	binary.LittleEndian.PutUint32(dst[16:20], args.FirstInstance)
	return nil
}
