//go:build !tinygo && !js

package integers_test

import (
	"testing"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/examples/internal/islandcheck"
)

func TestExactCounterBoundSteps(t *testing.T) {
	_, island := islandcheck.HydratePage(t, "ExactCounter", "counter", `{"Initial":9007199254740993}`)

	text := func(node vm.ResolvedNode) string {
		current := island.CurrentTree()
		var out string
		for _, child := range node.Children {
			out += current.Nodes[child].Text
		}
		return out
	}
	displayed := func() string {
		for _, node := range island.CurrentTree().Nodes {
			if node.Tag == "p" {
				return text(node)
			}
		}
		t.Fatal("no <p> found in current tree")
		return ""
	}
	click := func(label string) {
		island.Dispatch(islandcheck.ClickHandler(t, island, label), "{}")
	}
	check := func(want string) {
		if got := displayed(); got != want {
			t.Fatalf("displayed = %q, want %q", got, want)
		}
	}

	check("9007199254740993")
	click("Add one")
	check("9007199254740994")
	click("Subtract one")
	check("9007199254740993")
	click("Subtract one")
	check("9007199254740992")
	click("Reset")
	check("9007199254740993")
}
