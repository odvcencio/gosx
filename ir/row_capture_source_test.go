package ir_test

import (
	"slices"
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
		<ul>
			<Each of={names.Get()} as="item">
				<li key={item}><button onClick={func() { picked.Set(item) }}>{item}</button></li>
			</Each>
		</ul>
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
	foundForEach := false
	for i, node := range decoded.Nodes {
		if node.Kind != program.NodeForEach {
			continue
		}
		foundForEach = true
		if len(node.Children) != 1 {
			t.Fatalf("NodeForEach at %d has %d children, want exactly one li: %+v", i, len(node.Children), decoded.Nodes)
		}
		child := decoded.Nodes[node.Children[0]]
		if child.Kind != program.NodeElement || child.Tag != "li" {
			t.Fatalf("NodeForEach at %d child = %+v, want an li element", i, child)
		}
	}
	if !foundForEach {
		t.Fatalf("decoded program has no NodeForEach: %+v", decoded.Nodes)
	}

	island := vm.NewIsland(decoded, `{}`)
	if island == nil {
		t.Fatal("NewIsland returned nil")
	}
	// Prove the hydrated program renders the rows, then reorder them for real.
	if got := strings.Join(rowLabels(island.CurrentTree()), ","); got != "ada,bo,cy" {
		t.Fatalf("initial row order = %s, want ada,bo,cy", got)
	}
	island.Dispatch("reorder", `{}`)
	if got := strings.Join(rowLabels(island.CurrentTree()), ","); got != "cy,ada,bo" {
		t.Fatalf("row order after reorder = %s, want cy,ada,bo", got)
	}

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
	if got := pickedText(island.CurrentTree()); got != "bo" {
		t.Fatalf("#picked text = %q, want bo; tree %+v", got, island.CurrentTree())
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

// rowLabels returns the row button labels in tree order.
func rowLabels(tree *vm.ResolvedTree) []string {
	if tree == nil {
		return nil
	}
	var labels []string
	for _, node := range tree.Nodes {
		if node.Tag != "button" {
			continue
		}
		for _, child := range node.Children {
			if child < 0 || child >= len(tree.Nodes) {
				continue
			}
			switch tree.Nodes[child].Text {
			case "ada", "bo", "cy":
				labels = append(labels, tree.Nodes[child].Text)
			}
		}
	}
	return labels
}

// pickedText returns the text under the element with id="picked".
func pickedText(tree *vm.ResolvedTree) string {
	if tree == nil {
		return ""
	}
	for _, node := range tree.Nodes {
		isPicked := false
		for _, attrs := range [][]vm.ResolvedAttr{node.Attrs, node.DOMAttrs} {
			for _, attr := range attrs {
				if attr.Name == "id" && attr.Value == "picked" {
					isPicked = true
				}
			}
		}
		if !isPicked {
			continue
		}
		var text strings.Builder
		var walk func(idx int)
		walk = func(idx int) {
			if idx < 0 || idx >= len(tree.Nodes) {
				return
			}
			text.WriteString(tree.Nodes[idx].Text)
			for _, child := range tree.Nodes[idx].Children {
				walk(child)
			}
		}
		for _, child := range node.Children {
			walk(child)
		}
		return text.String()
	}
	return ""
}

func TestEachRowPadding(t *testing.T) {
	for _, tc := range []struct {
		name string
		row  string
		want []string
	}{
		{"multiline keyed li", "\n<li key={item}>{item}</li>\n", []string{"<li>"}},
		{"multiline unkeyed li", "\n<li>{item}</li>\n", []string{"<li>"}},
		{"multiline unkeyed tr", "\n<tr><td>{item}</td></tr>\n", []string{"<tr>"}},
		{"same-line keyed span spaces", " <span key={item}> {item} </span> ", []string{" ", "<span>", " "}},
		{"unkeyed multiline span spaces", "\n<span>{item}</span>\n", []string{" ", "<span>", " "}},
		{"entity space around keyed span", "&#32;<span key={item}>{item}</span>&#32;", []string{" ", "<span>", " "}},
		{"literal separator", "\n<span>{item}</span> and <span>{item}</span>\n", []string{" ", "<span>", " and ", "<span>", " "}},
		{"multi-child", "\n<li>{item}</li>\n<li>{item}</li>\n", []string{" ", "<li>", " ", "<li>", " "}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := `package app

import "m31labs.dev/gosx/signal"

//gosx:island
func Picker() Node {
	names := signal.New([]string{"a"})
	return <div><Each of={names.Get()} as="item">` + tc.row + `</Each></div>
}
`
			p, err := parse(t, []byte(src))
			if err != nil {
				t.Fatal(err)
			}
			lowered, err := ir.LowerIsland(p, 0)
			if err != nil {
				t.Fatal(err)
			}
			index := -1
			for i := range lowered.Nodes {
				if lowered.Nodes[i].Kind == program.NodeForEach {
					index = i
					break
				}
			}
			if index < 0 {
				t.Fatalf("no NodeForEach in lowered program: %+v", lowered.Nodes)
			}
			var got []string
			for _, id := range lowered.Nodes[index].Children {
				node := lowered.Nodes[id]
				if node.Kind == program.NodeElement {
					got = append(got, "<"+node.Tag+">")
				} else {
					got = append(got, node.Text)
				}
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("Each children = %q, want %q", got, tc.want)
			}
		})
	}
}
