package scene

import (
	"strings"
	"testing"
)

// populatedShaderLibScene returns a SceneIR with one record in every
// shader-bearing collection, each carrying src in a representative
// shader field. The remaining shader fields stay empty, which still
// exercises the full traversal: it must visit every inline/Ref pair
// of every record whether or not the inline string is populated.
func populatedShaderLibScene(src string) *SceneIR {
	return &SceneIR{
		Objects: []ObjectIR{
			{CustomVertexWGSL: src, CustomFragment: src},
		},
		Models: []ModelIR{
			{ObjectIR: ObjectIR{CustomVertexWGSL: src}},
		},
		Points: []PointsIR{
			{CustomVertexWGSL: src},
		},
		InstancedMeshes: []InstancedMeshIR{
			{CullKernelWGSL: src},
		},
		InstancedGLBMeshes: []InstancedGLBMeshIR{
			{CustomVertexWGSL: src},
		},
		ComputeParticles: []ComputeParticlesIR{
			{ComputeWGSL: src},
		},
		WaterSystems: []WaterSystemIR{
			{SeedWGSL: src},
		},
	}
}

var shaderLibNeedsHoistSink bool

// TestShaderLibNeedsHoistZeroAllocs pins the allocation-free traversal:
// shaderLibNeedsHoist walks every shader-bearing collection through
// eachShaderLibPair, which visits pairs inline instead of building a
// per-record []shaderLibPair. The scene's shader strings sit just below
// shaderLibThreshold, so no duplicate qualifies and the lazily created
// counts map in shaderLibNeedsHoist is never allocated either. Any
// per-record slice in the traversal would show up here as >= 1 alloc.
func TestShaderLibNeedsHoistZeroAllocs(t *testing.T) {
	short := strings.Repeat("s", shaderLibThreshold-1)
	ir := populatedShaderLibScene(short)

	// Warm up so one-time runtime setup is not charged to the runs.
	shaderLibNeedsHoistSink = shaderLibNeedsHoist(ir)
	if shaderLibNeedsHoistSink {
		t.Fatal("shaderLibNeedsHoist = true for below-threshold duplicates, want false")
	}

	allocs := testing.AllocsPerRun(100, func() {
		shaderLibNeedsHoistSink = shaderLibNeedsHoist(ir)
	})
	if allocs != 0 {
		t.Fatalf("shaderLibNeedsHoist allocations per run = %v, want 0", allocs)
	}
}

// TestShaderLibNeedsHoistBehavior checks that the inline traversal keeps
// the predicate's semantics: only a string at least shaderLibThreshold
// bytes long appearing at least twice, anywhere in the shader-bearing
// collections, makes shaderLibNeedsHoist report true.
func TestShaderLibNeedsHoistBehavior(t *testing.T) {
	long := strings.Repeat("l", shaderLibThreshold)

	t.Run("below threshold duplicates do not hoist", func(t *testing.T) {
		ir := populatedShaderLibScene(strings.Repeat("s", shaderLibThreshold-1))
		if shaderLibNeedsHoist(ir) {
			t.Fatal("shaderLibNeedsHoist = true for below-threshold duplicates, want false")
		}
	})

	t.Run("single qualifying occurrence does not hoist", func(t *testing.T) {
		ir := populatedShaderLibScene("short")
		ir.Objects[0].CustomVertexWGSL = long
		if shaderLibNeedsHoist(ir) {
			t.Fatal("shaderLibNeedsHoist = true for a single qualifying string, want false")
		}
	})

	t.Run("duplicates across first and last collections hoist", func(t *testing.T) {
		ir := populatedShaderLibScene("short")
		ir.Objects[0].CustomVertexWGSL = long
		ir.WaterSystems[0].SeedWGSL = long
		if !shaderLibNeedsHoist(ir) {
			t.Fatal("shaderLibNeedsHoist = false for a duplicate spanning Objects and WaterSystems, want true")
		}
	})

	t.Run("duplicates in late collections hoist", func(t *testing.T) {
		ir := populatedShaderLibScene("short")
		ir.InstancedGLBMeshes[0].CustomFragmentWGSL = long
		ir.ComputeParticles[0].RenderVertexWGSL = long
		if !shaderLibNeedsHoist(ir) {
			t.Fatal("shaderLibNeedsHoist = false for a duplicate spanning InstancedGLBMeshes and ComputeParticles, want true")
		}
	})

	t.Run("collect visits every pair exactly once", func(t *testing.T) {
		ir := populatedShaderLibScene("short")
		// 6 Object + 6 Model + 6 Points + 1 InstancedMesh
		// + 6 InstancedGLBMesh + 5 ComputeParticles + 14 WaterSystem.
		const want = 6 + 6 + 6 + 1 + 6 + 5 + 14
		if got := len(collectShaderLibPairs(ir)); got != want {
			t.Fatalf("collectShaderLibPairs returned %d pairs, want %d", got, want)
		}
	})
}
