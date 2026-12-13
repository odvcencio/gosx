// Package islandcheck provides test-only helpers for example tests that
// hydrate islands and dispatch clicks on rendered controls.
package islandcheck

import (
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/client/bridge"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

// ClickHandler returns the click handler for the button with the given label
// text or the link with the given aria-label in the island's rendered tree.
func ClickHandler(t testing.TB, island *vm.Island, label string) string {
	t.Helper()
	nodes := island.CurrentTree().Nodes
	for i := range nodes {
		node := &nodes[i]
		matches := false
		for _, childIndex := range node.Children {
			if node.Tag == "button" && childIndex >= 0 && childIndex < len(nodes) && strings.TrimSpace(nodes[childIndex].Text) == label {
				matches = true
				break
			}
		}
		for _, attr := range node.Attrs {
			if node.Tag == "a" && attr.Name == "aria-label" && attr.Value == label {
				matches = true
			}
		}
		if !matches {
			continue
		}
		for _, attr := range node.Attrs {
			if attr.Name == "data-gosx-event-value" {
				t.Fatalf("control %q still carries legacy data-gosx-event-value=%q", label, attr.Value)
			}
		}
		for _, event := range node.Events {
			if event.Name == "onClick" || event.Name == "click" {
				if event.Handler == "" {
					t.Fatalf("control %q has empty %s handler", label, event.Name)
				}
				return event.Handler
			}
		}
		t.Fatalf("control %q has no click handler", label)
	}
	t.Fatalf("control %q not found in rendered tree", label)
	return ""
}

// HydratePage compiles page.gsx in the current directory and hydrates the
// named component with the given key and props JSON, registering cleanup.
func HydratePage(t testing.TB, componentName, key, propsJSON string) (*bridge.Bridge, *vm.Island) {
	t.Helper()
	source, err := os.ReadFile("page.gsx")
	if err != nil {
		t.Fatal(err)
	}
	compiled, err := gosx.Compile(source)
	if err != nil {
		t.Fatal(err)
	}
	var encoded []byte
	for i, component := range compiled.Components {
		if component.Name != componentName {
			continue
		}
		prog, err := ir.LowerIsland(compiled, i)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err = program.EncodeBinary(prog)
		if err != nil {
			t.Fatal(err)
		}
		break
	}
	if len(encoded) == 0 {
		t.Fatalf("missing %s program", componentName)
	}
	b := bridge.New()
	t.Cleanup(func() { b.DisposeIsland(key) })
	if err := b.HydrateIsland(key, componentName, propsJSON, encoded, "bin"); err != nil {
		t.Fatal(err)
	}
	reconciler, ok := b.LookupReconciler(key)
	if !ok {
		t.Fatalf("%s did not hydrate", componentName)
	}
	return b, reconciler.(*vm.Island)
}
