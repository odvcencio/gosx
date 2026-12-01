package hlod

import (
	"math"
	"reflect"
	"testing"
)

func makeTestGridMesh(id string, worldPos [3]float64, segs int, matID uint32) SourceMesh {
	var positions []float32
	var uvs []float32
	var indices []uint32
	for z := 0; z <= segs; z++ {
		for x := 0; x <= segs; x++ {
			fx := float32(x) / float32(segs)
			fz := float32(z) / float32(segs)
			y := float32(math.Sin(float64(fx)*math.Pi) * math.Cos(float64(fz)*math.Pi))
			positions = append(positions, (fx-0.5)*10, y, (fz-0.5)*10)
			uvs = append(uvs, fx, fz)
		}
	}
	stride := uint32(segs + 1)
	for z := 0; z < segs; z++ {
		for x := 0; x < segs; x++ {
			i0 := uint32(z)*stride + uint32(x)
			i1 := i0 + 1
			i2 := i0 + stride
			i3 := i2 + 1
			indices = append(indices, i0, i2, i1, i1, i2, i3)
		}
	}
	return SourceMesh{
		ID:            id,
		Positions:     positions,
		UVs:           uvs,
		Indices:       indices,
		WorldPosition: worldPos,
		MaterialID:    matID,
	}
}

func TestHLODBuildDeterminismReductionAndTreeCut(t *testing.T) {
	sourcesA := []SourceMesh{
		makeTestGridMesh("mesh_a", [3]float64{15010, 0, 15010}, 6, 1),
		makeTestGridMesh("mesh_b", [3]float64{15040, 0, 15040}, 6, 1),
		makeTestGridMesh("mesh_c", [3]float64{15180, 0, 15020}, 6, 2),
		makeTestGridMesh("mesh_d", [3]float64{15320, 0, 15320}, 6, 3),
	}
	sourcesB := []SourceMesh{sourcesA[3], sourcesA[1], sourcesA[2], sourcesA[0]}

	opts := BuildOptions{
		CellSize:           128,
		Levels:             3,
		TargetRatio:        0.4,
		BaseSwitchDistance: 200,
	}

	resA, err := BuildHLODClusters(sourcesA, opts)
	if err != nil {
		t.Fatalf("BuildHLODClusters A failed: %v", err)
	}
	resB, err := BuildHLODClusters(sourcesB, opts)
	if err != nil {
		t.Fatalf("BuildHLODClusters B failed: %v", err)
	}

	if resA.DigestHex != resB.DigestHex {
		t.Fatalf("HLOD build not deterministic: %s vs %s", resA.DigestHex, resB.DigestHex)
	}
	if resA.Levels < 2 {
		t.Fatalf("expected >= 2 HLOD levels, got %d", resA.Levels)
	}
	if len(resA.RootIDs) == 0 {
		t.Fatal("expected non-empty RootIDs")
	}

	// Verify simplification reduced triangles and proxy vertices are cluster-local (bounded radius).
	for _, c := range resA.Clusters {
		if c.OutputTriangles == 0 || c.OutputTriangles > c.InputTriangles {
			t.Fatalf("cluster %s unexpected triangle counts: in=%d out=%d", c.ID, c.InputTriangles, c.OutputTriangles)
		}
		for v := 0; v < c.Proxy.VertexCount(); v++ {
			px := float64(c.Proxy.Positions[v*3+0])
			py := float64(c.Proxy.Positions[v*3+1])
			pz := float64(c.Proxy.Positions[v*3+2])
			if math.Abs(px) > 1000 || math.Abs(py) > 1000 || math.Abs(pz) > 1000 {
				t.Fatalf("cluster %s vertex not localized around Center: (%v,%v,%v)", c.ID, px, py, pz)
			}
		}
	}

	// Near camera selects finer level-0 clusters; far camera selects coarser root clusters.
	nearActive := SelectActiveHLODClusters(resA, [3]float64{15025, 2, 15025})
	farActive := SelectActiveHLODClusters(resA, [3]float64{0, 0, 0})
	if len(nearActive) < len(farActive) {
		t.Fatalf("expected near cut (%d) >= far cut (%d)", len(nearActive), len(farActive))
	}
	if len(farActive) != len(resA.RootIDs) {
		t.Fatalf("expected far cut to select roots (%d), got %d", len(resA.RootIDs), len(farActive))
	}
}

func TestHLODProxyMeshBinaryRoundTrip(t *testing.T) {
	res, err := BuildHLODClusters([]SourceMesh{
		makeTestGridMesh("m1", [3]float64{20, 0, 20}, 5, 7),
	}, BuildOptions{CellSize: 128, Levels: 1, TargetRatio: 0.5})
	if err != nil {
		t.Fatalf("BuildHLODClusters failed: %v", err)
	}
	proxy := res.Clusters[0].Proxy
	raw, err := MarshalProxyMeshBinary(proxy)
	if err != nil {
		t.Fatalf("MarshalProxyMeshBinary failed: %v", err)
	}
	decoded, err := UnmarshalProxyMeshBinary(raw)
	if err != nil {
		t.Fatalf("UnmarshalProxyMeshBinary failed: %v", err)
	}
	if !reflect.DeepEqual(decoded, proxy) {
		t.Fatalf("ProxyMesh binary round-trip mismatch")
	}

	corrupt := append([]byte(nil), raw...)
	corrupt[len(corrupt)-1] ^= 0xff
	if _, err := UnmarshalProxyMeshBinary(corrupt); err == nil {
		t.Fatal("expected checksum error on corrupt proxy mesh binary")
	}
}
