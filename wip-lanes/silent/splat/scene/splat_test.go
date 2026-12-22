package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSplatValidationAndLowering(t *testing.T) {
	good := LowerSplat(SplatElementProps{ID: " cloud ", Splat: IRSplatNode{Src: "cloud.ply", UpAxis: "-z", SHDegree: 3}})
	if good.ID != "cloud" || good.Kind != "splat" || good.Splat == nil {
		t.Fatalf("unexpected lowered splat: %#v", good)
	}
	if err := ValidateSplat(*good.Splat); err != nil {
		t.Fatalf("valid splat rejected: %v", err)
	}
	for _, invalid := range []IRSplatNode{
		{UpAxis: "y"},
		{Src: "cloud.ply", UpAxis: "x"},
		{Src: "cloud.ply", SHDegree: 4},
		{Src: "cloud.ply", SHDegree: -2},
		{Src: "cloud.ply", Opacity: -1},
		{Src: "cloud.ply", PointScale: -1},
	} {
		if err := ValidateSplat(invalid); err == nil {
			t.Errorf("expected invalid splat rejected: %#v", invalid)
		}
	}
}

func TestCanonicalSplatDiffCreatePatchTransformAndRemove(t *testing.T) {
	before := IR{}
	base := IRNode{Kind: "splat", ID: "asset", Splat: &IRSplatNode{Src: "a.ply"}}
	after := IR{Nodes: []IRNode{base}}
	commands := DiffIRCommands(before, after)
	if len(commands) != 1 || commands[0].Kind != CommandCreateObject {
		t.Fatalf("create commands=%#v", commands)
	}
	updated := base
	updated.Splat = &IRSplatNode{Src: "b.ply", FallbackPosterURL: "fallback.png", SHDegree: 2, Opacity: .7}
	commands = DiffIRCommands(after, IR{Nodes: []IRNode{updated}})
	if len(commands) != 1 || commands[0].Kind != CommandPatchSplat {
		t.Fatalf("patch commands=%#v", commands)
	}
	updated.Transform.X = 3
	commands = DiffIRCommands(after, IR{Nodes: []IRNode{updated}})
	if len(commands) != 2 || commands[0].Kind != CommandPatchSplat || commands[1].Kind != CommandSetTransform {
		t.Fatalf("patch+transform=%#v", commands)
	}
	commands = DiffIRCommands(after, IR{})
	if len(commands) != 1 || commands[0].Kind != CommandRemoveObject {
		t.Fatalf("remove=%#v", commands)
	}
}

func TestSplatRelightModelAndLazyChunk(t *testing.T) {
	mix := 0.0
	config := &SplatRelightConfig{Model: "models/relight.mll", IntrinsicMix: &mix}
	record := SplatIR{ID: "cloud", Src: "cloud.ply", Relight: config}
	node := splatToIRNode(record)
	if node.Splat.Relight != config || ValidateSplat(*node.Splat) != nil {
		t.Fatal("splat lowering lost the relighting model")
	}
	props := Props{Splats: []SplatIR{record}}
	if !DetectLazyFeatures(props.RawPropsJSON()).NeuralML {
		t.Fatal("relightable cloud did not request neural shaders")
	}
	if !DetectLazyFeatures([]byte(`{"scene":{"nodes":[{"splat":{"relight":{"model":"a.mll"}}}]}}`)).NeuralML {
		t.Fatal("nested splat model not detected")
	}
	if DetectLazyFeatures([]byte(`{"splats":[{"src":"cloud.ply"}]}`)).NeuralML {
		t.Fatal("plain cloud loaded the neural chunk")
	}
	mix = 1.2
	if ValidateSplat(*node.Splat) == nil {
		t.Fatal("invalid intrinsic mix accepted")
	}
}

func TestSplatSettingsArrive(t *testing.T) {
	for _, c := range []struct {
		name  string
		splat SplatIR
		want  string
	}{
		{"opacity zero", SplatIR{Opacity: Zero}, `"opacity":1e-30`},
		{"point scale zero", SplatIR{PointScale: Zero}, `"pointScale":1e-30`},
		{"degree zero", SplatIR{SHDegree: SplatSHNone}, `"shDegree":-1`},
		{"parent", SplatIR{ParentNode: "turntable"}, `"parentNode":"turntable"`},
		{"clip", SplatIR{ClipMin: &[3]float64{0, -1, 0}}, `"clipMin":[0,-1,0]`},
		{"poisson ratio zero", SplatIR{Deformable: &SplatDeformConfig{PoissonRatio: Zero}}, `"poissonRatio":1e-30`},
		{"floor at zero", SplatIR{Deformable: &SplatDeformConfig{FloorY: Zero}}, `"floorY":1e-30`},
	} {
		c.splat.ID, c.splat.Src = "s", "s.ply"
		raw, err := json.Marshal(Props{Splats: []SplatIR{c.splat}}.SceneIR())
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), c.want) {
			t.Errorf("%s: %s is missing from %s", c.name, c.want, raw)
		}
		if err := ValidateSplat(*splatToIRNode(c.splat).Splat); err != nil {
			t.Errorf("%s: %v", c.name, err)
		}
	}
}

// A group that never moves is flattened away, so lowering records the ones a
// splat names; otherwise the browser has nothing to place the splat under.
func TestSplatParentGroupsAreRecorded(t *testing.T) {
	props := func(y float64, parent string) Props {
		return Props{
			Graph: NewGraph(Group{Position: Vec3(1, 0, 0), Children: []Node{
				Group{ID: "carrier", Position: Vec3(0, y, 0), Scale: Vec3(2, 2, 2)},
			}}),
			Splats: []SplatIR{{ID: "cloud", Src: "cloud.ply", ParentNode: parent}},
		}
	}
	for name, ir := range map[string]SceneIR{
		"unchecked": props(0.5, "carrier").SceneIR(),
		"compiled": func() SceneIR {
			compiled, err := Compile(props(0.5, "carrier"))
			if err != nil {
				t.Fatal(err)
			}
			return compiled.IR
		}(),
	} {
		if len(ir.Groups) != 1 || ir.Groups[0].ID != "carrier" {
			t.Fatalf("%s: groups %#v", name, ir.Groups)
		}
		world, err := GroupWorldMatrices(ir.Groups, 0)
		if err != nil {
			t.Fatal(err)
		}
		got := world["carrier"]
		if got[0] != 2 || got[12] != 1 || got[13] != 0.5 || got[14] != 0 {
			t.Errorf("%s: carrier is at %v", name, got)
		}
	}
	if groups := props(0.5, "").SceneIR().Groups; len(groups) != 0 {
		t.Errorf("a group no splat names is recorded: %#v", groups)
	}
	moved := DiffScene(props(0.5, "carrier").SceneIR(), props(0.9, "carrier").SceneIR(), DiffOptions{}).Commands
	if len(moved) != 1 || moved[0].Kind != CommandSetGroups {
		t.Errorf("moving the group sends %#v", moved)
	}
}

func TestSplatParentMeshIsAKnownIRParent(t *testing.T) {
	splat := LowerSplat(SplatElementProps{ID: "cloud", Splat: IRSplatNode{Src: "cloud.ply"}})
	splat.Transform.ParentNode = "carrier"
	ir := IR{Version: IRVersion, Nodes: []IRNode{{Kind: "mesh", ID: "carrier", Mesh: &IRMeshNode{Kind: "cube"}}, splat}}
	if err := ir.Validate(); err != nil {
		t.Fatal(err)
	}
}
