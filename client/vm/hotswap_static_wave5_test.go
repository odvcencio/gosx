package vm

import (
	"testing"

	"m31labs.dev/gosx/island/program"
)

func TestSwapProgramPatchesStaticNodesWithIdenticalSourceIndex(t *testing.T) {
	mkProg := func(cls, heading string) *program.Program {
		return &program.Program{
			Root: 0,
			Nodes: []program.Node{
				{
					Kind:     program.NodeElement,
					Tag:      "div",
					Attrs:    []program.Attr{{Kind: program.AttrStatic, Name: "class", Value: cls}},
					Children: []program.NodeID{1},
				},
				{
					Kind: program.NodeText,
					Text: heading,
				},
			},
			StaticMask: []bool{true, true},
		}
	}

	isl := NewIsland(mkProg("old-cls", "Old Heading"), `{}`)
	ops := isl.SwapProgram(mkProg("new-cls", "New Heading"))
	if len(ops) == 0 {
		t.Fatal("SwapProgram emitted 0 patch ops for edited static text/attrs")
	}
	var sawClass, sawText bool
	for _, op := range ops {
		if op.Kind == PatchSetAttr && op.AttrName == "class" && op.Text == "new-cls" {
			sawClass = true
		}
		if op.Kind == PatchSetText && op.Text == "New Heading" {
			sawText = true
		}
	}
	if !sawClass || !sawText {
		t.Fatalf("missing static patches after swap (sawClass=%v, sawText=%v): %+v", sawClass, sawText, ops)
	}
}
