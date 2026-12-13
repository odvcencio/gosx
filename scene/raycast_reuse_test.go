package scene

import (
	"math"
	"testing"
)

func reuseTestGraph(positions []float64, instances []Vector3) Graph {
	return Graph{Nodes: []Node{
		Mesh{ID: "panel", Geometry: BufferGeometry{Positions: positions, Indices: []int{0, 1, 2, 0, 2, 3}}},
		InstancedMesh{ID: "inst", Count: len(instances), Geometry: SphereGeometry{Radius: 0.5}, Positions: instances},
		Points{ID: "cloud", Positions: []Vector3{Vec3(0, 0, 0), Vec3(5, 0, 0)}},
	}}
}

func assertAccelMatchesFresh(t *testing.T, accel *SceneAccelerator, graph Graph) {
	t.Helper()
	if accel.previousMeshSoups != nil {
		t.Fatal("previousMeshSoups not nil after update")
	}
	fresh := NewSceneAccelerator(graph)
	if accel.PrimitiveCount() != fresh.PrimitiveCount() {
		t.Fatalf("prims %d want %d", accel.PrimitiveCount(), fresh.PrimitiveCount())
	}
	rays := []Ray{
		{Origin: Vec3(0, 0, 5), Direction: Vec3(0, 0, -1)},
		{Origin: Vec3(2, 0, 5), Direction: Vec3(0, 0, -1)},
		{Origin: Vec3(0, 5, 0), Direction: Vec3(0, -1, 0)},
		{Origin: Vec3(-3, -3, 5), Direction: Vec3(0.3, 0.3, -1)},
	}
	for i, ray := range rays {
		want := TraceGraph(graph, ray)
		got := accel.Trace(ray)
		if len(want.Hits) != len(got.Hits) {
			t.Fatalf("ray %d hits %d want %d", i, len(got.Hits), len(want.Hits))
		}
		for h := range want.Hits {
			assertHitsEqual(t, i, h, got.Hits[h], want.Hits[h])
		}
	}
}

func TestSceneAcceleratorReuseInvalidShrinkAndEdits(t *testing.T) {
	positions := []float64{-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0}
	instances := []Vector3{Vec3(2, 0, 0), Vec3(-2, 0, 0), Vec3(0, 2, 0)}
	accel := NewSceneAccelerator(reuseTestGraph(positions, instances))
	assertAccelMatchesFresh(t, accel, reuseTestGraph(positions, instances))
	oldSoup := accel.meshSoups["panel"]
	if oldSoup == nil {
		t.Fatal("expected panel soup")
	}

	// Same backing slices, mutated contents: pointer equality must not be
	// mistaken for unchanged geometry, for instanced positions either.
	positions[0], positions[1] = -0.5, -0.5
	instances[0] = Vec3(0.25, 0, 0)
	accel.Update(reuseTestGraph(positions, instances))
	assertAccelMatchesFresh(t, accel, reuseTestGraph(positions, instances))
	if accel.meshSoups["panel"] == oldSoup {
		// Content changed, so a fresh owned snapshot is expected.
		t.Fatal("mutated mesh reused stale soup")
	}

	// Edit back via a fresh slice with equal contents reuses content compare.
	freshPositions := append([]float64(nil), positions...)
	accel.Update(reuseTestGraph(freshPositions, instances))
	if accel.meshSoups["panel"] == nil {
		t.Fatal("expected panel soup after fresh-slice update")
	}

	// Invalid time drops primitives and all geometry refs.
	accel.UpdateAtTime(reuseTestGraph(positions, instances), math.NaN())
	if accel.PrimitiveCount() != 0 || len(accel.tree.nodes) != 0 || len(accel.soups) != 0 || len(accel.meshSoups) != 0 || len(accel.spareMeshSoups) != 0 {
		t.Fatalf("invalid update retained state: prims=%d nodes=%d soups=%d mesh=%d spare=%d", accel.PrimitiveCount(), len(accel.tree.nodes), len(accel.soups), len(accel.meshSoups), len(accel.spareMeshSoups))
	}
	if accel.previousMeshSoups != nil {
		t.Fatal("previousMeshSoups not nil after invalid update")
	}

	// Recover, then shrink from many instances to one and to empty.
	many := make([]Vector3, 10000)
	for i := range many {
		many[i] = Vec3(float64(i%100), float64(i/100), 0)
	}
	accel.Update(reuseTestGraph(positions, many))
	assertAccelMatchesFresh(t, accel, reuseTestGraph(positions, many))
	accel.Update(reuseTestGraph(positions, instances[:1]))
	assertAccelMatchesFresh(t, accel, reuseTestGraph(positions, instances[:1]))
	if cap(accel.prims) > 4*len(accel.prims)+8192 || cap(accel.tree.order) > 4*len(accel.tree.order)+8192 {
		t.Fatalf("excess capacity retained after shrink: prims cap %d len %d, order cap %d len %d", cap(accel.prims), len(accel.prims), cap(accel.tree.order), len(accel.tree.order))
	}
	accel.Update(Graph{})
	if accel.PrimitiveCount() != 0 || len(accel.soups) != 0 || len(accel.meshSoups) != 0 {
		t.Fatalf("empty update retained geometry: prims=%d soups=%d mesh=%d", accel.PrimitiveCount(), len(accel.soups), len(accel.meshSoups))
	}
	// Reuse still works after empty/invalid.
	accel.Update(reuseTestGraph(positions, instances))
	assertAccelMatchesFresh(t, accel, reuseTestGraph(positions, instances))
}

func BenchmarkSceneAcceleratorUpdateInstanced10000(b *testing.B) {
	positions := []float64{-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0}
	instances := make([]Vector3, 10000)
	for i := range instances {
		instances[i] = Vec3(float64(i%100), float64(i/100), 0)
	}
	graph := reuseTestGraph(positions, instances)
	accel := NewSceneAccelerator(graph)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		instances[0] = Vec3(float64(i%100), 0, 0)
		accel.Update(graph)
	}
}
