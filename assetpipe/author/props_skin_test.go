package author

import (
	"math"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
)

func skinFixture() (PropSet, *Skeleton, *Mesh) {
	m := &Mesh{
		P:   []Vec3{{0, 0, 0}, {1, 0, 0}, {0, 1, 0}},
		UV:  [][2]float64{{0, 0}, {1, 0}, {0, 1}},
		Tri: [][3]int{{0, 1, 2}},
		Skin: []Influence{
			Rigid(0),
			{Joint: [4]int{0, 1, 1}, Weight: [4]float64{.25, .75}},
			Rigid(1),
		},
	}
	sk := &Skeleton{}
	sk.Add("a", "", Vec3{1, 0, 0})
	sk.Add("b", "a", Vec3{1, 2, 0})
	s := PropSet{
		Generator: "test",
		Props:     []Prop{{Name: "fixed", Mesh: m}, {Name: "hinge", Mesh: m}},
		Material:  Material{Name: "test", Roughness: 1},
	}
	return s, sk, m
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestDocumentWithSkinRoundTrip(t *testing.T) {
	s, sk, _ := skinFixture()
	d, err := s.DocumentWithSkin(sk, "hinge")
	if err != nil {
		t.Fatal(err)
	}
	data, err := d.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	p, err := gltfedit.Parse(data, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Meshes) != 2 {
		t.Fatalf("meshes = %d, want 2", len(p.Meshes))
	}
	if len(p.Skins) != 1 {
		t.Fatalf("skins = %d, want 1", len(p.Skins))
	}
	if len(p.Nodes) != 4 {
		t.Fatalf("nodes = %d, want 4 (2 props + 2 joints)", len(p.Nodes))
	}
	if p.Nodes[0].Skin != nil {
		t.Fatalf("node0 skin = %d, want unskinned", *p.Nodes[0].Skin)
	}
	if p.Nodes[1].Skin == nil || *p.Nodes[1].Skin != 0 {
		t.Fatalf("node1 skin = %v, want 0", p.Nodes[1].Skin)
	}
	if got := p.Skins[0].Joints; len(got) != 2 || got[0] != 2 || got[1] != 3 {
		t.Fatalf("skin joints = %v, want [2 3]", got)
	}
	foundRoot := false
	for _, n := range p.Scenes[0].Nodes {
		if n == 2 {
			foundRoot = true
		}
	}
	if !foundRoot {
		t.Fatalf("scene roots = %v, want containing 2", p.Scenes[0].Nodes)
	}
	foundChild := false
	for _, n := range p.Nodes[2].Children {
		if n == 3 {
			foundChild = true
		}
	}
	if !foundChild {
		t.Fatalf("node2 children = %v, want containing 3", p.Nodes[2].Children)
	}
	if tr := p.Nodes[3].Translation; len(tr) != 3 || !near(tr[0], 0) || !near(tr[1], 2) || !near(tr[2], 0) {
		t.Fatalf("node3 translation = %v, want [0 2 0]", tr)
	}
	// Fixed prop carries no skin attributes.
	fixed := p.Meshes[0].Primitives[0].Attributes
	if _, ok := fixed["JOINTS_0"]; ok {
		t.Error("fixed mesh has JOINTS_0")
	}
	if _, ok := fixed["WEIGHTS_0"]; ok {
		t.Error("fixed mesh has WEIGHTS_0")
	}
	// Selected prop: bufferView targets and exact row 1.
	sel := p.Meshes[1].Primitives[0].Attributes
	for _, name := range []string{"JOINTS_0", "WEIGHTS_0"} {
		id, ok := sel[name]
		if !ok {
			t.Fatalf("selected mesh missing %s", name)
		}
		acc := p.Accessors[id]
		if acc.BufferView == nil {
			t.Fatalf("%s accessor has no bufferView", name)
		}
		if got := p.BufferViews[*acc.BufferView].Target; got != gltfedit.TargetArrayBuffer {
			t.Errorf("%s bufferView target = %d, want %d", name, got, gltfedit.TargetArrayBuffer)
		}
	}
	joints, _, err := p.ReadAccessor(sel["JOINTS_0"])
	if err != nil {
		t.Fatal(err)
	}
	if len(joints) < 8 || joints[4] != 0 || joints[5] != 1 || joints[6] != 0 || joints[7] != 0 {
		t.Fatalf("JOINTS_0 row1 = %v, want [0 1 0 0] (from index 4)", joints)
	}
	weights, _, err := p.ReadAccessor(sel["WEIGHTS_0"])
	if err != nil {
		t.Fatal(err)
	}
	if len(weights) < 8 || !near(weights[4], .25) || !near(weights[5], .75) || !near(weights[6], 0) || !near(weights[7], 0) {
		t.Fatalf("WEIGHTS_0 row1 = %v, want [.25 .75 0 0] (from index 4)", weights)
	}
	// Inverse binds: root inverse of (1,0,0), child inverse of (1,2,0).
	if p.Skins[0].InverseBindMatrices == nil {
		t.Fatal("skin has no inverse bind matrices")
	}
	ibm, _, err := p.ReadAccessor(*p.Skins[0].InverseBindMatrices)
	if err != nil {
		t.Fatal(err)
	}
	if len(ibm) < 32 || !near(ibm[12], -1) || !near(ibm[28], -1) || !near(ibm[29], -2) {
		t.Fatalf("inverse binds [12]=%v [28]=%v [29]=%v, want -1 -1 -2 (len %d)", at(ibm, 12), at(ibm, 28), at(ibm, 29), len(ibm))
	}
}

func at(v []float64, i int) float64 {
	if i < len(v) {
		return v[i]
	}
	return math.NaN()
}

func TestDocumentWithSkinNone(t *testing.T) {
	s, _, _ := skinFixture()
	d, err := s.Document()
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Skins) != 0 {
		t.Fatalf("Document() skins = %d, want 0", len(d.Skins))
	}
	d, err = s.DocumentWithSkin(nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Skins) != 0 {
		t.Fatalf("DocumentWithSkin(nil) skins = %d, want 0", len(d.Skins))
	}
}

func TestDocumentWithSkinFailures(t *testing.T) {
	cases := []struct {
		name  string
		build func() (PropSet, *Skeleton, []string)
	}{
		{"missing name", func() (PropSet, *Skeleton, []string) {
			s, sk, _ := skinFixture()
			return s, sk, []string{"nope"}
		}},
		{"nil skeleton", func() (PropSet, *Skeleton, []string) {
			s, _, _ := skinFixture()
			return s, nil, []string{"hinge"}
		}},
		{"repeated names", func() (PropSet, *Skeleton, []string) {
			s, sk, _ := skinFixture()
			return s, sk, []string{"hinge", "hinge"}
		}},
		{"bad parent", func() (PropSet, *Skeleton, []string) {
			s, sk, _ := skinFixture()
			sk.Joints[1].Parent = 1
			return s, sk, []string{"hinge"}
		}},
		{"wrong joint index", func() (PropSet, *Skeleton, []string) {
			s, sk, m := skinFixture()
			m.Skin[0] = Rigid(9)
			return s, sk, []string{"hinge"}
		}},
		{"non-finite weight", func() (PropSet, *Skeleton, []string) {
			s, sk, m := skinFixture()
			m.Skin[1].Weight = [4]float64{math.NaN(), 0, 0, 0}
			return s, sk, []string{"hinge"}
		}},
		{"negative weight", func() (PropSet, *Skeleton, []string) {
			s, sk, m := skinFixture()
			m.Skin[1] = Influence{Joint: [4]int{0, 0, 0, 0}, Weight: [4]float64{1.1, -.1, 0, 0}}
			return s, sk, []string{"hinge"}
		}},
		{"unnormalized weight", func() (PropSet, *Skeleton, []string) {
			s, sk, m := skinFixture()
			m.Skin[0] = Influence{Joint: [4]int{0, 0, 0, 0}, Weight: [4]float64{.5, 0, 0, 0}}
			return s, sk, []string{"hinge"}
		}},
		{"missing skin row", func() (PropSet, *Skeleton, []string) {
			s, sk, m := skinFixture()
			m.Skin = m.Skin[:2]
			return s, sk, []string{"hinge"}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, sk, names := tc.build()
			if _, err := s.DocumentWithSkin(sk, names...); err == nil {
				t.Fatalf("DocumentWithSkin(%v) succeeded, want error", names)
			}
		})
	}
}
