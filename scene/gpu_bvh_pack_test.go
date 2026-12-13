package scene

import (
	"bytes"
	"math"
	"testing"
)

func TestGPUBVHPackDeterminismAndBinaryRoundTrip(t *testing.T) {
	hidden := false
	ior := 1.45
	sheenRough := 0.35
	iriIOR := 1.38
	iriMax := 520.0
	specInt := 0.9
	emissiveCol := [3]float64{0.2, 0.8, 1.0}

	graph := Graph{
		Nodes: []Node{
			Mesh{
				ID:       "floor",
				Geometry: PlaneGeometry{Width: 12, Height: 12},
				Position: Vec3(0, -1, 0),
				Rotation: Euler{X: -math.Pi / 2},
				Material: StandardMaterial{
					Color:     "#334455",
					Roughness: 0.75,
					Metalness: 0.1,
				},
			},
			Group{
				Position: Vec3(1.5, 0.5, -2.0),
				Rotation: Euler{Y: 0.45},
				Scale:    Vec3(1.2, 0.8, 1.0),
				Children: []Node{
					Mesh{
						ID:       "hero-sphere",
						Geometry: SphereGeometry{Radius: 0.8, Segments: 16},
						Material: StandardMaterial{
							Color:                   "#ff8844",
							Roughness:               0.2,
							Metalness:               0.0,
							Clearcoat:               0.85,
							ClearcoatRoughness:      0.08,
							Sheen:                   0.4,
							SheenRoughness:          &sheenRough,
							Transmission:            0.65,
							IOR:                     &ior,
							Iridescence:             0.5,
							IridescenceIOR:          &iriIOR,
							IridescenceThicknessMax: &iriMax,
							SpecularIntensity:       &specInt,
							EmissiveColor:           &emissiveCol,
							Emissive:                2.5,
						},
					},
					Mesh{
						ID:       "hidden-box",
						Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1},
						Visible:  &hidden,
					},
				},
			},
			InstancedMesh{
				ID:        "pillars",
				Geometry:  BoxGeometry{Width: 0.4, Height: 2.0, Depth: 0.4},
				Positions: []Vector3{Vec3(-3, 0, -1), Vec3(-3, 0, 2), Vec3(3, 0, 2)},
				Rotations: []Euler{{Y: 0.1}, {Y: 0.2}, {Y: 0.3}},
				Material: StandardMaterial{
					Color:     "#334455",
					Roughness: 0.75,
					Metalness: 0.1,
				},
			},
		},
	}

	packA, err := PackGraph(graph)
	if err != nil {
		t.Fatalf("PackGraph A failed: %v", err)
	}
	packB, err := PackGraph(graph)
	if err != nil {
		t.Fatalf("PackGraph B failed: %v", err)
	}

	if packA.Digest == 0 || packA.Digest != packB.Digest {
		t.Fatalf("digest mismatch: A=%x B=%x", packA.Digest, packB.Digest)
	}
	rawA, err := packA.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary A failed: %v", err)
	}
	rawB, err := packB.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary B failed: %v", err)
	}
	if !bytes.Equal(rawA, rawB) {
		t.Fatalf("binary serialization is not deterministic")
	}
	if len(rawA)%16 != 0 {
		t.Fatalf("expected 16-byte aligned binary, got %d bytes", len(rawA))
	}

	// Material deduplication: floor + pillars share identical StandardMaterial -> 2 unique materials.
	if len(packA.Materials) != 2 {
		t.Fatalf("expected 2 deduplicated materials, got %d", len(packA.Materials))
	}
	heroMat := packA.Materials[1]
	if heroMat.CoatSheen[0] < 0.84 || heroMat.PBRParams[3] < 0.64 || heroMat.EmissiveColorStrength[3] < 2.4 {
		t.Fatalf("unexpected packed hero material lobes: %+v", heroMat)
	}

	decoded, err := UnmarshalGPUBVHPack(rawA)
	if err != nil {
		t.Fatalf("UnmarshalGPUBVHPack failed: %v", err)
	}
	if decoded.Digest != packA.Digest || len(decoded.Nodes) != len(packA.Nodes) || len(decoded.Triangles) != len(packA.Triangles) {
		t.Fatalf("decoded pack mismatch")
	}

	// Individual storage buffer slices must match expected byte strides.
	if len(decoded.NodeBufferBytes()) != len(decoded.Nodes)*GPUBVHNodeStrideBytes {
		t.Fatalf("node buffer size mismatch")
	}
	if len(decoded.TriBufferBytes()) != len(decoded.Triangles)*GPUBVHTriangleStrideBytes {
		t.Fatalf("triangle buffer size mismatch")
	}
	if len(decoded.ShadingBufferBytes()) != len(decoded.Shading)*GPUBVHShadingStrideBytes {
		t.Fatalf("shading buffer size mismatch")
	}
	if len(decoded.MaterialBufferBytes()) != len(decoded.Materials)*GPUBVHMaterialStrideBytes {
		t.Fatalf("material buffer size mismatch")
	}
	if len(decoded.TriIndexBufferBytes())%16 != 0 {
		t.Fatalf("tri index buffer must be 16-byte aligned")
	}

	// Corrupt byte must fail digest verification.
	corrupt := append([]byte(nil), rawA...)
	corrupt[len(corrupt)-1] ^= 0xFF
	if _, err := UnmarshalGPUBVHPack(corrupt); err == nil {
		t.Fatalf("expected error on corrupted GPUBVHPack binary")
	}
}

func TestGPUBVHPackInvariantsAndTraversalParity(t *testing.T) {
	var nodes []Node
	for ix := -2; ix <= 2; ix++ {
		for iz := -2; iz <= 2; iz++ {
			nodes = append(nodes, Mesh{
				ID:       "cube",
				Geometry: CubeGeometry{Size: 0.7},
				Position: Vec3(float64(ix)*2.0, float64((ix+iz)%2)*0.6, float64(iz)*2.0),
				Rotation: Euler{Y: float64(ix-iz) * 0.2},
			})
		}
	}
	pack, err := PackGraph(Graph{Nodes: nodes})
	if err != nil {
		t.Fatalf("PackGraph failed: %v", err)
	}
	if len(pack.Triangles) != 25*12 {
		t.Fatalf("expected 300 triangles, got %d", len(pack.Triangles))
	}
	if pack.TotalSurfaceArea <= 0 || pack.SAHCost <= 0 {
		t.Fatalf("expected positive surface area and SAH cost, got area=%v sah=%v", pack.TotalSurfaceArea, pack.SAHCost)
	}

	// Verify preorder invariants & complete triangle coverage.
	seen := make([]bool, len(pack.Triangles))
	for i, n := range pack.Nodes {
		if n.IsLeaf() {
			for k := n.Meta0; k < n.Meta0+n.Meta1; k++ {
				triIdx := pack.TriIndices[k]
				if seen[triIdx] {
					t.Fatalf("duplicate triangle %d in leaf %d", triIdx, i)
				}
				seen[triIdx] = true
				tb := triBoundsFromPacked(pack.Triangles[triIdx])
				for a := 0; a < 3; a++ {
					if float64(n.Min[a]) > tb.min[a]+1e-4 || float64(n.Max[a]) < tb.max[a]-1e-4 {
						t.Fatalf("leaf %d bounds do not contain triangle %d on axis %d", i, triIdx, a)
					}
				}
			}
		} else {
			if n.Meta0 <= uint32(i) || n.Meta0 > uint32(len(pack.Nodes)) {
				t.Fatalf("interior node %d has invalid MissNext=%d (nodes=%d)", i, n.Meta0, len(pack.Nodes))
			}
		}
	}
	for i, ok := range seen {
		if !ok {
			t.Fatalf("triangle %d missing from BVH leaves", i)
		}
	}

	// Verify indexed stack traversal, stackless traversal, and brute-force triangle scan all agree.
	for ry := -2; ry <= 2; ry++ {
		for rx := -4; rx <= 4; rx++ {
			ray := Ray{
				Origin:    Vec3(float64(rx)*0.9, float64(ry)*0.5+0.2, 8.0),
				Direction: normalizeVector(Vec3(float64(-rx)*0.08, float64(-ry)*0.05, -1.0)),
			}
			hitIdx, okIdx := pack.Intersect(ray)
			hitSl, okSl := pack.IntersectStackless(ray)
			if okIdx != okSl {
				t.Fatalf("indexed=%v vs stackless=%v mismatch for ray %+v", okIdx, okSl, ray)
			}
			if okIdx {
				if math.Abs(hitIdx.Distance-hitSl.Distance) > 1e-6 || hitIdx.TriangleIndex != hitSl.TriangleIndex {
					t.Fatalf("indexed hit (%v, tri=%d) != stackless hit (%v, tri=%d)", hitIdx.Distance, hitIdx.TriangleIndex, hitSl.Distance, hitSl.TriangleIndex)
				}
			}

			// Brute-force verify closest hit distance.
			bestT := math.Inf(1)
			bestTri := uint32(0)
			bestOK := false
			for ti, tri := range pack.Triangles {
				d, _, _, hit := intersectPackedTriangle(ray.Origin, ray.Direction, tri)
				if hit && (d < bestT || (d == bestT && (!bestOK || uint32(ti) < bestTri))) {
					bestT = d
					bestTri = uint32(ti)
					bestOK = true
				}
			}
			if okIdx != bestOK {
				t.Fatalf("BVH hit=%v vs brute=%v for ray %+v", okIdx, bestOK, ray)
			}
			if bestOK && (math.Abs(hitIdx.Distance-bestT) > 1e-6 || hitIdx.TriangleIndex != bestTri) {
				t.Fatalf("BVH hit (%v, tri=%d) != brute (%v, tri=%d)", hitIdx.Distance, hitIdx.TriangleIndex, bestT, bestTri)
			}
		}
	}
}

func TestGPUBVHPackEmptyGraph(t *testing.T) {
	pack, err := PackGraph(Graph{})
	if err != nil {
		t.Fatalf("PackGraph empty failed: %v", err)
	}
	if len(pack.Nodes) != 0 || len(pack.Triangles) != 0 || len(pack.Materials) != 1 {
		t.Fatalf("unexpected empty pack counts: nodes=%d tris=%d mats=%d", len(pack.Nodes), len(pack.Triangles), len(pack.Materials))
	}
	raw, err := pack.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary empty failed: %v", err)
	}
	decoded, err := UnmarshalGPUBVHPack(raw)
	if err != nil {
		t.Fatalf("UnmarshalGPUBVHPack empty failed: %v", err)
	}
	if decoded.Digest != pack.Digest {
		t.Fatalf("empty digest mismatch")
	}
}

func TestUnmarshalGPUBVHPackRejectsInvalidTopology(t *testing.T) {
	decode := func(t *testing.T, pack *GPUBVHPack) {
		t.Helper()
		raw, err := pack.MarshalBinary()
		if err != nil {
			t.Fatalf("MarshalBinary: %v", err)
		}
		if _, err := UnmarshalGPUBVHPack(raw); err == nil {
			t.Fatal("UnmarshalGPUBVHPack accepted invalid topology")
		}
	}
	oneTri := GPUBVHTriangle{V0: [3]float32{0, 0, 0}, E1: [3]float32{1, 0, 0}, E2: [3]float32{0, 1, 0}}
	oneShading := GPUBVHTriangleShading{N0: [3]float32{0, 0, 1}, N1: [3]float32{0, 0, 1}, N2: [3]float32{0, 0, 1}}
	// Leaf claiming a triangle index past the (empty) TriIndices slice.
	decode(t, &GPUBVHPack{
		Nodes: []GPUBVHNode{{Meta0: 0, Meta1: 1}}, TriIndices: nil,
		Triangles: []GPUBVHTriangle{oneTri}, Shading: []GPUBVHTriangleShading{oneShading},
		Materials: []GPUBVHMaterial{{}},
	})
	// Leaf referencing a triangle that does not exist.
	decode(t, &GPUBVHPack{
		Nodes: []GPUBVHNode{{Meta0: 0, Meta1: 1}}, TriIndices: []uint32{5},
		Triangles: []GPUBVHTriangle{oneTri}, Shading: []GPUBVHTriangleShading{oneShading},
		Materials: []GPUBVHMaterial{{}},
	})
	// Interior node whose skip link points at itself.
	decode(t, &GPUBVHPack{
		Nodes:      []GPUBVHNode{{Meta0: 0, Meta1: 0}, {Meta0: 0, Meta1: 1}, {Meta0: 1, Meta1: 1}},
		TriIndices: []uint32{0, 0},
		Triangles:  []GPUBVHTriangle{oneTri}, Shading: []GPUBVHTriangleShading{oneShading},
		Materials: []GPUBVHMaterial{{}},
	})
	// Control: a valid single-leaf pack round-trips.
	valid := &GPUBVHPack{
		Nodes: []GPUBVHNode{{Meta0: 0, Meta1: 1}}, TriIndices: []uint32{0},
		Triangles: []GPUBVHTriangle{oneTri}, Shading: []GPUBVHTriangleShading{oneShading},
		Materials: []GPUBVHMaterial{{}},
	}
	raw, err := valid.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary valid: %v", err)
	}
	decoded, err := UnmarshalGPUBVHPack(raw)
	if err != nil {
		t.Fatalf("valid pack rejected: %v", err)
	}
	if len(decoded.Nodes) != 1 || len(decoded.Triangles) != 1 {
		t.Fatalf("decoded valid pack = %+v", decoded)
	}
}
