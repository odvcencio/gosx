package author

import (
	"encoding/json"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
)

func TestReadRigRotationFollowerWorld(t *testing.T) {
	sk := &Skeleton{}
	sk.Add("root", "", Vec3{})
	sk.Add("elbow", "root", Vec3{0, 1, 0})
	follower := sk.AddRotationFollower("elbow-half", "elbow")

	mesh := &Mesh{}
	mesh.Vertex(Vec3{0, 1, 0}, follower, 0, 0, 0)
	mesh.Vertex(Vec3{1, 1, 0}, follower, 0, 1, 0)
	mesh.Vertex(Vec3{0, 2, 0}, follower, 0, 0, 1)
	mesh.Tri = [][3]int{{0, 1, 2}}
	d, err := (&Model{Generator: "test", MeshName: "mesh", Skeleton: sk, Mesh: mesh}).Document()
	if err != nil {
		t.Fatal(err)
	}
	rig, err := ReadRig(d)
	if err != nil {
		t.Fatal(err)
	}

	local := append([]TRSKey(nil), rig.Rest...)
	source, follower := rig.Joint("elbow"), rig.Joint("elbow-half")
	local[source].R = Euler(0, 0, 110)
	local[follower].R = Identity
	got := rig.World(local)[follower]
	want := TRS(local[follower].T, Euler(0, 0, 55), local[follower].S)
	assertRotationFollowerMatrix(t, got, want)
}

func rotationReadbackDocument(t *testing.T) (*gltfedit.Document, map[string]int) {
	t.Helper()
	sk := &Skeleton{}
	sk.Add("root", "", Vec3{})
	sk.Add("parent", "root", Vec3{1, 2, 0})
	sk.Add("elbow", "parent", Vec3{2, 2, 0})
	sk.AddRotationFollower("elbow-half", "elbow")
	sk.AddRotationFollower("elbow-quarter", "elbow")
	sk.Add("distant", "root", Vec3{0, -1, 0})

	mesh := &Mesh{}
	mesh.Vertex(Vec3{3, 2, 0}, sk.Index("elbow-half"), 0, 0, 0)
	mesh.Vertex(Vec3{4, 2, 0}, sk.Index("elbow-half"), 0, 1, 0)
	mesh.Vertex(Vec3{3, 3, 0}, sk.Index("elbow-half"), 0, 0, 1)
	mesh.Tri = [][3]int{{0, 1, 2}}
	d, err := (&Model{Generator: "test", MeshName: "mesh", Skeleton: sk, Mesh: mesh}).Document()
	if err != nil {
		t.Fatal(err)
	}
	nodes := make(map[string]int, len(sk.Joints))
	for i, node := range d.Nodes {
		if node.Name != "" {
			nodes[node.Name] = i
		}
	}
	return d, nodes
}

func TestReadRigRotationFollowerNegativeSourcePosed(t *testing.T) {
	d, _ := rotationReadbackDocument(t)
	rig, err := ReadRig(d)
	if err != nil {
		t.Fatal(err)
	}
	local := append([]TRSKey(nil), rig.Rest...)
	parent, source, follower := rig.Joint("parent"), rig.Joint("elbow"), rig.Joint("elbow-half")
	local[parent].R = Euler(0, 37, 0)
	positive := Euler(0, 0, 110)
	local[source].R = Quat{-positive[0], -positive[1], -positive[2], -positive[3]}
	local[follower].R = Identity

	world := rig.World(local)
	want := world[parent].Mul(TRS(local[follower].T, Euler(0, 0, 55), local[follower].S))
	assertRotationFollowerMatrix(t, world[follower], want)
	posed := rig.Posed(local)
	wantPoint := want.Mul(rig.Inverse[follower]).Apply(rig.P[0])
	if got := posed[0].Sub(wantPoint).Len(); got > 1e-9 {
		t.Fatalf("posed follower vertex = %v, want %v (error %g)", posed[0], wantPoint, got)
	}
}

func TestReadRigRotationFollowerIgnoresSourceMetadata(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"null source metadata", `{"gosxRotationSource":null}`},
		{"wrongly-cased source metadata", `{"gosxrotationsource":999}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, nodes := rotationReadbackDocument(t)
			d.Nodes[nodes["elbow"]].Extras = json.RawMessage(tc.raw)
			rig, err := ReadRig(d)
			if err != nil {
				t.Fatal(err)
			}
			local := append([]TRSKey(nil), rig.Rest...)
			parent, source, follower := rig.Joint("parent"), rig.Joint("elbow"), rig.Joint("elbow-half")
			local[parent].R = Euler(0, 29, 0)
			local[source].R = Euler(0, 100, 0)
			world := rig.World(local)
			want := world[parent].Mul(TRS(local[follower].T, Euler(0, 50, 0), local[follower].S))
			assertRotationFollowerMatrix(t, world[follower], want)
		})
	}
}

func TestReadRigRotationFollowerRejectsRawMetadata(t *testing.T) {
	for _, tc := range []struct {
		name   string
		target string
		raw    func(map[string]int) []byte
	}{
		{"malformed", "elbow-half", func(map[string]int) []byte { return []byte(`{"gosxRotationSource":`) }},
		{"string source", "elbow-half", func(map[string]int) []byte { return []byte(`{"gosxRotationSource":"2"}`) }},
		{"fractional source", "elbow-half", func(map[string]int) []byte { return []byte(`{"gosxRotationSource":2.5}`) }},
		{"huge source", "elbow-half", func(map[string]int) []byte { return []byte(`{"gosxRotationSource":999999999999999999999999999999999}`) }},
		{"self source", "elbow-half", func(nodes map[string]int) []byte {
			b, _ := json.Marshal(map[string]int{"gosxRotationSource": nodes["elbow-half"]})
			return b
		}},
		{"non-sibling source", "elbow-half", func(nodes map[string]int) []byte {
			b, _ := json.Marshal(map[string]int{"gosxRotationSource": nodes["distant"]})
			return b
		}},
		{"chained source", "elbow-quarter", func(nodes map[string]int) []byte {
			b, _ := json.Marshal(map[string]int{"gosxRotationSource": nodes["elbow-half"]})
			return b
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, nodes := rotationReadbackDocument(t)
			d.Nodes[nodes[tc.target]].Extras = tc.raw(nodes)
			rig, err := ReadRig(d)
			if err != nil {
				t.Fatal(err)
			}
			local := append([]TRSKey(nil), rig.Rest...)
			parent, source, follower := rig.Joint("parent"), rig.Joint("elbow"), rig.Joint(tc.target)
			local[parent].R = Euler(0, 41, 0)
			local[source].R = Euler(0, 0, 90)
			world := rig.World(local)
			want := world[parent].Mul(local[follower].Matrix())
			assertRotationFollowerMatrix(t, world[follower], want)
		})
	}
}

func TestReadRigRotationFollowerMapsRawSourceWithPermutedSkin(t *testing.T) {
	d, _ := rotationReadbackDocument(t)
	joints := d.Skins[0].Joints
	for i, j := 0, len(joints)-1; i < j; i, j = i+1, j-1 {
		joints[i], joints[j] = joints[j], joints[i]
	}
	d.Skins[0].Joints = joints
	rig, err := ReadRig(d)
	if err != nil {
		t.Fatal(err)
	}
	local := append([]TRSKey(nil), rig.Rest...)
	parent, source, follower := rig.Joint("parent"), rig.Joint("elbow"), rig.Joint("elbow-half")
	local[parent].R = Euler(0, 29, 0)
	positive := Euler(0, 0, 100)
	local[source].R = Quat{-positive[0], -positive[1], -positive[2], -positive[3]}
	world := rig.World(local)
	want := world[parent].Mul(TRS(local[follower].T, Euler(0, 0, 50), local[follower].S))
	assertRotationFollowerMatrix(t, world[follower], want)
}
