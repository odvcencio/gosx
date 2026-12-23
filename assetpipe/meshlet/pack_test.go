package meshlet_test

import (
	"math"
	"reflect"
	"testing"

	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/assetpipe/meshlet/meshlettest"
)

func buildPacked(t *testing.T, n int) (meshlet.DAGResult, meshlet.PackedAsset) {
	t.Helper()
	mesh := meshlettest.DisplacedCubeSphere(n)
	dag, err := meshlet.BuildDAG(mesh, meshlet.DAGOptions{GroupSize: 8, MeshletOptions: meshlet.Options{MaxVertices: 128}})
	if err != nil {
		t.Fatal(err)
	}
	if err := meshlet.ValidateDAG(dag); err != nil {
		t.Fatalf("ValidateDAG: %v", err)
	}
	asset, err := meshlet.PackDAG(dag)
	if err != nil {
		t.Fatal(err)
	}
	if err := meshlet.ValidatePacked(asset); err != nil {
		t.Fatalf("ValidatePacked: %v", err)
	}
	return dag, asset
}

// Every vertex that two clusters share decodes to one lattice tuple, in both
// clusters, and that tuple is the snap of the vertex's DAG position.
func TestPackSeamVerticesDecodeBitIdentically(t *testing.T) {
	dag, asset := buildPacked(t, 40)
	maxG := float64(uint32(1)<<meshlet.LatticeBits - 1)

	first := map[uint32][3]uint32{}
	firstPos := map[uint32][3]float32{}
	shared := 0
	for id, node := range dag.Nodes {
		dec := asset.DecodeCluster(uint32(id))
		for li, gv := range node.Meshlet.Vertices {
			// Independent snap from the DAG position.
			var want [3]uint32
			for a := 0; a < 3; a++ {
				q := math.Round((float64(dag.Positions[int(gv)*3+a]) - float64(asset.Origin[a])) / float64(asset.Step))
				want[a] = uint32(math.Max(0, math.Min(maxG, q)))
			}
			if dec.G[li] != want {
				t.Fatalf("cluster %d vertex %d decodes to %v, want %v", id, gv, dec.G[li], want)
			}
			if g, ok := first[gv]; ok {
				shared++
				if g != dec.G[li] || firstPos[gv] != dec.Pos[li] {
					t.Fatalf("vertex %d decodes differently across clusters: %v/%v vs %v/%v", gv, g, firstPos[gv], dec.G[li], dec.Pos[li])
				}
			} else {
				first[gv], firstPos[gv] = dec.G[li], dec.Pos[li]
			}
		}
	}
	if shared == 0 {
		t.Fatal("no vertex was shared between clusters; the test checked nothing")
	}
	// Equal DAG positions must decode equally even under different ids.
	byPos := map[[3]float32][3]uint32{}
	for gv, g := range first {
		p := [3]float32{dag.Positions[gv*3], dag.Positions[gv*3+1], dag.Positions[gv*3+2]}
		if prev, ok := byPos[p]; ok && prev != g {
			t.Fatalf("position %v decodes to %v and %v", p, prev, g)
		}
		byPos[p] = g
	}
	t.Logf("%d shared vertex decodes across %d clusters checked", shared, len(dag.Nodes))
}

// The lod error of a parent cluster equals the parent error of its children:
// both read one group record.
func TestPackKeepsParentChildErrorEquality(t *testing.T) {
	dag, asset := buildPacked(t, 40)
	for id, n := range dag.Nodes {
		cl := asset.Clusters[id]
		if n.ParentError == math.MaxFloat32 {
			if cl.ParentGroup != meshlet.NoGroup {
				t.Fatalf("root %d has a parent group", id)
			}
			continue
		}
		pg := asset.Groups[cl.ParentGroup]
		if float64(pg.Error) < float64(n.ParentError)+float64(asset.SnapSlack)*0.999 {
			t.Fatalf("cluster %d parent error %g did not round up from %g plus slack %g", id, pg.Error, n.ParentError, asset.SnapSlack)
		}
		for _, pid := range n.ParentIDs {
			if asset.Clusters[pid].LODGroup != cl.ParentGroup {
				t.Fatalf("cluster %d: parent %d reads lod group %d, child reads parent group %d", id, pid, asset.Clusters[pid].LODGroup, cl.ParentGroup)
			}
		}
	}
}

// The shader keeps a cluster when its own projected error is at most tau and
// its parent group's projected error is above tau. That cut is gap-free and
// overlap-free if three things hold for every eye: the leaf error is zero, the
// root has no parent, and projected error never falls from a cluster to its
// parent group. The group sphere holds its child groups' spheres and the group
// error rises, so the last one holds; this test checks it directly. Children of
// one group share one parent group record, so a group is cut or kept whole.
func TestPackedProjectedErrorRisesToParents(t *testing.T) {
	dag, asset := buildPacked(t, 40)

	projected := func(eye [3]float64, g meshlet.PackedGroup) float64 {
		s := g.Sphere
		d := dist3(eye, [3]float64{float64(s[0]), float64(s[1]), float64(s[2])}) - float64(s[3])
		return float64(g.Error) * 540 / math.Max(d, 1e-4)
	}
	for _, grp := range dag.Groups {
		for _, cid := range grp.ChildClusterIDs {
			if asset.Clusters[cid].ParentGroup != uint32(grp.ID) {
				t.Fatalf("child %d of group %d reads parent group %d", cid, grp.ID, asset.Clusters[cid].ParentGroup)
			}
		}
		for _, pid := range grp.ParentClusterIDs {
			if asset.Clusters[pid].LODGroup != uint32(grp.ID) {
				t.Fatalf("parent %d of group %d reads lod group %d", pid, grp.ID, asset.Clusters[pid].LODGroup)
			}
		}
	}
	for id, n := range dag.Nodes {
		cl := asset.Clusters[id]
		if n.Level == 0 && cl.LODGroup != meshlet.NoGroup {
			t.Fatalf("leaf %d has a lod group", id)
		}
	}
	for _, r := range asset.RootIDs {
		if asset.Clusters[r].ParentGroup != meshlet.NoGroup {
			t.Fatalf("root %d has a parent group", r)
		}
	}

	eyes := [][3]float64{{0, 0, 4}, {2.5, 1, 2}, {0.2, 1.1, 1.3}, {0, 0, 40}, {-1.5, -1.5, -1.5}, {0, 0, 0}, {0.9, 0.2, 0.1}}
	checked := 0
	for _, eye := range eyes {
		for id, cl := range asset.Clusters {
			if cl.LODGroup == meshlet.NoGroup || cl.ParentGroup == meshlet.NoGroup {
				continue
			}
			lo, hi := projected(eye, asset.Groups[cl.LODGroup]), projected(eye, asset.Groups[cl.ParentGroup])
			if hi < lo {
				t.Fatalf("eye %v: cluster %d projects %g px, its parent group %g px", eye, id, lo, hi)
			}
			checked++
		}
	}
	t.Logf("%d (eye, cluster) pairs: projected error never falls toward the parent", checked)
}

func TestPackedAssetRoundTrip(t *testing.T) {
	_, asset := buildPacked(t, 24)
	b, err := asset.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	got, err := meshlet.UnmarshalPackedAsset(b)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(asset, got) {
		t.Fatal("packed asset changed across MarshalBinary and UnmarshalPackedAsset")
	}
	again, _ := got.MarshalBinary()
	if !reflect.DeepEqual(b, again) {
		t.Fatal("serialization is not stable")
	}
}

func TestPackIsDeterministic(t *testing.T) {
	_, a := buildPacked(t, 24)
	_, b := buildPacked(t, 24)
	ab, _ := a.MarshalBinary()
	bb, _ := b.MarshalBinary()
	if !reflect.DeepEqual(ab, bb) {
		t.Fatal("two builds of the same mesh packed differently")
	}
}

func TestPackedBytesAgainstLegacyPool(t *testing.T) {
	_, asset := buildPacked(t, 80)
	s := asset.Stats()
	t.Logf("level 0: %d vertices, %d triangles; all levels: %d clusters, %d triangles", s.Level0Vertices, s.Level0Tris, s.Clusters, s.TotalTris)
	t.Logf("packed %d B (pool %d, clusters %d, groups %d); legacy vertex pool %d B, vertex+index %d B",
		s.TotalBytes, s.PoolBytes, s.ClusterBytes, s.GroupBytes, s.LegacyVertexPoolBytes, s.LegacyVertexPoolBytes+s.LegacyIndexPoolBytes)
	t.Logf("packed / legacy vertex pool = %.3f; packed / (vertex pool + index pool) = %.3f", s.RatioToLegacyVertexPool, s.RatioToLegacyVertexAndIndices)
	if s.RatioToLegacyVertexAndIndices >= 1 {
		t.Fatalf("packed pool is not smaller than the legacy vertex+index pool: %.3f", s.RatioToLegacyVertexAndIndices)
	}
}

func dist3(a, b [3]float64) float64 {
	return math.Sqrt((a[0]-b[0])*(a[0]-b[0]) + (a[1]-b[1])*(a[1]-b[1]) + (a[2]-b[2])*(a[2]-b[2]))
}
