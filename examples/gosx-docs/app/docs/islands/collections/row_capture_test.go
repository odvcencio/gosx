package collections

import (
	"os"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

func pickerOrder(tree *vm.ResolvedTree) []string {
	var order []string
	for _, node := range tree.Nodes {
		if node.Tag != "button" || len(node.Events) == 0 {
			continue
		}
		if !strings.Contains(node.Events[0].Handler, "@") {
			continue
		}
		for _, child := range node.Children {
			if child >= 0 && child < len(tree.Nodes) {
				order = append(order, tree.Nodes[child].Text)
			}
		}
	}
	return order
}

func TestLiveCollectionTypedInlineRowCaptureOnRealFile(t *testing.T) {
	source, err := os.ReadFile("page.gsx")
	if err != nil {
		t.Fatal(err)
	}
	compiled, err := gosx.Compile(source)
	if err != nil {
		t.Fatal(err)
	}
	index := -1
	for i, component := range compiled.Components {
		if component.Name == "LiveCollection" {
			index = i
		}
	}
	if index < 0 {
		t.Fatal("LiveCollection component not found")
	}
	lowered, err := ir.LowerIsland(compiled, index)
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
	island := vm.NewIsland(decoded, `{"Initial":["GoSX"]}`)
	if island == nil {
		t.Fatal("NewIsland returned nil")
	}
	before := pickerOrder(island.CurrentTree())
	if want := []string{"alpha", "beta", "gamma"}; !slices.Equal(before, want) {
		t.Fatalf("picker order before = %v, want %v", before, want)
	}
	// Activate the reorder handler.
	island.Dispatch("reorderPicker", `{}`)
	after := pickerOrder(island.CurrentTree())
	if want := []string{"gamma", "beta", "alpha"}; !slices.Equal(after, want) {
		t.Fatalf("picker order after reorder = %v, want %v", after, want)
	}
	// Click "alpha", which moved from first to last.
	marker := ""
	for _, node := range island.CurrentTree().Nodes {
		if node.Tag != "button" || len(node.Events) == 0 {
			continue
		}
		for _, child := range node.Children {
			if child >= 0 && child < len(island.CurrentTree().Nodes) && island.CurrentTree().Nodes[child].Text == "alpha" {
				marker = node.Events[0].Handler
			}
		}
	}
	if marker == "" || !strings.Contains(marker, "@") {
		t.Fatalf("alpha row marker = %q, want captured marker", marker)
	}
	patches := island.Dispatch(marker, `{"type":"click"}`)
	found := false
	foundAttr := false
	for _, patch := range patches {
		if patch.Kind == vm.PatchSetText && patch.Text == "alpha" {
			found = true
		}
		if patch.Kind == vm.PatchSetAttr && patch.AttrName == "aria-current" && patch.Text == "true" {
			foundAttr = true
		}
	}
	if !found {
		t.Fatalf("click patches = %#v, want SetText(alpha)", patches)
	}
	if !foundAttr {
		t.Fatalf("click patches = %#v, want PatchSetAttr aria-current=true", patches)
	}
}
