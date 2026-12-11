package ir_test

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

const rowCaptureSource = `package app

import "m31labs.dev/gosx/signal"

//gosx:island
func Picker() Node {
	names := signal.New([]string{"ada", "bo", "cy"})
	picked := signal.New("")
	reorder := func() { names.Set([]string{"cy", "ada", "bo"}) }
	return <section>
		<button id="reorder" onClick={reorder}>Reorder</button>
		<p id="picked">{picked.Get()}</p>
		<ul><Each of={names.Get()} as="item"><li key={item}><button onClick={func() { picked.Set(item) }}>{item}</button></li></Each></ul>
	</section>
}
`

func TestKeyedRowCaptureAfterReorder(t *testing.T) {
	p, err := parse(t, []byte(rowCaptureSource))
	if err != nil {
		t.Fatal(err)
	}
	if diagnostics := ir.Validate(p); len(diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", diagnostics)
	}
	index := -1
	for i, component := range p.Components {
		if component.Name == "Picker" {
			index = i
		}
	}
	if index < 0 {
		t.Fatal("Picker component not found")
	}
	lowered, err := ir.LowerIsland(p, index)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := program.EncodeBinary(lowered)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := program.DecodeBinary(encoded)
	if err != nil {
		t.Fatal(err)
	}
	hasCapture := false
	for _, expr := range decoded.Exprs {
		if expr.Op == program.OpRowCapture {
			hasCapture = true
		}
	}
	if !hasCapture {
		t.Fatalf("decoded program has no row-capture event attr: %+v", decoded.Nodes)
	}

	island := vm.NewIsland(decoded, `{}`)
	if island == nil {
		t.Fatal("NewIsland returned nil")
	}
	// Prove the hydrated program renders the rows, then reorder them for real.
	if !treeContainsText(island.CurrentTree(), "bo") {
		t.Fatalf("initial tree lacks rows: %+v", island.CurrentTree())
	}
	island.Dispatch("reorder", `{}`)

	marker := rowButtonMarker(t, island.CurrentTree(), "bo")
	if !strings.Contains(marker, "@") {
		t.Fatalf("row handler marker = %q, want a captured marker", marker)
	}
	patches := island.Dispatch(marker, `{"type":"click"}`)
	found := false
	for _, patch := range patches {
		if patch.Kind == vm.PatchSetText && patch.Text == "bo" {
			found = true
		}
	}
	if !found {
		t.Fatalf("click patches = %#v, want SetText(bo) for the reordered row", patches)
	}
	if !treeContainsText(island.CurrentTree(), "bo") {
		t.Fatalf("tree after click lacks picked text: %+v", island.CurrentTree())
	}
}

func treeContainsText(tree *vm.ResolvedTree, want string) bool {
	if tree == nil {
		return false
	}
	for _, node := range tree.Nodes {
		if node.Text == want {
			return true
		}
	}
	return false
}

func rowButtonMarker(t *testing.T, tree *vm.ResolvedTree, label string) string {
	t.Helper()
	for i, node := range tree.Nodes {
		if node.Tag != "button" || len(node.Events) == 0 {
			continue
		}
		for _, child := range node.Children {
			if child >= 0 && child < len(tree.Nodes) && tree.Nodes[child].Text == label {
				return tree.Nodes[i].Events[0].Handler
			}
		}
	}
	t.Fatalf("no button row labelled %q in tree %+v", label, tree)
	return ""
}
