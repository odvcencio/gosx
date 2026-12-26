package author

import (
	"encoding/json"
	"math"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
)

func TestAddRotationFollowerWorldAndSkin(t *testing.T) {
	sk := &Skeleton{}
	root := sk.Add("root", "", Vec3{})
	parent := sk.Add("parent", "root", Vec3{1, 2, 0})
	source := sk.Add("source", "parent", Vec3{2, 2, 0})
	other := sk.Add("other", "root", Vec3{-1, 1, 0})
	original := append([]Joint(nil), sk.Joints...)

	follower := sk.AddRotationFollower("source-half", "source")
	if follower != len(original) {
		t.Fatalf("follower index = %d, want appended index %d", follower, len(original))
	}
	for i, joint := range original {
		if sk.Joints[i] != joint {
			t.Errorf("existing joint %d changed: got %+v, want %+v", i, sk.Joints[i], joint)
		}
	}
	if got := sk.Joints[follower]; got.Parent != parent || got.Bind != sk.Joints[source].Bind {
		t.Fatalf("follower joint = %+v, want parent %d and source bind %v", got, parent, sk.Joints[source].Bind)
	}
	if sk.Joints[root].Name != "root" || sk.Joints[other].Name != "other" {
		t.Fatalf("existing joint indexes shifted: root=%d other=%d", sk.Index("root"), sk.Index("other"))
	}

	parentRot := Euler(0, 90, 0)
	sourceRot := Euler(0, 0, 120)
	pose := Pose{
		Root: Vec3{3, 4, -2},
		Rot:  map[string]Quat{"parent": parentRot, "source": sourceRot},
	}
	world := sk.World(pose)
	one := Vec3{1, 1, 1}
	parentWorld := TRS(pose.Root, Identity, one).Mul(TRS(sk.Joints[parent].Bind, parentRot, one))
	wantSource := parentWorld.Mul(TRS(sk.Joints[source].Bind.Sub(sk.Joints[parent].Bind), sourceRot, one))
	wantFollower := parentWorld.Mul(TRS(sk.Joints[source].Bind.Sub(sk.Joints[parent].Bind), Euler(0, 0, 60), one))
	assertRotationFollowerMatrix(t, world[source], wantSource)
	assertRotationFollowerMatrix(t, world[follower], wantFollower)

	absent := sk.World(Pose{Root: pose.Root, Rot: map[string]Quat{"parent": parentRot}})
	wantAbsent := parentWorld.Mul(TRS(sk.Joints[source].Bind.Sub(sk.Joints[parent].Bind), Identity, one))
	assertRotationFollowerMatrix(t, absent[follower], wantAbsent)

	mesh := &Mesh{}
	mesh.Vertex(sk.Joints[follower].Bind.Add(Vec3{1, 0, 0}), follower, 0, 0, 0)
	posed := sk.Posed(mesh, pose)
	wantPoint := wantFollower.Mul(TRS(sk.Joints[follower].Bind.Scale(-1), Identity, one)).Apply(mesh.P[0])
	if got := posed[0].Sub(wantPoint).Len(); got > 1e-9 {
		t.Fatalf("posed follower vertex = %v, want %v (error %g)", posed[0], wantPoint, got)
	}
}

func TestRotationFollowerUsesShortestArcForNegativeW(t *testing.T) {
	sk := &Skeleton{}
	sk.Add("root", "", Vec3{})
	parent := sk.Add("parent", "root", Vec3{0, 1, 0})
	source := sk.Add("source", "parent", Vec3{1, 1, 0})
	follower := sk.AddRotationFollower("half", "source")

	positive := Euler(0, 0, 60)
	negative := Quat{-positive[0], -positive[1], -positive[2], -positive[3]}
	pose := Pose{Rot: map[string]Quat{"parent": Euler(0, 45, 0), "source": negative}}
	world := sk.World(pose)
	parentWorld := TRS(pose.Root, Identity, Vec3{1, 1, 1}).Mul(TRS(sk.Joints[parent].Bind, pose.Rot["parent"], Vec3{1, 1, 1}))
	want := parentWorld.Mul(TRS(sk.Joints[source].Bind.Sub(sk.Joints[parent].Bind), Euler(0, 0, 30), Vec3{1, 1, 1}))
	assertRotationFollowerMatrix(t, world[follower], want)
}

func TestAddRotationFollowerRejectsInvalidInputs(t *testing.T) {
	newSkeleton := func() *Skeleton {
		sk := &Skeleton{}
		sk.Add("root", "", Vec3{})
		sk.Add("parent", "root", Vec3{0, 1, 0})
		sk.Add("source", "parent", Vec3{0, 2, 0})
		return sk
	}
	for _, tc := range []struct {
		name string
		call func(*Skeleton)
	}{
		{"missing source", func(sk *Skeleton) { sk.AddRotationFollower("f", "missing") }},
		{"root source", func(sk *Skeleton) { sk.AddRotationFollower("f", "root") }},
		{"self", func(sk *Skeleton) { sk.AddRotationFollower("source", "source") }},
		{"duplicate existing name", func(sk *Skeleton) { sk.AddRotationFollower("parent", "source") }},
		{"duplicate follower name", func(sk *Skeleton) {
			sk.AddRotationFollower("f", "source")
			sk.AddRotationFollower("f", "source")
		}},
		{"follower of follower", func(sk *Skeleton) {
			sk.AddRotationFollower("f", "source")
			sk.AddRotationFollower("f2", "f")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Fatal("AddRotationFollower did not panic")
				}
			}()
			tc.call(newSkeleton())
		})
	}
}

func TestLengthenKeepsRotationFollowerCoincident(t *testing.T) {
	sk := &Skeleton{}
	sk.Add("root", "", Vec3{})
	arm := sk.Add("arm", "root", Vec3{0, 1, 0})
	forearm := sk.Add("forearm", "arm", Vec3{0, 2, 0})
	if sk.Joints[forearm].Parent != arm {
		t.Fatalf("forearm parent = %d, want arm %d", sk.Joints[forearm].Parent, arm)
	}
	sk.Add("wrist", "forearm", Vec3{0, 3, 0})
	follower := sk.AddRotationFollower("forearm-half", "forearm")

	mesh := &Mesh{}
	for _, joint := range []int{forearm, follower} {
		start := mesh.Begin(sk.Joints[joint].Name, joint, 1, 1)
		mesh.Vertex(Vec3{1, 2, 0}, joint, 0, 0, 0)
		mesh.End()
		mesh.KeepSplit(start)
	}
	if len(mesh.P) == 0 {
		t.Fatal("test mesh has no vertices")
	}
	before := append([]Vec3(nil), mesh.P...)

	// The arm's non-zero bone and the following forearm's non-zero bone
	// ensure neither Lengthen call can hide a zero-length calculation.
	sk.Lengthen(mesh, "arm", 1.5, 0, func(Shell) bool { return true })
	if got, want := sk.Joints[forearm].Bind, sk.Joints[follower].Bind; got != want {
		t.Errorf("after lengthening arm, forearm bind %v != follower bind %v", got, want)
	}
	if got, want := mesh.P[0], mesh.P[1]; got != want {
		t.Errorf("rigid forearm vertex %v != follower vertex %v", got, want)
	}

	sk.Lengthen(mesh, "forearm", 1.5, 0, func(Shell) bool { return true })
	if got, want := sk.Joints[forearm].Bind, sk.Joints[follower].Bind; got != want {
		t.Errorf("after lengthening forearm, forearm bind %v != follower bind %v", got, want)
	}
	if got, want := mesh.P[0], mesh.P[1]; got != want {
		t.Errorf("after lengthening forearm, rigid vertices %v != %v", got, want)
	}
	if mesh.P[0] == before[0] {
		t.Errorf("lengthening did not move rigid forearm vertex: still %v", mesh.P[0])
	}
}
func TestRotationFollowerIsExportedAsGLTFNodeAndAnimation(t *testing.T) {
	sk := &Skeleton{}
	sk.Add("root", "", Vec3{})
	parent := sk.Add("parent", "root", Vec3{0, 1, 0})
	source := sk.Add("source", "parent", Vec3{1, 1, 0})
	follower := sk.AddRotationFollower("source-half", "source")

	mesh := &Mesh{}
	mesh.Vertex(Vec3{1, 1, 0}, follower, 0, 0, 0)
	mesh.Vertex(Vec3{2, 1, 0}, follower, 0, 1, 0)
	mesh.Vertex(Vec3{1, 2, 0}, follower, 0, 0, 1)
	mesh.Tri = [][3]int{{0, 1, 2}}
	clip := Clip{Name: "turn", Duration: 1, Keys: 3, Sample: func(t float64) Pose {
		return Pose{Rot: map[string]Quat{
			"parent": Euler(0, 30*t, 0),
			"source": Euler(0, 0, 80*t),
		}}
	}}
	d, err := (&Model{Generator: "test", MeshName: "mesh", Skeleton: sk, Mesh: mesh, Clips: []Clip{clip}}).Document()
	if err != nil {
		t.Fatal(err)
	}
	atlas := NewAtlas(1, 1, 4)
	atlas.Paint(0, func(int, int) (float64, float64, float64) { return 200, 100, 50 })
	if err := EmbedImage(d, atlas.PNG(), "image/png"); err != nil {
		t.Fatal(err)
	}
	glb, err := d.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	back, err := gltfedit.Parse(glb, nil)
	if err != nil {
		t.Fatal(err)
	}

	var extras map[string]float64
	if err := json.Unmarshal(back.Nodes[follower].Extras, &extras); err != nil {
		t.Fatalf("follower extras %s: %v", back.Nodes[follower].Extras, err)
	}
	if got := extras["gosxRotationSource"]; got != float64(source) {
		t.Fatalf("gosxRotationSource = %v, want zero-based source node %d", got, source)
	}
	if back.Nodes[follower].Name != "source-half" || back.Nodes[source].Name != "source" || back.Nodes[parent].Name != "parent" {
		t.Fatalf("joint node order/names = %q, %q, %q", back.Nodes[parent].Name, back.Nodes[source].Name, back.Nodes[follower].Name)
	}

	rotation := map[int][]float64{}
	for _, channel := range back.Animations[0].Channels {
		if channel.Target.Node == nil || channel.Target.Path != "rotation" {
			continue
		}
		if *channel.Target.Node != source && *channel.Target.Node != follower {
			continue
		}
		values, _, err := back.ReadAccessor(back.Animations[0].Samplers[channel.Sampler].Output)
		if err != nil {
			t.Fatal(err)
		}
		rotation[*channel.Target.Node] = values
	}
	for _, node := range []int{source, follower} {
		values, ok := rotation[node]
		if !ok || len(values) != 12 {
			t.Fatalf("rotation channel for node %d = %v, want 3 VEC4 keys", node, values)
		}
		for key := 0; key < 3; key++ {
			time := float64(key) / 2
			degrees := 80 * time
			if node == follower {
				degrees /= 2
			}
			want := Euler(0, 0, degrees)
			for component := 0; component < 4; component++ {
				if delta := math.Abs(values[key*4+component] - want[component]); delta > 1e-6 {
					t.Errorf("node %d key %d rotation = %v, want %v", node, key, values[key*4:key*4+4], want)
					break
				}
			}
		}
	}
}

func assertRotationFollowerMatrix(t *testing.T, got, want Mat4) {
	t.Helper()
	for row := range got {
		for col := range got[row] {
			if delta := math.Abs(got[row][col] - want[row][col]); delta > 1e-9 {
				t.Fatalf("matrix[%d][%d] = %.12g, want %.12g", row, col, got[row][col], want[row][col])
			}
		}
	}
}

var _ = gltfedit.ErrFormat
