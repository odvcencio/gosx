package scene

import (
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
