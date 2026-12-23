//go:build !tinygo && !js

package ir_test

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
)

// Ahead of time lowering admits what the VM lowering admits, and no more.
func TestIslandAOTFollowsTheVMLowering(t *testing.T) {
	lower := func(prog *ir.Program, index int) error {
		prog.PackagePath, prog.Dir = "example.test/page", t.TempDir()
		_, err := ir.LowerIslandAOT(prog, index)
		return err
	}
	clean := lowerForRepair(t, "//gosx:island\nfunc Panel() Node {\n\tcount := signal.New(0)\n\treturn <b>{count.Get()}</b>\n}\n")
	if err := lower(clean, 0); err != nil {
		t.Errorf("clean island: %v", err)
	}
	if err := lower(clean, 1); err == nil {
		t.Error("an index out of range is accepted")
	}
	shadowed := lowerForRepair(t, "type string int\n\ntype PanelProps struct {\n\tName string\n}\n\n//gosx:island\nfunc Panel(props PanelProps) Node {\n\treturn <b>{props.Name}</b>\n}\n")
	if err := lower(shadowed, 0); err == nil || !strings.Contains(err.Error(), "shadowed") {
		t.Errorf("shadowed scalar type: %v", err)
	}
	// A Go name is refused in either profile. The type check of the scalar
	// profile reports it, since it says more than the VM lowering does.
	for _, markup := range []string{"<b>{limit}</b>", "<b>{guest}</b>", "<If when={limit > 1}><b>a</b></If>"} {
		if err := lower(goNameIsland(t, "", markup), 0); err == nil || !strings.Contains(err.Error(), "aot_source_type") {
			t.Errorf("%s: %+v", markup, errorDiagnostics(err))
		}
		prog := goNameIsland(t, "", markup)
		prog.PackagePath, prog.Dir = "example.test/page", t.TempDir()
		if _, err := ir.LowerIslandAOTWithProfile(prog, 0, aot.ESModuleV1); err == nil {
			t.Errorf("%s: the module profile admits it", markup)
		}
	}
}
